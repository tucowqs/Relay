import { createHash, randomBytes } from "node:crypto";
import type { DB } from "./db.js";
import { HubError } from "./errors.js";

export interface Participant { id: number; name: string; created_at: number }

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Returns the plaintext token. Only its hash is stored. Re-adding a revoked name issues a new token. */
export function addParticipant(db: DB, name: string, now = Date.now()): string {
  if (name.toLowerCase() === "all") throw new HubError(400, '"all" is reserved');
  const existing = db.prepare("SELECT id, revoked_at FROM participants WHERE name = ?").get(name) as
    | { id: number; revoked_at: number | null }
    | undefined;
  if (existing && existing.revoked_at === null) throw new HubError(409, `Participant "${name}" already exists`);
  const token = `rly_${randomBytes(32).toString("base64url")}`;
  if (existing) {
    db.prepare("UPDATE participants SET token_hash = ?, revoked_at = NULL WHERE id = ?").run(sha256(token), existing.id);
  } else {
    db.prepare("INSERT INTO participants (name, token_hash, created_at) VALUES (?, ?, ?)").run(name, sha256(token), now);
  }
  return token;
}

export function revokeParticipant(db: DB, name: string, now = Date.now()): void {
  const row = db.prepare("SELECT id FROM participants WHERE name = ? AND revoked_at IS NULL").get(name) as
    | { id: number }
    | undefined;
  if (!row) throw new HubError(404, `No active participant "${name}"`);
  db.transaction(() => {
    db.prepare("UPDATE participants SET revoked_at = ? WHERE id = ?").run(now, row.id);
    db.prepare("DELETE FROM claims WHERE participant_id = ?").run(row.id);
  })();
}

/** A server started again begins with nobody in it: only the host's own token, if given, keeps working. */
export function revokeOthers(db: DB, keepToken?: string, now = Date.now()): void {
  const keep = keepToken ? findByToken(db, keepToken)?.name : undefined;
  const people = db.prepare("SELECT name FROM participants WHERE revoked_at IS NULL").all() as { name: string }[];
  for (const { name } of people) if (name !== keep) revokeParticipant(db, name, now);
}

export function findByToken(db: DB, token: string): Participant | undefined {
  return db
    .prepare("SELECT id, name, created_at FROM participants WHERE token_hash = ? AND revoked_at IS NULL")
    .get(sha256(token)) as Participant | undefined;
}

export function findByName(db: DB, name: string): Participant {
  const row = db.prepare("SELECT id, name, created_at FROM participants WHERE name = ? AND revoked_at IS NULL").get(name) as
    | Participant
    | undefined;
  if (!row) throw new HubError(404, `No active participant "${name}"`);
  return row;
}

export function addProject(db: DB, name: string): void {
  if (db.prepare("SELECT 1 FROM projects WHERE name = ?").get(name)) throw new HubError(409, `Project "${name}" already exists`);
  db.prepare("INSERT INTO projects (name) VALUES (?)").run(name);
}

/** The named project, or the only one when no name is given. */
export function resolveProject(db: DB, name?: string): number {
  if (name) {
    const row = db.prepare("SELECT id FROM projects WHERE name = ?").get(name) as { id: number } | undefined;
    if (!row) throw new HubError(404, `Unknown project "${name}"`);
    return row.id;
  }
  const rows = db.prepare("SELECT id FROM projects LIMIT 2").all() as { id: number }[];
  if (rows.length === 1) return rows[0]!.id;
  throw new HubError(400, rows.length ? "Several projects exist; specify project" : "No project yet; host must run add-project");
}
