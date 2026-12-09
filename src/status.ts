import type { DB } from "./db.js";
import { logEvent } from "./events.js";
import type { Participant } from "./participants.js";

/**
 * A short plain line each Claude keeps up to date for its own user ("building the shop UI", "waiting on Sam's OK").
 * The dashboard shows them in a section of their own, apart from the chat. A Claude has one line; an empty line clears it.
 */
export const MAX_STATUS = 140;
/** A line nobody has refreshed for this long is no longer shown as current. */
export const STATUS_FRESH_MS = 12 * 60 * 60 * 1000;

export interface StatusLine { name: string; claude_name: string | null; text: string; updated_at: number }

export function setStatus(db: DB, me: Participant, projectId: number, text: string, now: number): { ok: true; text: string } {
  const line = text.replace(/\s+/g, " ").trim().slice(0, MAX_STATUS);
  if (!line) db.prepare("DELETE FROM status_lines WHERE participant_id = ?").run(me.id);
  else {
    db.prepare(
      `INSERT INTO status_lines (participant_id, project_id, text, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (participant_id) DO UPDATE SET project_id = excluded.project_id, text = excluded.text, updated_at = excluded.updated_at`,
    ).run(me.id, projectId, line, now);
  }
  logEvent(db, projectId, "status", { by: me.name }, now);
  return { ok: true, text: line };
}

export function listStatus(db: DB, projectId: number, now: number): StatusLine[] {
  return db.prepare(
    `SELECT p.name, p.claude_name, s.text, s.updated_at FROM status_lines s JOIN participants p ON p.id = s.participant_id
     WHERE s.project_id = ? AND p.revoked_at IS NULL AND s.updated_at > ? ORDER BY p.name`,
  ).all(projectId, now - STATUS_FRESH_MS) as unknown as StatusLine[];
}
