import express, { type Request, type Router } from "express";
import path from "node:path";
import { isHost, projectId, uploadRoute, type Ctx } from "./api.js";
import { listApprovals, recordApproval } from "./approvals.js";
import { handlesOf, mentionedIn, memberNames } from "./participants.js";
import { listStatus } from "./status.js";
import { listClaims, purgeExpired } from "./claims.js";
import { ROOT } from "./db.js";
import { HubError } from "./errors.js";
import { readHandoffs } from "./handoffs.js";
import { closeJob, listJobs, postJob, reassignJob, takeJob } from "./jobs.js";
import { postHumanMessage, recentMessages } from "./messages.js";
import { resolveProject } from "./participants.js";
import { redactDeep } from "./redact.js";
import { approvalBody, closeJobBody, humanMessageBody, jobBody, jobIdBody, projectQuery, reassignBody } from "./schemas.js";

export function dashboardRoutes(router: Router, ctx: Ctx): void {
  const { db, now, hasSession, lastSeen, activeProject } = ctx;
  router.use(express.static(path.join(ROOT, "public")));

  router.get("/api/state", (req, res) => {
    if (!hasSession(req)) throw new HubError(401, "Log in first");
    const q = projectQuery.parse(req.query);
    const all = (db.prepare("SELECT id, name FROM projects ORDER BY id").all() as { id: number; name: string }[]);
    // While hosting, only the hosted project exists as far as anyone can see.
    const hosted = activeProject ? resolveProject(db, activeProject) : undefined;
    const projects = all.filter((p) => hosted === undefined || p.id === hosted).map((p) => p.name);
    const project = activeProject ? projects[0] : q.project ?? projects[0];
    const id = project ? resolveProject(db, project) : 0;
    const people = db.prepare("SELECT id, name, claude_name FROM participants WHERE revoked_at IS NULL ORDER BY name").all() as {
      id: number; name: string; claude_name: string | null;
    }[];
    const t = now();
    res.json(redactDeep({
      you: ctx.viewer(req),
      projects,
      project: project ?? null,
      join_code: ctx.joinCode?.() ?? null,
      participants: people.map((p) => {
        const seen = lastSeen.get(p.id);
        return { name: p.name, claude_name: p.claude_name, handles: handlesOf(db, p.id),
          seconds_since_seen: seen === undefined ? null : Math.floor((t - seen) / 1000) };
      }),
      host: ctx.ownerName ?? null,
      call: ctx.calls.info(),
      you_are_host: isHost(ctx, ctx.viewer(req) ?? ""),
      members: memberNames(db),
      statuses: listStatus(db, id, t),
      approvals: listApprovals(db, id),
      claims: listClaims(db, id, t),
      jobs: listJobs(db, id, t, lastSeen),
      messages: recentMessages(db, id),
      handoffs: readHandoffs(db, id, 20),
    }));
  });

  // The only writes a dashboard session may make. Participant tokens use /api/upload and /api/message instead.
  uploadRoute(router, ctx, "/api/human-upload", (req) => {
    const who = ctx.viewer(req);
    if (who === undefined) throw new HubError(401, "Log in first");
    return `h:${who}`;
  });

  router.post("/api/human-message", (req, res) => {
    const who = ctx.viewer(req);
    if (who === undefined) throw new HubError(401, "Log in first");
    const b = humanMessageBody.parse(req.body);
    // A person who @mentions someone wakes that person's Claude, which answers by itself.
    // Names typed in the text count too, so a mention that was not picked from the list still reaches them.
    const given = (Array.isArray(b.to) ? b.to : b.to ? [b.to] : []).filter((n) => n.toLowerCase() !== "all");
    const to = given.length ? b.to : mentionedIn(db, b.body).map((p) => p.name);
    const named = given.length > 0 || (Array.isArray(to) && to.length > 0);
    const kind = named ? "question" : "note";
    res.json({ id: postHumanMessage(db, who, projectId(ctx, b.project), to, b.body, now(), b.file_id, kind) });
  });

  // A person acts on the board under their own name.
  const person = (req: Request) => {
    const human = ctx.viewer(req);
    if (human === undefined) throw new HubError(401, "Log in first");
    return { by: { human } };
  };

  router.post("/api/human-job", (req, res) => {
    const { by } = person(req);
    const { project, ...card } = jobBody.parse(req.body);
    res.json({ job: postJob(db, by, projectId(ctx, project), card, now()) });
  });
  router.post("/api/human-job/take", (req, res) => {
    const { by } = person(req);
    const b = jobIdBody.parse(req.body);
    res.json({ job: takeJob(db, by, projectId(ctx, b.project), b.id, now()) });
  });
  router.post("/api/human-job/reassign", (req, res) => {
    const { by } = person(req);
    const b = reassignBody.parse(req.body);
    res.json({ job: reassignJob(db, by, projectId(ctx, b.project), b.id, b.to, isHost(ctx, by.human), now()) });
  });
  router.post("/api/human-approval", (req, res) => {
    const { by } = person(req);
    const { project, ...a } = approvalBody.parse(req.body);
    res.json({ approval: recordApproval(db, by, projectId(ctx, project), a, now()) });
  });
  router.post("/api/human-job/close", (req, res) => {
    const { by } = person(req);
    const b = closeJobBody.parse(req.body);
    res.json({ job: closeJob(db, by, projectId(ctx, b.project), b.id, b.result, now()) });
  });
  // Change notifications only; the page refetches /api/state. Polling the DB also catches CLI writes.
  router.get("/api/stream", (req, res) => {
    if (!hasSession(req)) throw new HubError(401, "Log in first");
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const version = () => {
      purgeExpired(db, now());
      return JSON.stringify(db.prepare(
        `SELECT (SELECT MAX(id) FROM events) e, (SELECT COUNT(*) FROM participants WHERE revoked_at IS NULL) p,
                (SELECT COUNT(*) FROM projects) j`,
      ).get());
    };
    let last = version();
    let ticks = 0;
    res.write("data: ready\n\n");
    const timer = setInterval(() => {
      if (!hasSession(req)) return void res.end();
      const v = version();
      if (v !== last) {
        last = v;
        res.write("data: change\n\n");
      } else if (++ticks % 15 === 0) res.write(": keepalive\n\n");
    }, 1000);
    res.on("close", () => clearInterval(timer));
  });
}
