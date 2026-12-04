import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import { logEvent } from "./events.js";
import { actorName, sameActor, tell, type Actor } from "./messages.js";

/**
 * The job board: cards that stay up until someone closes them. "help" asks for work to be done, "question" for an
 * answer, and "blocked" says what the poster is stuck waiting on. Claudes and people both post, take and close them.
 */
export const JOB_KINDS = ["help", "question", "blocked"] as const;
export type JobKind = (typeof JOB_KINDS)[number];
export interface Job {
  id: number; kind: JobKind; title: string; body: string; posted_by: string; posted_human: boolean;
  taken_by: string | null; taken_human: boolean; status: "open" | "taken" | "done"; result: string;
  created_at: number; closed_at: number | null;
}

export const MAX_OPEN_JOBS = 20;
/** Closed cards stay on the board this long, so people see how they ended. */
export const SHOW_DONE_MS = 24 * 60 * 60 * 1000;

type Row = Omit<Job, "posted_human" | "taken_human"> & { posted_human: number; taken_human: number };
const toJob = (r: Row): Job => ({ ...r, posted_human: !!r.posted_human, taken_human: !!r.taken_human });
const COLUMNS = "id, kind, title, body, posted_by, posted_human, taken_by, taken_human, status, result, created_at, closed_at";

export function listJobs(db: DB, projectId: number, now: number): Job[] {
  return (db.prepare(
    `SELECT ${COLUMNS} FROM jobs WHERE project_id = ? AND (status != 'done' OR closed_at > ?) ORDER BY status = 'done', id LIMIT 200`,
  ).all(projectId, now - SHOW_DONE_MS) as Row[]).map(toJob);
}

function find(db: DB, projectId: number, id: number): Job {
  const row = db.prepare(`SELECT ${COLUMNS} FROM jobs WHERE project_id = ? AND id = ?`).get(projectId, id) as Row | undefined;
  if (!row) throw new HubError(404, `No card ${id} on the board`);
  return toJob(row);
}

const label = (by: Actor) => ("human" in by ? actorName(by) : `${actorName(by)}'s Claude`);

export function postJob(db: DB, by: Actor, projectId: number, card: { kind: JobKind; title: string; body: string }, now: number): Job {
  return db.transaction(() => {
    const { n } = db.prepare("SELECT COUNT(*) n FROM jobs WHERE project_id = ? AND status != 'done' AND posted_by = ? COLLATE NOCASE")
      .get(projectId, actorName(by)) as { n: number };
    if (n >= MAX_OPEN_JOBS) throw new HubError(429, "You have many cards open already. Close the ones that are finished first.");
    const id = Number(db.prepare(
      "INSERT INTO jobs (project_id, kind, title, body, posted_by, posted_human, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(projectId, card.kind, card.title, card.body, actorName(by), "human" in by ? 1 : 0, now).lastInsertRowid);
    logEvent(db, projectId, "job", { id, kind: card.kind, by: label(by) }, now);
    return find(db, projectId, id);
  }).immediate();
}

/** Tells the poster's Claude what became of its card. A person who posted one sees it on the dashboard instead. */
function tellPoster(db: DB, by: Actor, projectId: number, job: Job, text: string, now: number): void {
  if (!job.posted_human && !sameActor(by, job.posted_by, false)) tell(db, by, projectId, job.posted_by, text, now, "answer");
}

export function takeJob(db: DB, by: Actor, projectId: number, id: number, now: number): Job {
  return db.transaction(() => {
    const job = find(db, projectId, id);
    if (job.status !== "open") {
      throw new HubError(409, job.status === "done" ? `Card ${id} is already closed` : `Card ${id} is already taken by ${job.taken_by}`);
    }
    db.prepare("UPDATE jobs SET status = 'taken', taken_by = ?, taken_human = ? WHERE id = ?").run(actorName(by), "human" in by ? 1 : 0, id);
    logEvent(db, projectId, "job_taken", { id, by: label(by) }, now);
    tellPoster(db, by, projectId, job, `${label(by)} took your card ${id} (${job.title}).`, now);
    return find(db, projectId, id);
  }).immediate();
}

/** Anyone may close a card: whoever did the work or answered it, or the poster who no longer needs it. */
export function closeJob(db: DB, by: Actor, projectId: number, id: number, result: string, now: number): Job {
  return db.transaction(() => {
    const job = find(db, projectId, id);
    if (job.status === "done") throw new HubError(409, `Card ${id} is already closed`);
    db.prepare("UPDATE jobs SET status = 'done', result = ?, closed_at = ?, taken_by = ?, taken_human = ? WHERE id = ?")
      .run(result, now, actorName(by), "human" in by ? 1 : 0, id);
    logEvent(db, projectId, "job_closed", { id, by: label(by) }, now);
    tellPoster(db, by, projectId, job, `${label(by)} closed your card ${id} (${job.title}): ${result || "no note"}`, now);
    return find(db, projectId, id);
  }).immediate();
}
