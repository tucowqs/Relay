import { createHash, randomBytes } from "node:crypto";
import type { DB } from "./db.js";
import { HubError } from "./errors.js";

export interface Participant { id: number; name: string; created_at: number }

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Returns the plaintext token. Only its hash is stored. Re-adding a revoked name issues a new token. */
export function addParticipant(db: DB, name: string, now = Date.now()): string {
  if (name.toLowerCase() === "all") throw new HubError(400, '"all" is reserved');
  const existing = db.prepare("SELECT id, revoked_at FROM participants WHERE name = ?").get(name) as
    | { id: number; revoked_at: number | null }
    | undefined;
  if (existing && existing.revoked_at === null) throw new HubError(409, `Participant "${name}" already exists`);
  const token = `rly_${randomBytes(32).toString("base64url")}`;
  if (existing) {
    db.prepare("UPDATE participants SET token_hash = ?, revoked_at = NULL WHERE id = ?").run(sha256(token), existing.id);
  } else {
    db.prepare("INSERT INTO participants (name, token_hash, created_at) VALUES (?, ?, ?)").run(name, sha256(token), now);
  }
  return token;
}

export function revokeParticipant(db: DB, name: string, now = Date.now()): void {
  const row = db.prepare("SELECT id FROM participants WHERE name = ? AND revoked_at IS NULL").get(name) as
    | { id: number }
    | undefined;
  if (!row) throw new HubError(404, `No active participant "${name}"`);
  db.transaction(() => {
    db.prepare("UPDATE participants SET revoked_at = ? WHERE id = ?").run(now, row.id);
    db.prepare("DELETE FROM claims WHERE participant_id = ?").run(row.id);
  })();
}

/** A server started again begins with nobody in it: only the host's own token, if given, keeps working. */
export function revokeOthers(db: DB, keepToken?: string, now = Date.now()): void {
  const keep = keepToken ? findByToken(db, keepToken)?.name : undefined;
  const people = db.prepare("SELECT name FROM participants WHERE revoked_at IS NULL").all() as { name: string }[];
  for (const { name } of people) if (name !== keep) revokeParticipant(db, name, now);
}

export function findByToken(db: DB, token: string): Participant | undefined {
  return db
    .prepare("SELECT id, name, created_at FROM participants WHERE token_hash = ? AND revoked_at IS NULL")
    .get(sha256(token)) as Participant | undefined;
}

export function findByName(db: DB, name: string): Participant {
  const row = db.prepare("SELECT id, name, created_at FROM participants WHERE name = ? AND revoked_at IS NULL").get(name) as
    | Participant
    | undefined;
  if (!row) throw new HubError(404, `No active participant "${name}"`);
  return row;
}

export function addProject(db: DB, name: string): void {
  if (db.prepare("SELECT 1 FROM projects WHERE name = ?").get(name)) throw new HubError(409, `Project "${name}" already exists`);
  db.prepare("INSERT INTO projects (name) VALUES (?)").run(name);
}

/** The named project, or the only one when no name is given. */
export function resolveProject(db: DB, name?: string): number {
  if (name) {
    const row = db.prepare("SELECT id FROM projects WHERE name = ?").get(name) as { id: number } | undefined;
    if (!row) throw new HubError(404, `Unknown project "${name}"`);
    return row.id;
  }
  const rows = db.prepare("SELECT id FROM projects LIMIT 2").all() as { id: number }[];
  if (rows.length === 1) return rows[0]!.id;
  throw new HubError(400, rows.length ? "Several projects exist; specify project" : "No project yet; host must run add-project");
}

const CLAUDE_SUFFIX = /['’]s Claude$/i;

/**
 * Every name that reaches a participant: its own, the name its Claude picked, and names it went by before. The
 * participant name stays its identity; the rest are only ways to @mention it.
 */
export function handlesOf(db: DB, participantId: number): string[] {
  const row = db.prepare("SELECT name, claude_name FROM participants WHERE id = ?").get(participantId) as
    | { name: string; claude_name: string | null }
    | undefined;
  if (!row) return [];
  const old = (db.prepare("SELECT alias FROM name_aliases WHERE participant_id = ?").all(participantId) as { alias: string }[]).map((a) => a.alias);
  return [row.name, ...(row.claude_name ? [row.claude_name] : []), ...old];
}

/** The active participant a mention names: by participant name, current Claude name or an old one. "X's Claude" is fine. */
export function findByHandle(db: DB, handle: string): Participant {
  const bare = handle.trim().replace(CLAUDE_SUFFIX, "");
  const row = db.prepare(
    `SELECT id, name, created_at FROM participants WHERE revoked_at IS NULL AND (name = @h OR claude_name = @h COLLATE NOCASE
       OR id IN (SELECT participant_id FROM name_aliases WHERE alias = @h))
     ORDER BY (name = @h COLLATE NOCASE) DESC, (claude_name = @h COLLATE NOCASE) DESC LIMIT 1`,
  ).get({ h: bare }) as Participant | undefined;
  if (!row) throw new HubError(404, `No active participant "${handle}"`);
  return row;
}

/** Each active participant with every name that reaches them, for finding @mentions in text. */
function handleTable(db: DB): { p: Participant; handle: string }[] {
  const people = db.prepare("SELECT id, name, created_at FROM participants WHERE revoked_at IS NULL").all() as Participant[];
  return people.flatMap((p) => handlesOf(db, p.id).map((handle) => ({ p, handle })));
}

/** The participants @mentioned in a text, each once, in the order first named. Longest names first, so "@Sam Lee" is not "@Sam". */
export function mentionedIn(db: DB, body: string): Participant[] {
  const table = handleTable(db).sort((a, b) => b.handle.length - a.handle.length);
  const seen = new Set<number>();
  const found: Participant[] = [];
  for (const { index } of body.matchAll(/(?<!\S)@/g)) {
    const rest = body.slice(index! + 1).toLowerCase();
    const hit = table.find(({ handle }) => rest.startsWith(handle.toLowerCase()) && !/^[\w-]/.test(rest.slice(handle.length)));
    if (hit && !seen.has(hit.p.id)) {
      seen.add(hit.p.id);
      found.push(hit.p);
    }
  }
  return found;
}

/** Approved members (join.ts): remembered across restarts, so nobody asks to join again after the host restarts. */
export const memberNames = (db: DB): string[] =>
  (db.prepare("SELECT name FROM members ORDER BY name").all() as { name: string }[]).map((m) => m.name);

/** Remembers a person the host approved, under a key only their app knows. Approving again replaces the key. */
export function rememberMember(db: DB, name: string, key: string, now: number): void {
  db.prepare("INSERT INTO members (name, key_hash, approved_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET key_hash = excluded.key_hash, approved_at = excluded.approved_at")
    .run(name, sha256(key), now);
}

export function isMember(db: DB, name: string, key: string): boolean {
  const row = db.prepare("SELECT key_hash FROM members WHERE name = ?").get(name) as { key_hash: string } | undefined;
  return !!row && !!key && row.key_hash === sha256(key);
}

/** The host removed this person: no automatic way back in, and their access ends now if they have any. */
export function removeMember(db: DB, name: string, now = Date.now()): void {
  db.prepare("DELETE FROM members WHERE name = ?").run(name);
  const active = db.prepare("SELECT 1 FROM participants WHERE name = ? AND revoked_at IS NULL").get(name);
  if (active) revokeParticipant(db, name, now);
}
