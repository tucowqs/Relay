import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import { FILE_ID, MAX_FILE_BYTES, safeName } from "./fileNames.js";

/**
 * Attached files. Their bytes live in a folder beside the database: friends' apps copy the whole database after every
 * change, and copy each file only once (takeover.ts). A small file (a mockup, a picture) is also kept inside the
 * database, up to a total, so it travels with the database when a friend takes over hosting and is still there if the
 * folder is not, as after a restart on another computer.
 */
export const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
export const EMBED_MAX_BYTES = 8 * 1024 * 1024;
export const EMBED_TOTAL_BYTES = 96 * 1024 * 1024;
const UNSENT_MS = 60 * 60 * 1000;

export const filesDir = (dbFile: string) => `${dbFile}.files`;

const memory = new WeakMap<DB, string>(); // for tests
function dirOf(db: DB): string {
  if (!db.memory) return filesDir(db.name);
  let dir = memory.get(db);
  if (!dir) memory.set(db, (dir = mkdtempSync(path.join(os.tmpdir(), "relay-files-"))));
  return dir;
}

/** Stores an upload. `uploader` is the only one who can then attach it to a message. */
export function saveFile(db: DB, uploader: string, name: string, data: Buffer, now: number) {
  if (!data.length) throw new HubError(400, "The file is empty");
  if (data.length > MAX_FILE_BYTES) throw new HubError(413, "Files can be up to 50 MB");
  const dir = dirOf(db);
  // Uploads that never became a message are dropped.
  const unsent = db.prepare("SELECT id FROM files WHERE message_id IS NULL AND created_at < ?").all(now - UNSENT_MS) as { id: string }[];
  for (const { id } of unsent) {
    rmSync(path.join(dir, id), { force: true });
    db.prepare("DELETE FROM file_blobs WHERE id = ?").run(id);
    db.prepare("DELETE FROM files WHERE id = ?").run(id);
  }
  const { total } = db.prepare("SELECT COALESCE(SUM(size), 0) total FROM files").get() as { total: number };
  if (total + data.length > MAX_TOTAL_BYTES) throw new HubError(413, "This server's file storage (1 GB) is full");
  const file = { id: randomBytes(12).toString("hex"), name: safeName(name), size: data.length };
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, file.id), data);
  db.prepare("INSERT INTO files (id, uploader, name, size, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(file.id, uploader, file.name, file.size, now);
  const { embedded } = db.prepare("SELECT COALESCE(SUM(LENGTH(data)), 0) embedded FROM file_blobs").get() as { embedded: number };
  if (data.length <= EMBED_MAX_BYTES && embedded + data.length <= EMBED_TOTAL_BYTES) {
    db.prepare("INSERT INTO file_blobs (id, data) VALUES (?, ?)").run(file.id, data);
  }
  return file;
}

export function attachFile(db: DB, uploader: string, fileId: string, messageId: number): void {
  const { changes } = db.prepare("UPDATE files SET message_id = ? WHERE id = ? AND uploader = ? AND message_id IS NULL")
    .run(messageId, fileId, uploader);
  if (!changes) throw new HubError(404, "That upload is gone; attach the file again");
}

/**
 * A sent file. `viewer` is a participant id, who gets only files on messages they sent or received; null is someone
 * who may see every message (the dashboard, or a standby's copy).
 */
export function readFile(db: DB, projectId: number | null, fileId: string, viewer: number | null) {
  const row = FILE_ID.test(fileId) ? db.prepare(
    `SELECT f.name FROM files f JOIN messages m ON m.id = f.message_id
       WHERE f.id = @id AND (@project IS NULL OR m.project_id = @project)
         AND (@viewer IS NULL OR m.from_id = @viewer OR m.to_id = @viewer OR m.to_id IS NULL
           OR EXISTS (SELECT 1 FROM json_each(m.also_to) WHERE value = @viewer))`,
  ).get({ id: fileId, project: projectId, viewer }) as { name: string } | undefined : undefined;
  if (!row) throw new HubError(404, "No such file");
  try {
    return { name: row.name, data: readFileSync(path.join(dirOf(db), fileId)) };
  } catch {
    const kept = db.prepare("SELECT data FROM file_blobs WHERE id = ?").get(fileId) as { data: Buffer } | undefined;
    if (kept) {
      try { // put the folder's copy back, so the next read and a standby's copy find it there
        mkdirSync(dirOf(db), { recursive: true });
        writeFileSync(path.join(dirOf(db), fileId), kept.data);
      } catch { /* reading still works from the database */ }
      return { name: row.name, data: kept.data };
    }
    throw new HubError(404, "That file is no longer available. Ask the sender to attach it again.");
  }
}

export const sentFileIds = (db: DB) =>
  (db.prepare("SELECT id FROM files WHERE message_id IS NOT NULL").all() as { id: string }[]).map((f) => f.id);
