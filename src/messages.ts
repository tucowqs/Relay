import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import { attachFile } from "./files.js";
import { logEvent } from "./events.js";
import { findByHandle, mentionedIn, type Participant } from "./participants.js";

/**
 * A "question" or "answer" starts a turn in other people's open sessions; a "note" waits in the inbox. A question
 * with a recipient wakes only that person's Claude.
 */
export type MessageKind = "note" | "question" | "answer";
export interface Attached { id: string; name: string; size: number }
/** `to` is the first recipient; `also` holds the others when a message names several. */
export interface Message { id: number; from: string; to: string | null; also?: string[]; body: string; kind: MessageKind; created_at: number; file?: Attached;
  /** The name and picture the sending Claude chose for itself (profile.ts). Never set on a person's message. */
  from_claude?: string; from_picture?: Attached }
export type To = string | string[] | null | undefined;

/** Each question or answer spends other people's tokens, so one participant may send this many per window. */
export const WAKE_LIMIT = 10;
export const WAKE_WINDOW_MS = 10 * 60 * 1000;

const SELECT = `SELECT m.id, CASE WHEN m.human_name IS NULL THEN f.name ELSE m.human_name || ' (human)' END AS "from", t.name AS "to",
  (SELECT json_group_array(p.name) FROM json_each(m.also_to) j JOIN participants p ON p.id = j.value) AS also_json, m.body, m.kind, m.created_at,
  a.id AS file_id, a.name AS file_name, a.size AS file_size,
  CASE WHEN m.human_name IS NULL THEN f.claude_name END AS from_claude, pf.id AS pic_id, pf.name AS pic_name, pf.size AS pic_size
  FROM messages m JOIN participants f ON f.id = m.from_id LEFT JOIN participants t ON t.id = m.to_id LEFT JOIN files a ON a.message_id = m.id
  LEFT JOIN files pf ON pf.id = f.claude_picture AND m.human_name IS NULL`;

type Row = Message & { file_id: string | null; file_name: string; file_size: number; also_json: string | null;
  from_claude: string | null; pic_id: string | null; pic_name: string; pic_size: number };
const toMessage = ({ file_id, file_name, file_size, also_json, from_claude, pic_id, pic_name, pic_size, ...m }: Row): Message => {
  const also = JSON.parse(also_json ?? "[]") as string[];
  let out: Message = also.length ? { ...m, also } : m;
  if (from_claude) out = { ...out, from_claude };
  if (pic_id) out = { ...out, from_picture: { id: pic_id, name: pic_name, size: pic_size } };
  return file_id ? { ...out, file: { id: file_id, name: file_name, size: file_size } } : out;
};

/** SQL: the message is for @me (named first, named among the others, or sent to everyone). */
const FOR_ME = "(m.to_id = @me OR m.to_id IS NULL OR EXISTS (SELECT 1 FROM json_each(m.also_to) WHERE value = @me))";

/** Who a message goes to: [] = everyone. Each name once, in the order given. */
function targetsOf(db: DB, to: To): Participant[] {
  const names = (Array.isArray(to) ? to : to ? [to] : []).filter((n) => n.toLowerCase() !== "all");
  const seen = new Set<number>();
  return names.map((n) => findByHandle(db, n)).filter((p) => !seen.has(p.id) && (seen.add(p.id), true));
}

/**
 * `wake` makes a plain message start a turn in the recipients' open sessions, as a question does. So does
 * @mentioning someone, whether or not the message also names recipients; anyone mentioned is added to them. The names
 * may be a Claude's chosen name or an old one. Waking on a mention never fails for being over the limit: it is
 * delivered as a note instead.
 */
export function postMessage(db: DB, me: Participant, projectId: number, to: To, body: string, now: number,
  kind: MessageKind = "note", fileId?: string, wake = false) {
  let targets = targetsOf(db, to);
  let autoWake = false;
  if (kind === "note") {
    const mentioned = mentionedIn(db, body).filter((p) => p.id !== me.id);
    autoWake = mentioned.length > 0;
    targets = [...targets, ...mentioned.filter((p) => !targets.some((t) => t.id === p.id))];
  }
  if (kind === "note" && (wake || autoWake) && targets.length) kind = "question";
  const target = targets[0];
  if (kind === "answer" && !target) throw new HubError(400, "An answer goes to the person who asked: set \"to\"");
  if (kind !== "note") {
    const { n } = db.prepare("SELECT COUNT(*) n FROM messages WHERE from_id = ? AND kind != 'note' AND created_at > ?")
      .get(me.id, now - WAKE_WINDOW_MS) as { n: number };
    if (n >= WAKE_LIMIT && autoWake) kind = "note";
    else if (n >= WAKE_LIMIT) throw new HubError(429, "Too many questions and answers in a short time. Wait a few minutes, or use post_message.");
  }
  return db.transaction(() => {
    const id = Number(
      db.prepare("INSERT INTO messages (project_id, from_id, to_id, also_to, body, created_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(projectId, me.id, target?.id ?? null, alsoIds(targets), body, now, kind).lastInsertRowid,
    );
    if (fileId) attachFile(db, `p:${me.id}`, fileId, id);
    logEvent(db, projectId, "message", { id, from: me.name, ...eventTo(targets) }, now);
    return id;
  })();
}

/** What the sender is told: whether the message wakes anyone, and if it was meant to but could not. */
export function sentAs(db: DB, id: number, body: string, wake: boolean) {
  const { kind, from_id } = db.prepare("SELECT kind, from_id FROM messages WHERE id = ?").get(id) as { kind: MessageKind; from_id: number };
  if (kind !== "note") return { id, wakes: true };
  const meant = wake || mentionedIn(db, body).some((p) => p.id !== from_id);
  return { id, wakes: false, ...(meant && { warning: "Delivered as a note, so it wakes nobody: you have sent too many " +
    "wake-ups in the last few minutes, or named nobody else to wake." }) };
}

const alsoIds = (targets: Participant[]) => JSON.stringify(targets.slice(1).map((t) => t.id));
const eventTo = (targets: Participant[]) =>
  targets.length > 1 ? { to: targets[0].name, also: targets.slice(1).map((t) => t.name) } : { to: targets[0]?.name ?? null };

/**
 * Questions and answers for the caller that are newer than `after`. Nothing is marked read, so they also stay in the
 * inbox for a session that was not open to see them.
 */
export function wakingMessages(db: DB, me: Participant, projectId: number, after: number, notesToo = false): Message[] {
  return (db
    .prepare(
      `${SELECT} WHERE m.project_id = @project AND m.id > @after AND (m.kind != 'note' OR @notes = 1) AND m.from_id != @me
         AND ${FOR_ME} ORDER BY m.id LIMIT 20`,
    )
    .all({ project: projectId, after, me: me.id, notes: notesToo ? 1 : 0 }) as Row[]).map(toMessage);
}

export const lastMessageId = (db: DB, projectId: number) =>
  (db.prepare("SELECT COALESCE(MAX(id), 0) id FROM messages WHERE project_id = ?").get(projectId) as { id: number }).id;

/**
 * A message typed by a person on the dashboard. All of them hang off one revoked placeholder row, so it never shows
 * as a participant and has no usable token; its name is not a valid participant name, so nobody can claim it.
 */
export function postHumanMessage(db: DB, username: string, projectId: number, to: To, body: string, now: number,
  fileId?: string, kind: MessageKind = "note") {
  const targets = targetsOf(db, to);
  const target = targets[0];
  return db.transaction(() => {
    db.prepare("INSERT OR IGNORE INTO participants (name, token_hash, created_at, revoked_at) VALUES ('_human', '', 0, 0)").run();
    const { id: from } = db.prepare("SELECT id FROM participants WHERE name = '_human'").get() as { id: number };
    const id = Number(
      db.prepare("INSERT INTO messages (project_id, from_id, to_id, also_to, body, created_at, human_name, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(projectId, from, target?.id ?? null, alsoIds(targets), body, now, username, kind).lastInsertRowid,
    );
    if (fileId) attachFile(db, `h:${username}`, fileId, id);
    logEvent(db, projectId, "message", { id, from: `${username} (human)`, ...eventTo(targets) }, now);
    return id;
  })();
}

/** Whoever did something: a participant's Claude, or a person using the dashboard under their name. */
export type Actor = { claude: Participant } | { human: string };
export const actorName = (by: Actor) => ("claude" in by ? by.claude.name : by.human);
export const sameActor = (by: Actor, name: string, human: boolean) =>
  "human" in by === human && actorName(by).toLowerCase() === name.toLowerCase();

/**
 * Tells one participant's Claude what happened to their card. A recipient who has left is not told,
 * and one who has used up their wake-ups gets it in the inbox instead.
 */
export function tell(db: DB, by: Actor, projectId: number, to: string, body: string, now: number, kind: MessageKind): void {
  const send = (as: MessageKind) =>
    "claude" in by ? postMessage(db, by.claude, projectId, to, body, now, as) : postHumanMessage(db, by.human, projectId, to, body, now);
  try {
    send(kind);
  } catch (e) {
    if (e instanceof HubError && e.status === 429) send("note");
    else if (!(e instanceof HubError && e.status === 404)) throw e;
  }
}

/** Unread messages for the caller (direct, or broadcasts since they joined); marks them read. */
export function readInbox(db: DB, me: Participant, projectId: number): Message[] {
  return db.transaction(() => {
    const rows = db
      .prepare(
        `${SELECT} WHERE m.project_id = @project AND m.from_id != @me
           AND (m.to_id = @me OR (m.to_id IS NULL AND m.created_at >= @joined)
             OR EXISTS (SELECT 1 FROM json_each(m.also_to) WHERE value = @me))
           AND NOT EXISTS (SELECT 1 FROM json_each(m.read_by) WHERE value = @me)
         ORDER BY m.id LIMIT 100`,
      )
      .all({ project: projectId, me: me.id, joined: me.created_at }) as Row[];
    const mark = db.prepare("UPDATE messages SET read_by = json_insert(read_by, '$[#]', ?) WHERE id = ?");
    for (const r of rows) mark.run(me.id, r.id);
    return rows.map(toMessage);
  }).immediate();
}

export function recentMessages(db: DB, projectId: number, limit = 100): Message[] {
  return (db.prepare(`${SELECT} WHERE m.project_id = ? ORDER BY m.id DESC LIMIT ?`).all(projectId, limit) as Row[]).reverse().map(toMessage);
}
