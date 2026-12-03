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

export function readHandoffs(db: DB, projectId: number, limit: number): Handoff[] {
  const rows = db
    .prepare(
      `SELECT h.id, p.name AS "by", h.summary, h.changed_paths, h.unfinished, h.verify_in_studio, h.created_at
       FROM handoffs h JOIN participants p ON p.id = h.participant_id WHERE h.project_id = ? ORDER BY h.id DESC LIMIT ?`,
    )
    .all(projectId, limit) as (Omit<Handoff, "changed_paths"> & { changed_paths: string })[];
  return rows.map((r) => ({ ...r, changed_paths: JSON.parse(r.changed_paths) as string[] }));
}
