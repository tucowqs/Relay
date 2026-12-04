import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import { logEvent } from "./events.js";
import { findByName, type Participant } from "./participants.js";

/** A "question" or "answer" starts a turn in other people's open sessions; a "note" waits in the inbox. */
export type MessageKind = "note" | "question" | "answer";
export interface Message { id: number; from: string; to: string | null; body: string; kind: MessageKind; created_at: number }

/** Each question or answer spends other people's tokens, so one participant may send this many per window. */
export const WAKE_LIMIT = 10;
export const WAKE_WINDOW_MS = 10 * 60 * 1000;

const SELECT = `SELECT m.id, CASE WHEN m.human_name IS NULL THEN f.name ELSE m.human_name || ' (human)' END AS "from", t.name AS "to", m.body, m.kind, m.created_at
  FROM messages m JOIN participants f ON f.id = m.from_id LEFT JOIN participants t ON t.id = m.to_id`;

export function postMessage(db: DB, me: Participant, projectId: number, to: string | null | undefined, body: string, now: number,
  kind: MessageKind = "note") {
  const target = to && to.toLowerCase() !== "all" ? findByName(db, to) : null;
  if (kind === "answer" && !target) throw new HubError(400, "An answer goes to the person who asked: set \"to\"");
  if (kind !== "note") {
    const { n } = db.prepare("SELECT COUNT(*) n FROM messages WHERE from_id = ? AND kind != 'note' AND created_at > ?")
      .get(me.id, now - WAKE_WINDOW_MS) as { n: number };
    if (n >= WAKE_LIMIT) throw new HubError(429, "Too many questions and answers in a short time. Wait a few minutes, or use post_message.");
  }
  const id = Number(
    db.prepare("INSERT INTO messages (project_id, from_id, to_id, body, created_at, kind) VALUES (?, ?, ?, ?, ?, ?)")
      .run(projectId, me.id, target?.id ?? null, body, now, kind).lastInsertRowid,
  );
  logEvent(db, projectId, "message", { id, from: me.name, to: target?.name ?? null }, now);
  return id;
}

/**
 * Questions and answers for the caller that are newer than `after`. Nothing is marked read, so they also stay in the
 * inbox for a session that was not open to see them.
 */
export function wakingMessages(db: DB, me: Participant, projectId: number, after: number): Message[] {
  return db
    .prepare(
      `${SELECT} WHERE m.project_id = @project AND m.id > @after AND m.kind != 'note' AND m.from_id != @me
         AND (m.to_id = @me OR m.to_id IS NULL) ORDER BY m.id LIMIT 20`,
    )
    .all({ project: projectId, after, me: me.id }) as Message[];
}

export const lastMessageId = (db: DB, projectId: number) =>
  (db.prepare("SELECT COALESCE(MAX(id), 0) id FROM messages WHERE project_id = ?").get(projectId) as { id: number }).id;

/**
 * A message typed by a person on the dashboard. All of them hang off one revoked placeholder row, so it never shows
 * as a participant and has no usable token; its name is not a valid participant name, so nobody can claim it.
 */
export function postHumanMessage(db: DB, username: string, projectId: number, to: string | null | undefined, body: string, now: number) {
  const target = to && to.toLowerCase() !== "all" ? findByName(db, to) : null;
  return db.transaction(() => {
    db.prepare("INSERT OR IGNORE INTO participants (name, token_hash, created_at, revoked_at) VALUES ('_human', '', 0, 0)").run();
    const { id: from } = db.prepare("SELECT id FROM participants WHERE name = '_human'").get() as { id: number };
    const id = Number(
      db.prepare("INSERT INTO messages (project_id, from_id, to_id, body, created_at, human_name) VALUES (?, ?, ?, ?, ?, ?)")
        .run(projectId, from, target?.id ?? null, body, now, username).lastInsertRowid,
    );
    logEvent(db, projectId, "message", { id, from: `${username} (human)`, to: target?.name ?? null }, now);
    return id;
  })();
}

/** Unread messages for the caller (direct, or broadcasts since they joined); marks them read. */
export function readInbox(db: DB, me: Participant, projectId: number): Message[] {
  return db.transaction(() => {
    const rows = db
      .prepare(
        `${SELECT} WHERE m.project_id = @project AND m.from_id != @me
           AND (m.to_id = @me OR (m.to_id IS NULL AND m.created_at >= @joined))
           AND NOT EXISTS (SELECT 1 FROM json_each(m.read_by) WHERE value = @me)
         ORDER BY m.id LIMIT 100`,
      )
      .all({ project: projectId, me: me.id, joined: me.created_at }) as Message[];
    const mark = db.prepare("UPDATE messages SET read_by = json_insert(read_by, '$[#]', ?) WHERE id = ?");
    for (const r of rows) mark.run(me.id, r.id);
    return rows;
  }).immediate();
}

export function recentMessages(db: DB, projectId: number, limit = 100): Message[] {
  return (db.prepare(`${SELECT} WHERE m.project_id = ? ORDER BY m.id DESC LIMIT ?`).all(projectId, limit) as Message[]).reverse();
}
