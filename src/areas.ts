import { purgeExpired } from "./claims.js";
import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import { logEvent } from "./events.js";
import { actorName, tell, type Actor } from "./messages.js";
import type { Participant } from "./participants.js";

/**
 * An area is part of the game one person owns: a Studio path and everything beneath it. It stays theirs until they
 * give it up, even while they are away. Anyone else has to ask before claiming a script inside it.
 */
export interface Area { id: number; path: string; owner: string; note: string; created_at: number }
/** A request to edit inside someone's area: waiting for an answer, or approved and not yet finished with. */
export interface Access {
  id: number; area: string; owner: string; by: string; path: string; reason: string; status: "pending" | "approved"; created_at: number;
}

/** An approval nobody uses lapses after this long. Once used, it lasts until the claims made under it end. */
export const UNUSED_ACCESS_MS = 60 * 60 * 1000;
export const MAX_AREAS = 50;
export const MAX_WAITING = 10;

export const covers = (area: string, path: string) => path === area || path.startsWith(`${area}.`);

type AreaRow = Area & { participant_id: number };
const AREAS = `SELECT a.id, a.path, p.name AS owner, a.participant_id, a.note, a.created_at
  FROM areas a JOIN participants p ON p.id = a.participant_id WHERE a.project_id = ? ORDER BY a.path`;
const rows = (db: DB, projectId: number) => db.prepare(AREAS).all(projectId) as AreaRow[];
const strip = ({ participant_id: _, ...area }: AreaRow): Area => area;

export const listAreas = (db: DB, projectId: number): Area[] => rows(db, projectId).map(strip);

/** The area a path lies in. Areas of different people never overlap, so there is at most one owner. */
const areaOver = (db: DB, projectId: number, path: string) => rows(db, projectId).find((a) => covers(a.path, path));

export function ownArea(db: DB, me: Participant, projectId: number, path: string, note: string, now: number): Area {
  return db.transaction(() => {
    const all = rows(db, projectId);
    const clash = all.find((a) => a.participant_id !== me.id && (covers(a.path, path) || covers(path, a.path)));
    if (clash) throw new HubError(409, `${clash.owner} already owns ${clash.path}`, { owner: clash.owner, area: clash.path, note: clash.note });
    const mine = all.filter((a) => a.participant_id === me.id);
    if (mine.some((a) => a.path === path)) {
      db.prepare("UPDATE areas SET note = ? WHERE project_id = ? AND path = ?").run(note, projectId, path);
    } else {
      if (mine.length >= MAX_AREAS) throw new HubError(429, "That is a lot of areas. Give some up, or own a folder instead of each script.");
      db.prepare("INSERT INTO areas (project_id, participant_id, path, note, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(projectId, me.id, path, note, now);
      logEvent(db, projectId, "area", { path, by: me.name, note }, now);
    }
    return strip(rows(db, projectId).find((a) => a.path === path)!);
  }).immediate();
}

const isOwner = (by: Actor, owner: string) => actorName(by).toLowerCase() === owner.toLowerCase();

/** The owner gives an area up. The host, as a person, can remove anyone's: an owner may be gone for good. */
export function dropArea(db: DB, by: Actor, isHost: boolean, projectId: number, path: string, now: number): void {
  const area = rows(db, projectId).find((a) => a.path === path);
  if (!area) throw new HubError(404, `Nobody owns ${path}`);
  if (!isOwner(by, area.owner) && !isHost) throw new HubError(403, `${path} belongs to ${area.owner}`);
  db.prepare("DELETE FROM areas WHERE id = ?").run(area.id);
  logEvent(db, projectId, "area_removed", { path, by: actorName(by), owner: area.owner }, now);
}

/** Ends approvals that were never used, and ones whose work is over: every claim made under them is gone. */
function endSpent(db: DB, now: number): void {
  purgeExpired(db, now);
  db.prepare(
    `DELETE FROM access WHERE status = 'approved' AND (
       (used = 0 AND decided_at <= @stale) OR
       (used = 1 AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.participant_id = access.participant_id
          AND (c.path = access.path OR substr(c.path, 1, length(access.path) + 1) = access.path || '.'))))`,
  ).run({ stale: now - UNUSED_ACCESS_MS });
}

type AccessRow = Access & { participant_id: number };
function accessRows(db: DB, projectId: number, now: number): AccessRow[] {
  endSpent(db, now);
  return db.prepare(
    `SELECT x.id, a.path AS area, o.name AS owner, r.name AS "by", x.participant_id, x.path, x.reason, x.status, x.created_at
     FROM access x JOIN areas a ON a.id = x.area_id JOIN participants o ON o.id = a.participant_id
       JOIN participants r ON r.id = x.participant_id
     WHERE a.project_id = ? AND r.revoked_at IS NULL ORDER BY x.id`,
  ).all(projectId) as AccessRow[];
}

export const listAccess = (db: DB, projectId: number, now: number): Access[] =>
  accessRows(db, projectId, now).map(({ participant_id: _, ...x }) => x);

export function requestAccess(db: DB, me: Participant, projectId: number, path: string, reason: string, now: number): Access {
  return db.transaction(() => {
    const area = areaOver(db, projectId, path);
    if (!area) throw new HubError(400, `Nobody owns ${path}: claim it as usual`);
    if (area.participant_id === me.id) throw new HubError(400, `${area.path} is your own area`);
    const mine = accessRows(db, projectId, now).filter((x) => x.participant_id === me.id);
    const same = mine.find((x) => x.path === path);
    if (same) return same;
    if (mine.filter((x) => x.status === "pending").length >= MAX_WAITING) {
      throw new HubError(429, "You already have many requests waiting. Wait for answers first.");
    }
    const id = Number(db.prepare("INSERT INTO access (area_id, participant_id, path, reason, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(area.id, me.id, path, reason, now).lastInsertRowid);
    logEvent(db, projectId, "access_asked", { id, path, by: me.name, owner: area.owner }, now);
    tell(db, { claude: me }, projectId, area.owner,
      `Request ${id}: ${me.name} asks to edit ${path}, inside your area ${area.path}. Their reason: ${reason}`, now, "request");
    return listAccess(db, projectId, now).find((x) => x.id === id)!;
  }).immediate();
}

/** The owner answers a request. The host, as a person, can answer for an owner who is away. */
export function decideAccess(db: DB, by: Actor, isHost: boolean, projectId: number, id: number, approve: boolean, now: number): void {
  db.transaction(() => {
    const asked = accessRows(db, projectId, now).find((x) => x.id === id && x.status === "pending");
    if (!asked) throw new HubError(404, "No waiting request with that id");
    if (!isOwner(by, asked.owner) && !isHost) throw new HubError(403, `Only ${asked.owner} can answer this`);
    if (approve) db.prepare("UPDATE access SET status = 'approved', decided_at = ? WHERE id = ?").run(now, id);
    else db.prepare("DELETE FROM access WHERE id = ?").run(id);
    logEvent(db, projectId, approve ? "access_approved" : "access_denied", { id, path: asked.path, by: actorName(by), for: asked.by }, now);
    tell(db, by, projectId, asked.by, approve
      ? `Approved: you may claim and edit ${asked.path}. The approval ends when you release your claims there, or in an hour if unused.`
      : `Declined: do not edit ${asked.path}.`, now, "answer");
  }).immediate();
}

/** Refuses a claim inside someone else's area unless they approved it. */
export function mayEdit(db: DB, me: Participant, projectId: number, path: string, now: number): void {
  const area = areaOver(db, projectId, path);
  if (!area || area.participant_id === me.id) return;
  const mine = accessRows(db, projectId, now).filter((x) => x.participant_id === me.id && covers(x.path, path));
  if (mine.some((x) => x.status === "approved")) return;
  throw new HubError(403, `${path} is inside ${area.path}, which ${area.owner} owns. ${mine.length
    ? "Your request is still waiting for an answer." : "Ask first with request_access, and edit only once it is approved."}`,
  { owner: area.owner, area: area.path, note: area.note, waiting: mine.length > 0 });
}

/** A claim was made under an approval, so the approval now lasts as long as the work does. */
export function markUsed(db: DB, me: Participant, path: string): void {
  db.prepare(
    `UPDATE access SET used = 1 WHERE status = 'approved' AND participant_id = @me
       AND (@path = path OR substr(@path, 1, length(path) + 1) = path || '.')`,
  ).run({ me: me.id, path });
}

/** What a participant must not edit right now: other people's areas (less what they were approved for) and claims. */
export function offLimits(db: DB, me: Participant, projectId: number, now: number) {
  const approved = accessRows(db, projectId, now).filter((x) => x.participant_id === me.id && x.status === "approved").map((x) => x.path);
  return {
    areas: rows(db, projectId).filter((a) => a.participant_id !== me.id).map(({ path, owner, note }) => ({ path, owner, note })),
    approved,
  };
}
