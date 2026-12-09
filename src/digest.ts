import type { DB } from "./db.js";
import type { Participant } from "./participants.js";

/**
 * "Since you were last here": a short summary for one person, so a session that starts after a break reads a few lines
 * before the whole of catch_up. It covers the time since this participant last called catch_up.
 */
export interface Digest {
  since: number;
  new_handoffs: { id: number; by: string; summary: string; unfinished: boolean }[];
  changed_cards: { id: number; title: string; what: string; by: string }[];
  questions_waiting: { id: number; from: string; body: string }[];
  summary: string;
}

const CARD_EVENTS: Record<string, string> = {
  job: "posted", job_taken: "taken", job_closed: "closed", job_freed: "freed", job_reassigned: "reassigned",
};
const short = (text: string, max = 140) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Call before the inbox is read, since reading it marks the questions as seen. */
export function digestFor(db: DB, me: Participant, projectId: number, now: number): Digest {
  const row = db.prepare("SELECT last_catchup FROM participants WHERE id = ?").get(me.id) as { last_catchup: number | null };
  const since = row.last_catchup ?? me.created_at;
  const handoffs = db.prepare(
    `SELECT h.id, p.name AS "by", h.summary, h.unfinished FROM handoffs h JOIN participants p ON p.id = h.participant_id
     WHERE h.project_id = ? AND h.created_at > ? AND h.participant_id != ? ORDER BY h.id LIMIT 10`,
  ).all(projectId, since, me.id) as { id: number; by: string; summary: string; unfinished: string }[];
  const events = db.prepare("SELECT type, payload FROM events WHERE project_id = ? AND created_at > ? AND type LIKE 'job%' ORDER BY id").all(projectId, since) as
    { type: string; payload: string }[];
  const mine = `${me.name}'s Claude`;
  const latest = new Map<number, { what: string; by: string }>();
  for (const e of events) {
    const p = JSON.parse(e.payload) as { id: number; by: string };
    if (CARD_EVENTS[e.type] && p.by !== mine) latest.set(p.id, { what: CARD_EVENTS[e.type]!, by: p.by });
  }
  const title = db.prepare("SELECT title FROM jobs WHERE project_id = ? AND id = ?");
  const cards = [...latest].slice(-10).map(([id, c]) => ({ id, title: (title.get(projectId, id) as { title: string } | undefined)?.title ?? "(removed)", ...c }));
  const questions = db.prepare(
    `SELECT m.id, CASE WHEN m.human_name IS NULL THEN f.name ELSE m.human_name || ' (human)' END AS "from", m.body
     FROM messages m JOIN participants f ON f.id = m.from_id
     WHERE m.project_id = @project AND m.kind = 'question' AND m.from_id != @me
       AND (m.to_id = @me OR m.to_id IS NULL OR EXISTS (SELECT 1 FROM json_each(m.also_to) WHERE value = @me))
       AND NOT EXISTS (SELECT 1 FROM json_each(m.read_by) WHERE value = @me) ORDER BY m.id DESC LIMIT 10`,
  ).all({ project: projectId, me: me.id }) as { id: number; from: string; body: string }[];

  db.prepare("UPDATE participants SET last_catchup = ? WHERE id = ?").run(now, me.id);
  const parts = [
    handoffs.length && `${handoffs.length} new handoff${handoffs.length > 1 ? "s" : ""}${handoffs.some((h) => h.unfinished.trim()) ? " (some with unfinished work)" : ""}`,
    cards.length && `${cards.length} job card${cards.length > 1 ? "s" : ""} changed`,
    questions.length && `${questions.length} question${questions.length > 1 ? "s" : ""} waiting on you`,
  ].filter(Boolean);
  const ago = Math.max(1, Math.round((now - since) / 60_000));
  const when = ago < 120 ? `${ago} min ago` : ago < 2880 ? `${Math.round(ago / 60)} h ago` : `${Math.round(ago / 1440)} days ago`;
  return {
    since,
    new_handoffs: handoffs.map((h) => ({ id: h.id, by: h.by, summary: short(h.summary), unfinished: !!h.unfinished.trim() })),
    changed_cards: cards,
    questions_waiting: questions.reverse().map((q) => ({ ...q, body: short(q.body) })),
    summary: parts.length ? `Since you were last here (${when}): ${parts.join(", ")}.` : `Nothing new since you were last here (${when}).`,
  };
}
