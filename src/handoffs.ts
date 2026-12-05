import type { DB } from "./db.js";
import { logEvent } from "./events.js";
import type { Participant } from "./participants.js";

export interface HandoffInput { summary: string; changed_paths: string[]; unfinished: string; verify_in_studio: string }
export interface Handoff extends HandoffInput { id: number; by: string; created_at: number }

export function writeHandoff(db: DB, me: Participant, projectId: number, h: HandoffInput, now: number): number {
  const id = Number(
    db.prepare(
      `INSERT INTO handoffs (project_id, participant_id, summary, changed_paths, unfinished, verify_in_studio, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(projectId, me.id, h.summary, JSON.stringify(h.changed_paths), h.unfinished, h.verify_in_studio, now).lastInsertRowid,
  );
  logEvent(db, projectId, "handoff", { id, by: me.name }, now);
  return id;
}

const SELECT = `SELECT h.id, p.name AS "by", h.summary, h.changed_paths, h.unfinished, h.verify_in_studio, h.created_at
  FROM handoffs h JOIN participants p ON p.id = h.participant_id`;
type Row = Omit<Handoff, "changed_paths"> & { changed_paths: string };
const parse = (rows: Row[]): Handoff[] => rows.map((r) => ({ ...r, changed_paths: JSON.parse(r.changed_paths) as string[] }));

export function readHandoffs(db: DB, projectId: number, limit: number): Handoff[] {
  return parse(db.prepare(`${SELECT} WHERE h.project_id = ? ORDER BY h.id DESC LIMIT ?`).all(projectId, limit) as Row[]);
}

/** Handoffs other people wrote after `after`, oldest first. */
export function handoffsAfter(db: DB, me: Participant, projectId: number, after: number): Handoff[] {
  return parse(db.prepare(`${SELECT} WHERE h.project_id = ? AND h.id > ? AND h.participant_id != ? ORDER BY h.id LIMIT 20`)
    .all(projectId, after, me.id) as Row[]);
}

export const lastHandoffId = (db: DB, projectId: number) =>
  (db.prepare("SELECT COALESCE(MAX(id), 0) id FROM handoffs WHERE project_id = ?").get(projectId) as { id: number }).id;

/**
 * The newest handoff by someone else that lists this script as changed, so a Claude about to edit it knows its own
 * copy of the source may be stale and reads the script again first.
 */
export function lastChange(db: DB, me: Participant | null, projectId: number, path: string, now: number) {
  const row = db.prepare(
    `${SELECT} WHERE h.project_id = @project AND h.participant_id != @me
       AND EXISTS (SELECT 1 FROM json_each(h.changed_paths) WHERE value = @path) ORDER BY h.id DESC LIMIT 1`,
  ).get({ project: projectId, me: me?.id ?? 0, path }) as Row | undefined;
  return row ? { by: row.by, summary: row.summary, seconds_ago: Math.floor((now - row.created_at) / 1000) } : null;
}
