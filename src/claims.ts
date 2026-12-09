import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import { logEvent } from "./events.js";
import type { Participant } from "./participants.js";

export const CLAIM_TTL_MS = 10 * 60 * 1000;

export interface Claim {
  id: number; project_id: number; participant_id: number; holder: string; path: string;
  note: string; created_at: number; last_heartbeat: number; expires_in_seconds: number; held_seconds: number;
}

/** Deletes claims with no heartbeat for CLAIM_TTL_MS. Called before every claim read or write. */
export function purgeExpired(db: DB, now: number): void {
  const dead = db
    .prepare(`DELETE FROM claims WHERE last_heartbeat <= ? RETURNING project_id, participant_id, path`)
    .all(now - CLAIM_TTL_MS) as { project_id: number; participant_id: number; path: string }[];
  for (const c of dead) {
    const p = db.prepare("SELECT name FROM participants WHERE id = ?").get(c.participant_id) as { name: string };
    logEvent(db, c.project_id, "claim_expired", { path: c.path, by: p.name }, now);
  }
}

export function listClaims(db: DB, projectId: number, now: number, path?: string): Claim[] {
  purgeExpired(db, now);
  const rows = db
    .prepare(
      `SELECT c.*, p.name AS holder FROM claims c JOIN participants p ON p.id = c.participant_id
       WHERE c.project_id = ? AND p.revoked_at IS NULL ${path ? "AND c.path = ?" : ""} ORDER BY c.created_at`,
    )
    .all(...(path ? [projectId, path] : [projectId])) as Omit<Claim, "expires_in_seconds" | "held_seconds">[];
  return rows.map((r) => ({
    ...r,
    expires_in_seconds: Math.ceil((r.last_heartbeat + CLAIM_TTL_MS - now) / 1000),
    held_seconds: Math.max(0, Math.floor((now - r.created_at) / 1000)),
  }));
}

export function claim(db: DB, me: Participant, projectId: number, path: string, note: string, force: boolean, now: number): Claim {
  return db.transaction(() => {
    const current = listClaims(db, projectId, now, path)[0];
    if (current && current.participant_id === me.id) {
      db.prepare("UPDATE claims SET note = ?, last_heartbeat = ? WHERE id = ?").run(note, now, current.id);
    } else {
      if (current && !force) {
        throw new HubError(409, `${path} is already claimed by ${current.holder}`, {
          holder: current.holder, note: current.note, expires_in_seconds: current.expires_in_seconds,
        });
      }
      if (current) db.prepare("DELETE FROM claims WHERE id = ?").run(current.id);
      db.prepare(
        "INSERT INTO claims (project_id, participant_id, path, note, created_at, last_heartbeat) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(projectId, me.id, path, note, now, now);
      logEvent(db, projectId, current ? "claim_forced" : "claim", { path, by: me.name, note, from: current?.holder }, now);
    }
    return listClaims(db, projectId, now, path)[0]!;
  }).immediate();
}

function requireOwn(db: DB, me: Participant, projectId: number, path: string, now: number): Claim {
  const current = listClaims(db, projectId, now, path)[0];
  if (!current || current.participant_id !== me.id) {
    throw new HubError(404, `You do not hold a claim on ${path}${current ? ` (held by ${current.holder})` : ""}`);
  }
  return current;
}

export function heartbeat(db: DB, me: Participant, projectId: number, path: string, now: number): void {
  const c = requireOwn(db, me, projectId, path, now);
  db.prepare("UPDATE claims SET last_heartbeat = ? WHERE id = ?").run(now, c.id);
}

export function release(db: DB, me: Participant, projectId: number, path: string, now: number): void {
  const c = requireOwn(db, me, projectId, path, now);
  db.prepare("DELETE FROM claims WHERE id = ?").run(c.id);
  logEvent(db, projectId, "release", { path, by: me.name }, now);
}

const RENEWED = new WeakMap<DB, Map<number, number>>();
/**
 * A holder whose session is active (it is calling the hub, as its watcher does every few seconds) keeps its claims
 * without having to remember to renew them, so a long playtest does not lose them. Claims that already ran out
 * stay gone, and a holder that has gone quiet loses them after CLAIM_TTL_MS as before.
 */
export function renewFor(db: DB, participantId: number, now: number): void {
  let last = RENEWED.get(db);
  if (!last) RENEWED.set(db, (last = new Map()));
  if (now - (last.get(participantId) ?? -Infinity) < 60_000) return;
  last.set(participantId, now);
  db.prepare("UPDATE claims SET last_heartbeat = ? WHERE participant_id = ? AND last_heartbeat > ? AND last_heartbeat < ?")
    .run(now, participantId, now - CLAIM_TTL_MS, now - 30_000);
}
