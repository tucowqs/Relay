import { randomBytes } from "node:crypto";
import type { Request, Router } from "express";
import { z } from "zod";
import { HubError } from "./errors.js";
import { sha256 } from "./participants.js";
import { name } from "./schemas.js";
import type { Sessions } from "./session.js";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_ASKS = 10; // per address
const REQUEST_MS = 10 * 60 * 1000;
const MAX_PENDING = 10;

const memberKey = z.string().regex(/^[\w-]{20,100}$/);
const joinBody = z.strictObject({ username: name, kind: z.enum(["claude", "dashboard"]).default("claude"), member_key: memberKey.optional() });

interface JoinRequest {
  username: string; kind: "claude" | "dashboard"; secret: string;
  status: "pending" | "approved" | "denied"; at: number; token?: string; memberKey?: string;
}

export interface JoinOptions {
  project?: string;
  /** True if the name already has access, so the host is warned that approving replaces it. */
  exists: (username: string) => boolean;
  issueToken: (username: string) => string;
  /** Whether this name was approved before and this key is the one its app was given then. */
  isMember?: (username: string, key: string) => boolean;
  /** Called when the host approves someone, with the key their app keeps to come back without asking again. */
  remember?: (username: string, key: string) => void;
  onChange?: () => void;
}

/** Host approval is the only gate. Requests live in memory, so stopping the hub drops them. */
export function createJoin(opts: JoinOptions, now: () => number = Date.now) {
  const requests = new Map<string, JoinRequest>();
  const asks = new Map<string, { count: number; since: number }>();

  const prune = () => {
    for (const [id, r] of requests) if (now() - r.at >= REQUEST_MS) requests.delete(id);
    for (const [ip, a] of asks) if (now() - a.since >= WINDOW_MS) asks.delete(ip);
  };

  function routes(router: Router, sessions: Sessions): void {
    router.post("/api/join", (req: Request, res) => {
      prune();
      const b = joinBody.parse(req.body);
      // Behind cloudflared every socket is localhost, so use Cloudflare's client IP header.
      const ip = String(req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress);
      const a = asks.get(ip);
      if (a && a.count >= MAX_ASKS) throw new HubError(429, "Too many requests; try again later");
      asks.set(ip, { count: (a?.count ?? 0) + 1, since: a?.since ?? now() });
      if (b.username.toLowerCase() === "all") throw new HubError(400, '"all" is reserved');
      const waiting = [...requests.values()].filter((r) => r.status === "pending");
      if (waiting.some((r) => r.kind === b.kind && r.username.toLowerCase() === b.username.toLowerCase())) {
        throw new HubError(409, "Someone with that name is already waiting");
      }
      if (waiting.length >= MAX_PENDING) throw new HubError(429, "The host has too many requests waiting");
      const id = randomBytes(12).toString("base64url");
      const secret = randomBytes(32).toString("base64url");
      // Someone the host approved before comes back without asking again, if their app holds the key it was given.
      const known = b.kind === "claude" && !!b.member_key && !!opts.isMember?.(b.username, b.member_key);
      requests.set(id, { username: b.username, kind: b.kind, secret: sha256(secret), at: now(),
        status: known ? "approved" : "pending", token: known ? opts.issueToken(b.username) : undefined });
      opts.onChange?.();
      res.json({ id, secret });
    });

    router.get("/api/join/:id", (req, res) => {
      prune();
      const r = requests.get(req.params.id);
      if (!r || r.secret !== sha256(String(req.headers["x-join-secret"] ?? ""))) {
        throw new HubError(404, "That request expired; ask again");
      }
      if (r.status !== "pending") requests.delete(req.params.id); // access is handed out once
      if (r.status !== "approved") return void res.json({ status: r.status });
      if (r.kind === "dashboard") {
        sessions.start(req, res, r.username);
        return void res.json({ status: r.status });
      }
      res.json({ status: r.status, token: r.token, project: opts.project, member_key: r.memberKey });
    });
  }

  function pending() {
    prune();
    return [...requests].filter(([, r]) => r.status === "pending").map(([id, r]) => ({
      id, username: r.username, kind: r.kind, replaces: r.kind === "claude" && opts.exists(r.username),
    }));
  }

  function decide(id: string, approve: boolean): void {
    prune();
    const r = requests.get(id);
    if (!r || r.status !== "pending") throw new HubError(404, "That request expired");
    if (approve && r.kind === "claude") {
      r.token = opts.issueToken(r.username);
      r.memberKey = randomBytes(32).toString("base64url");
      opts.remember?.(r.username, r.memberKey);
    }
    r.status = approve ? "approved" : "denied";
    r.at = now();
    opts.onChange?.();
  }

  return { routes, pending, decide };
}
