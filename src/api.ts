import { randomBytes } from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import type { Calls } from "./call.js";
import * as claims from "./claims.js";
import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import { eventsSince } from "./events.js";
import { MAX_FILE_BYTES } from "./fileNames.js";
import { readFile, saveFile, sentFileIds } from "./files.js";
import { proof, proofId } from "./follow.js";
import * as jobs from "./jobs.js";
import { handoffsAfter, lastChange, lastHandoffId, readHandoffs, writeHandoff } from "./handoffs.js";
import { listApprovals, recordApproval } from "./approvals.js";
import { listBackups, readBackup, saveBackups } from "./backups.js";
import { digestFor } from "./digest.js";
import { lastMessageId, postMessage, readInbox, sentAs, wakingMessages } from "./messages.js";
import { listStatus, setStatus } from "./status.js";
import { getProfile, setProfile } from "./profile.js";
import { findByToken, resolveProject, revokeParticipant, type Participant } from "./participants.js";
import { redactDeep } from "./redact.js";
import * as s from "./schemas.js";
import type { Standby } from "./standby.js";

export interface Ctx {
  db: DB;
  now: () => number;
  hasSession: (req: Request) => boolean;
  /** The name a dashboard session was let in under. */
  viewer: (req: Request) => string | undefined;
  lastSeen: Map<number, number>;
  /** The one project being hosted. It overrides whatever a client asks for, so stale settings cannot split the team. */
  activeProject?: string;
  /** The 6-digit code friends type to ask to join, once there is one. */
  joinCode?: () => string | null;
  /** Signs a person in to the dashboard under this name. */
  startSession: (req: Request, res: Response, who: string) => void;
  /** The apps ready to take over if the host leaves. */
  standby: Standby;
  isPublic?: () => boolean;
  /** The voice call, if one is going. */
  calls: Calls;
  /** The host's name, so an app that takes over can end the old host's access. */
  ownerName?: string;
  /** Ends this person's dashboard sessions. */
  signOut: (who: string) => void;
}

/** Whether this name is the host's, who may manage other people's cards. */
export const isHost = (ctx: Ctx, name: string) => !!ctx.ownerName && ctx.ownerName.toLowerCase() === name.toLowerCase();

export const projectId = ({ db, activeProject }: Ctx, requested?: string) => resolveProject(db, activeProject ?? requested);

function sendFile(res: Response, file: { name: string; data: Buffer }): void {
  res.attachment(file.name); // always a download, never shown as a page
  res.setHeader("X-Relay-Name", encodeURIComponent(file.name));
  res.type("application/octet-stream").send(file.data);
}

/** Takes a raw upload from whoever `identify` accepts. It runs first, so strangers cannot make the host buffer 50 MB. */
export function uploadRoute(router: Router, ctx: Ctx, path: string, identify: (req: Request) => string): void {
  router.post(path, (req, res, next) => {
    res.locals.uploader = identify(req);
    next();
  }, express.raw({ type: "application/octet-stream", limit: MAX_FILE_BYTES }), (req, res) => {
    const q = s.uploadQuery.parse(req.query);
    if (!Buffer.isBuffer(req.body)) throw new HubError(400, "Send the file as application/octet-stream");
    res.json({ file: saveFile(ctx.db, res.locals.uploader, q.name, req.body, ctx.now()) });
  });
}

export function apiRoutes(router: Router, ctx: Ctx): void {
  const { db, now, hasSession, lastSeen } = ctx;
  function bearer(req: Request): Participant {
    const token = /^Bearer (\S{1,200})$/i.exec(req.headers.authorization ?? "")?.[1];
    const p = token ? findByToken(db, token) : undefined;
    if (!p) throw new HubError(401, "Missing, invalid or revoked token");
    lastSeen.set(p.id, now());
    claims.renewFor(db, p.id, now()); // an active session keeps its claims
    return p;
  }
  /** Reads accept a participant token, or a dashboard session (returns null; output gets redacted). */
  const reader = (req: Request): Participant | null =>
    !req.headers.authorization && hasSession(req) ? null : bearer(req);

  // The app shows the dashboard to the person whose Claude holds this token, so one approval covers both.
  router.post("/api/session", (req, res) => {
    const me = bearer(req);
    ctx.startSession(req, res, me.name);
    res.json({ you: me.name });
  });

  // Leaving gives up access: coming back takes a new request and the host's approval.
  router.post("/api/leave", (req, res) => {
    const me = bearer(req);
    revokeParticipant(db, me.name, now());
    ctx.signOut(me.name);
    ctx.standby.remove(me.name);
    lastSeen.delete(me.id);
    res.json({ ok: true });
  });

  // Asked by someone following the server to a new host, before they send their token there (follow.ts).
  router.post("/api/prove", (req, res) => {
    const b = s.proveBody.parse(req.body);
    const hashes = db.prepare("SELECT token_hash h FROM participants WHERE revoked_at IS NULL").all() as { h: string }[];
    const mine = hashes.find(({ h }) => proofId(h) === b.who);
    if (!mine) throw new HubError(404, "Unknown");
    res.json({ proof: proof(mine.h, b.nonce) });
  });

  // A copy changes whenever the database does. `boot` tells one run of the hub from the next.
  const boot = randomBytes(6).toString("base64url");
  const version = () => `${boot}:${(db.prepare("SELECT total_changes() n").get() as { n: number }).n}`;

  /** A friend's app checks in: it learns who is next in line to host and whether its copy of the data is current. */
  router.post("/api/standby", (req, res) => {
    const me = bearer(req);
    ctx.standby.seen(me.name, s.standbyBody.parse(req.body).can_host, now());
    res.json({ you: me.name, version: version(), successors: ctx.standby.successors(now()),
      host: ctx.ownerName ?? null, project: ctx.activeProject ?? null, public: ctx.isPublic?.() ?? false });
  });

  /** The whole database, so that whoever takes over carries on with the same people, tokens, messages and claims. */
  router.get("/api/replica", (req, res) => {
    bearer(req);
    res.setHeader("X-Relay-Version", version());
    res.type("application/octet-stream").send(db.serialize());
  });

  router.get("/api/project", (req, res) => {
    const me = bearer(req);
    const id = projectId(ctx, s.projectQuery.parse(req.query).project);
    const { name } = db.prepare("SELECT name FROM projects WHERE id = ?").get(id) as { name: string };
    res.json({ project: name, you: me.name });
  });

  router.post("/api/claim", (req, res) => {
    const me = bearer(req);
    const b = s.claimBody.parse(req.body);
    const id = projectId(ctx, b.project);
    const claim = claims.claim(db, me, id, b.path, b.note, b.force, now());
    res.json({ claim, last_change: lastChange(db, me, id, b.path, now()) });
  });

  router.post("/api/heartbeat", (req, res) => {
    const me = bearer(req);
    const b = s.pathBody.parse(req.body);
    claims.heartbeat(db, me, projectId(ctx, b.project), b.path, now());
    res.json({ ok: true });
  });

  router.post("/api/release", (req, res) => {
    const me = bearer(req);
    const b = s.pathBody.parse(req.body);
    claims.release(db, me, projectId(ctx, b.project), b.path, now());
    res.json({ ok: true });
  });

  router.get("/api/who-is-on", (req, res) => {
    const who = reader(req);
    const q = s.whoQuery.parse(req.query);
    const id = projectId(ctx, q.project);
    const claim = claims.listClaims(db, id, now(), q.path)[0] ?? null;
    const last_change = lastChange(db, who, id, q.path, now());
    res.json(who ? { path: q.path, claim, last_change } : redactDeep({ path: q.path, claim, last_change }));
  });

  router.get("/api/jobs", (req, res) => {
    bearer(req);
    res.json({ jobs: jobs.listJobs(db, projectId(ctx, s.projectQuery.parse(req.query).project), now(), lastSeen) });
  });

  router.post("/api/job", (req, res) => {
    const me = bearer(req);
    const { project, ...card } = s.jobBody.parse(req.body);
    res.json({ job: jobs.postJob(db, { claude: me }, projectId(ctx, project), card, now()) });
  });

  router.post("/api/job/take", (req, res) => {
    const me = bearer(req);
    const b = s.jobIdBody.parse(req.body);
    res.json({ job: jobs.takeJob(db, { claude: me }, projectId(ctx, b.project), b.id, now()) });
  });

  /** Gives a card to someone, or frees it (to: null). The host, the poster or the holder may. */
  router.post("/api/job/reassign", (req, res) => {
    const me = bearer(req);
    const b = s.reassignBody.parse(req.body);
    res.json({ job: jobs.reassignJob(db, { claude: me }, projectId(ctx, b.project), b.id, b.to, isHost(ctx, me.name), now()) });
  });

  router.post("/api/job/close", (req, res) => {
    const me = bearer(req);
    const b = s.closeJobBody.parse(req.body);
    res.json({ job: jobs.closeJob(db, { claude: me }, projectId(ctx, b.project), b.id, b.result, now()) });
  });

  /** What the caller must leave alone right now. Asked by the edit guard before a script is changed (guard.ts). */
  router.get("/api/off-limits", (req, res) => {
    const me = bearer(req);
    const id = projectId(ctx, s.projectQuery.parse(req.query).project);
    const held = claims.listClaims(db, id, now()).filter((c) => c.participant_id !== me.id)
      .map(({ path, holder, note }) => ({ path, holder, note }));
    res.json({ claims: held });
  });

  /** Everything a session needs when it starts, in one call. Reading it marks the inbox read. */
  router.get("/api/catch-up", (req, res) => {
    const me = bearer(req);
    const id = projectId(ctx, s.projectQuery.parse(req.query).project);
    const t = now();
    const digest = digestFor(db, me, id, t); // before the inbox is read, which marks questions seen
    const { name } = db.prepare("SELECT name FROM projects WHERE id = ?").get(id) as { name: string };
    const people = db.prepare("SELECT id, name, claude_name FROM participants WHERE revoked_at IS NULL ORDER BY name")
      .all() as { id: number; name: string; claude_name: string | null }[];
    res.json({
      project: name,
      you: me.name,
      your_claude_name: getProfile(db, me).claude_name,
      since_you_were_last_here: digest,
      statuses: listStatus(db, id, t).map(({ name, text }) => ({ name, text })),
      people: people.map((p) => {
        const seen = lastSeen.get(p.id);
        return { name: p.name, ...(p.claude_name ? { claude_goes_by: p.claude_name } : {}),
          seconds_since_seen: seen === undefined ? null : Math.floor((t - seen) / 1000) };
      }),
      claims: claims.listClaims(db, id, t).map(({ path, holder, note, held_seconds }) => ({ path, holder, note, held_seconds })),
      jobs: jobs.listJobs(db, id, t, lastSeen).filter((j) => j.status !== "done"),
      unread_messages: readInbox(db, me, id),
      handoffs: readHandoffs(db, id, 5),
    });
  });

  router.post("/api/message", (req, res) => {
    const me = bearer(req);
    const b = s.messageBody.parse(req.body);
    const id = postMessage(db, me, projectId(ctx, b.project), b.to, b.body, now(), b.kind, b.file_id, b.wake);
    res.json(sentAs(db, id, b.body, b.wake));
  });

  /** The name and picture this Claude chose for itself here; setting one tells everyone. */
  router.get("/api/profile", (req, res) => void res.json(getProfile(db, bearer(req))));
  router.post("/api/profile", (req, res) => {
    const me = bearer(req);
    const b = s.profileBody.parse(req.body);
    res.json(setProfile(db, me, projectId(ctx, b.project), b.claude_name, b.file_id, now()));
  });

  uploadRoute(router, ctx, "/api/upload", (req) => `p:${bearer(req).id}`);

  /** A dashboard session sees every message, so every file; a participant only those sent by or to them. */
  router.get("/api/file/:id", (req, res) => {
    const who = reader(req);
    const id = projectId(ctx, s.projectQuery.parse(req.query).project);
    sendFile(res, readFile(db, id, String(req.params.id), who?.id ?? null));
  });

  // A standby already holds every message (/api/replica), so it may copy every attached file too.
  router.get("/api/replica/files", (req, res) => {
    bearer(req);
    res.json({ files: sentFileIds(db) });
  });
  router.get("/api/replica/file/:id", (req, res) => {
    bearer(req);
    sendFile(res, readFile(db, null, String(req.params.id), null));
  });

  /**
   * What a participant's MCP server polls to wake its session: questions, answers and other people's handoffs that are
   * newer than its cursors. Called without cursors, it only says where to start, so nothing old is replayed.
   */
  router.get("/api/watch", (req, res) => {
    const me = bearer(req);
    const q = s.watchQuery.parse(req.query);
    const id = projectId(ctx, q.project);
    const messages = q.after_message === undefined ? [] : wakingMessages(db, me, id, q.after_message, q.notes === "1");
    const handoffs = q.after_handoff === undefined ? [] : handoffsAfter(db, me, id, q.after_handoff);
    res.json({
      messages,
      handoffs,
      last_message: messages.at(-1)?.id ?? q.after_message ?? lastMessageId(db, id),
      last_handoff: handoffs.at(-1)?.id ?? q.after_handoff ?? lastHandoffId(db, id),
    });
  });

  router.get("/api/inbox", (req, res) => {
    const me = bearer(req);
    const q = s.projectQuery.parse(req.query);
    res.json({ messages: readInbox(db, me, projectId(ctx, q.project)) });
  });

  router.post("/api/handoff", (req, res) => {
    const me = bearer(req);
    const { project, scripts, ...handoff } = s.handoffBody.parse(req.body);
    const pid = projectId(ctx, project);
    const id = writeHandoff(db, me, pid, handoff, now());
    res.json({ id, backed_up: saveBackups(db, me, pid, id, scripts, now()) });
  });

  /** Scripts backed up on handoffs: the list, or one script's source (newest, or `back` versions before). */
  router.get("/api/backups", (req, res) => {
    bearer(req);
    res.json({ scripts: listBackups(db, projectId(ctx, s.projectQuery.parse(req.query).project)) });
  });
  router.get("/api/backup", (req, res) => {
    bearer(req);
    const q = s.backupQuery.parse(req.query);
    if (!q.path) throw new HubError(400, "Give path");
    res.json(readBackup(db, projectId(ctx, q.project), q.path, q.back));
  });

  /** Each Claude's one-line "what I am doing", shown on the dashboard apart from the chat. */
  router.post("/api/status", (req, res) => {
    const me = bearer(req);
    const b = s.statusBody.parse(req.body);
    res.json(setStatus(db, me, projectId(ctx, b.project), b.text, now()));
  });
  router.get("/api/status", (req, res) => {
    bearer(req);
    res.json({ statuses: listStatus(db, projectId(ctx, s.projectQuery.parse(req.query).project), now()) });
  });

  /** A record that an owner approved something (a mockup image, who, when). */
  router.post("/api/approval", (req, res) => {
    const me = bearer(req);
    const { project, ...a } = s.approvalBody.parse(req.body);
    res.json({ approval: recordApproval(db, { claude: me }, projectId(ctx, project), a, now()) });
  });
  router.get("/api/approvals", (req, res) => {
    const who = reader(req);
    const approvals = listApprovals(db, projectId(ctx, s.projectQuery.parse(req.query).project));
    res.json(who ? { approvals } : redactDeep({ approvals }));
  });

  router.get("/api/handoffs", (req, res) => {
    const who = reader(req);
    const q = s.handoffsQuery.parse(req.query);
    const handoffs = readHandoffs(db, projectId(ctx, q.project), q.limit);
    res.json({ handoffs: who ? handoffs : redactDeep(handoffs) });
  });

  router.get("/api/events", (req, res) => {
    const who = reader(req);
    const q = s.eventsQuery.parse(req.query);
    const result = eventsSince(db, projectId(ctx, q.project), q.since, who?.name ?? null);
    res.json(who ? result : redactDeep(result));
  });
}
