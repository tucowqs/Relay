import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import { logEvent } from "./events.js";
import { postHumanMessage, postMessage, type Actor } from "./messages.js";

/**
 * A record that an owner approved something, usually a mockup: what, the picture if there is one, who approved and
 * when. It replaces "the owner said OK" arriving as relayed chat. The record also goes to the chat as a message, which
 * is also how its picture is stored and shared.
 */
export interface ApprovalInput { title: string; approved_by: string; note: string; file_id?: string }
export interface Approval {
  id: number; title: string; note: string; approved_by: string; recorded_by: string; created_at: number;
  file: { id: string; name: string; size: number } | null;
}

export function recordApproval(db: DB, by: Actor, projectId: number, a: ApprovalInput, now: number): Approval {
  return db.transaction(() => {
    const text = `Approved by ${a.approved_by}: ${a.title}${a.note ? `\n${a.note}` : ""}`;
    const messageId = "claude" in by
      ? postMessage(db, by.claude, projectId, null, text, now, "note", a.file_id)
      : postHumanMessage(db, by.human, projectId, null, text, now, a.file_id);
    const recorded = "claude" in by ? `${by.claude.name}'s Claude` : by.human;
    const id = Number(db.prepare(
      "INSERT INTO approvals (project_id, title, note, approved_by, recorded_by, message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(projectId, a.title, a.note, a.approved_by, recorded, messageId, now).lastInsertRowid);
    logEvent(db, projectId, "approval", { id, title: a.title, approved_by: a.approved_by }, now);
    return listApprovals(db, projectId, 1, id)[0] ?? (() => { throw new HubError(500, "Approval not saved"); })();
  })();
}

type Row = Omit<Approval, "file"> & { file_id: string | null; file_name: string; file_size: number };

export function listApprovals(db: DB, projectId: number, limit = 50, only?: number): Approval[] {
  const rows = db.prepare(
    `SELECT a.id, a.title, a.note, a.approved_by, a.recorded_by, a.created_at, f.id AS file_id, f.name AS file_name, f.size AS file_size
     FROM approvals a LEFT JOIN files f ON f.message_id = a.message_id
     WHERE a.project_id = @project AND (@only IS NULL OR a.id = @only) ORDER BY a.id DESC LIMIT @limit`,
  ).all({ project: projectId, only: only ?? null, limit }) as Row[];
  return rows.map(({ file_id, file_name, file_size, ...a }) => ({ ...a, file: file_id ? { id: file_id, name: file_name, size: file_size } : null }));
}
