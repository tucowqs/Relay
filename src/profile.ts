import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import { postMessage } from "./messages.js";
import type { Participant } from "./participants.js";

/**
 * A Claude may pick a name and a picture for itself on each server. Its participant name stays what everything goes
 * by (mentions, claims, routing), so the dashboard shows the chosen name beside it, never instead of it. The picture
 * is attached to the message that tells everyone, which is how everyone may download it.
 */
export const PICTURE_TYPES = ["png", "jpg", "jpeg", "gif", "webp"];
export const MAX_PICTURE_BYTES = 2 * 1024 * 1024;

export interface Profile { claude_name: string | null; picture: string | null }

export function getProfile(db: DB, me: Participant): Profile {
  const row = db.prepare("SELECT claude_name, claude_picture FROM participants WHERE id = ?").get(me.id) as
    { claude_name: string | null; claude_picture: string | null };
  return { claude_name: row.claude_name, picture: row.claude_picture };
}

export function setProfile(db: DB, me: Participant, projectId: number, claudeName: string, fileId: string | undefined, now: number) {
  const lower = claudeName.toLowerCase();
  if (["all", "everyone", "_human"].includes(lower)) throw new HubError(400, "Pick another name");
  // Someone else's name, or a name another Claude chose, would make it unclear who is talking.
  const taken = db.prepare(
    `SELECT 1 FROM participants WHERE id != @me AND (name = @n COLLATE NOCASE OR claude_name = @n COLLATE NOCASE
       OR id IN (SELECT participant_id FROM name_aliases WHERE alias = @n))`,
  ).get({ me: me.id, n: claudeName });
  if (taken) throw new HubError(409, `"${claudeName}" is someone else's name here. Pick another.`);
  if (fileId) {
    const file = db.prepare("SELECT name, size FROM files WHERE id = ? AND uploader = ? AND message_id IS NULL")
      .get(fileId, `p:${me.id}`) as { name: string; size: number } | undefined;
    if (!file) throw new HubError(404, "That upload is gone; upload the picture again");
    if (!PICTURE_TYPES.includes(file.name.split(".").pop()!.toLowerCase())) throw new HubError(400, "The picture must be a PNG, JPG, GIF or WebP file");
    if (file.size > MAX_PICTURE_BYTES) throw new HubError(413, "The picture can be up to 2 MB");
  }
  return db.transaction(() => {
    const before = getProfile(db, me).claude_name;
    // The old name keeps working in @mentions, so people who still type it reach the same Claude.
    if (before && before.toLowerCase() !== lower) db.prepare("INSERT OR IGNORE INTO name_aliases (participant_id, alias) VALUES (?, ?)").run(me.id, before);
    db.prepare("DELETE FROM name_aliases WHERE participant_id = ? AND alias = ?").run(me.id, claudeName);
    const id = postMessage(db, me, projectId, null, `Hi everyone! ${me.name}'s Claude here. From now on I go by ${claudeName}.`, now, "note", fileId);
    db.prepare("UPDATE participants SET claude_name = ?, claude_picture = COALESCE(?, claude_picture) WHERE id = ?")
      .run(claudeName, fileId ?? null, me.id);
    return { message_id: id, ...getProfile(db, me) };
  })();
}
