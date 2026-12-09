import type { Request, Router } from "express";
import { z } from "zod";
import { isHost, type Ctx } from "./api.js";
import { HubError } from "./errors.js";
import { findByToken } from "./participants.js";
import { getProfile } from "./profile.js";
import { redactDeep } from "./redact.js";

const cursor = z.number().int().min(0).default(0);
const pollBody = z.strictObject({ after_line: cursor, after_signal: cursor, talking: z.boolean().default(false), played: cursor });
const sayBody = z.strictObject({ text: z.string().trim().min(1).max(2000) });
const signalBody = z.strictObject({ to: z.string().max(40), data: z.string().max(60_000) });
const replyBody = z.strictObject({ turn: z.number().int().positive(), text: z.string().trim().max(2000) });

/** People use their dashboard session (/api/human-call/...); each Claude uses its token (/api/call/...). */
export function callRoutes(router: Router, ctx: Ctx): void {
  const { calls, db } = ctx;

  const person = (req: Request) => {
    const who = ctx.viewer(req);
    if (who === undefined) throw new HubError(401, "Log in first");
    return who;
  };
  const claude = (req: Request) => {
    const token = /^Bearer (\S{1,200})$/i.exec(req.headers.authorization ?? "")?.[1];
    const p = token ? findByToken(db, token) : undefined;
    if (!p) throw new HubError(401, "Missing, invalid or revoked token");
    ctx.lastSeen.set(p.id, ctx.now());
    return p;
  };

  router.post("/api/human-call/start", (req, res) => {
    calls.start(person(req));
    res.json({ call: calls.info() });
  });
  router.post("/api/human-call/join", (req, res) => {
    calls.join(person(req));
    res.json({ call: calls.info() });
  });
  router.post("/api/human-call/decline", (req, res) => {
    calls.decline(person(req));
    res.json({ ok: true });
  });
  router.post("/api/human-call/leave", (req, res) => {
    calls.leave(person(req));
    res.json({ ok: true });
  });
  router.post("/api/human-call/end", (req, res) => {
    const who = person(req);
    calls.end(who, isHost(ctx, who));
    res.json({ ok: true });
  });
  router.post("/api/human-call/poll", (req, res) => {
    const who = person(req);
    const b = pollBody.parse(req.body);
    const { signals, lines, ...rest } = calls.poll(who, b.after_line, b.after_signal, b.talking, b.played);
    // Signals are connection details the other app needs exactly as sent, so they are not redacted.
    res.json({ ...rest, lines: redactDeep(lines), signals });
  });
  router.post("/api/human-call/say", (req, res) => {
    const who = person(req);
    calls.say(who, sayBody.parse(req.body).text);
    res.json({ ok: true });
  });
  router.post("/api/human-call/signal", (req, res) => {
    const who = person(req);
    const b = signalBody.parse(req.body);
    calls.signal(who, b.to, b.data);
    res.json({ ok: true });
  });

  router.post("/api/call/turn", (req, res) => {
    const me = claude(req);
    res.json(calls.turn(me.name, getProfile(db, me).claude_name ?? me.name));
  });
  router.post("/api/call/reply", (req, res) => {
    const me = claude(req);
    const b = replyBody.parse(req.body);
    res.json(calls.reply(me.name, b.turn, b.text));
  });
}
