import type { Request, Router } from "express";
import * as claims from "./claims.js";
import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import { eventsSince } from "./events.js";
import { handoffsAfter, lastHandoffId, readHandoffs, writeHandoff } from "./handoffs.js";
import { lastMessageId, postMessage, readInbox, wakingMessages } from "./messages.js";
import { findByToken, resolveProject, type Participant } from "./participants.js";
import { redactDeep } from "./redact.js";
import * as s from "./schemas.js";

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
}

export const projectId = ({ db, activeProject }: Ctx, requested?: string) => resolveProject(db, activeProject ?? requested);

export function apiRoutes(router: Router, ctx: Ctx): void {
  const { db, now, hasSession, lastSeen } = ctx;
  function bearer(req: Request): Participant {
    const token = /^Bearer (\S{1,200})$/i.exec(req.headers.authorization ?? "")?.[1];
    const p = token ? findByToken(db, token) : undefined;
    if (!p) throw new HubError(401, "Missing, invalid or revoked token");
    lastSeen.set(p.id, now());
    return p;
  }
  /** Reads accept a participant token, or a dashboard session (returns null; output gets redacted). */
  const reader = (req: Request): Participant | null =>
    !req.headers.authorization && hasSession(req) ? null : bearer(req);

  router.get("/api/project", (req, res) => {
    const me = bearer(req);
    const id = projectId(ctx, s.projectQuery.parse(req.query).project);
    const { name } = db.prepare("SELECT name FROM projects WHERE id = ?").get(id) as { name: string };
    res.json({ project: name, you: me.name });
  });

  router.post("/api/claim", (req, res) => {
    const me = bearer(req);
    const b = s.claimBody.parse(req.body);
    res.json({ claim: claims.claim(db, me, projectId(ctx, b.project), b.path, b.note, b.force, now()) });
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
    const claim = claims.listClaims(db, projectId(ctx, q.project), now(), q.path)[0] ?? null;
    res.json({ path: q.path, claim: who ? claim : redactDeep(claim) });
  });

  router.post("/api/message", (req, res) => {
    const me = bearer(req);
    const b = s.messageBody.parse(req.body);
    res.json({ id: postMessage(db, me, projectId(ctx, b.project), b.to, b.body, now(), b.kind) });
  });

  /**
   * What a participant's MCP server polls to wake its session: questions, answers and other people's handoffs that are
   * newer than its cursors. Called without cursors, it only says where to start, so nothing old is replayed.
   */
  router.get("/api/watch", (req, res) => {
    const me = bearer(req);
    const q = s.watchQuery.parse(req.query);
    const id = projectId(ctx, q.project);
    const messages = q.after_message === undefined ? [] : wakingMessages(db, me, id, q.after_message);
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
    const { project, ...handoff } = s.handoffBody.parse(req.body);
    res.json({ id: writeHandoff(db, me, projectId(ctx, project), handoff, now()) });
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
