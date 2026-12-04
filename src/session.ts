import { randomBytes } from "node:crypto";
import type { Request, Response, Router } from "express";
import { sha256 } from "./participants.js";

const COOKIE = "relay_session";
const SESSION_MS = 12 * 60 * 60 * 1000;

/**
 * Dashboard sessions, with no passwords: the host approves each viewer (join.ts), and the host's own computer signs in
 * with a random key that only exists while the hub runs. Sessions live in memory, so a restart logs everyone out.
 * A session ends 12 hours after it was last used.
 */
export function createSessions(ownerKey: string | undefined, now: () => number, ownerName = "host") {
  const sessions = new Map<string, { until: number; who: string }>(); // keyed by sha256(id)

  const sessionId = (req: Request) => new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? "")?.[1];

  /** The name this viewer was let in under; it is the only name they can send messages as. */
  function who(req: Request): string | undefined {
    const id = sessionId(req);
    const s = id ? sessions.get(sha256(id)) : undefined;
    if (!s || s.until <= now()) return undefined;
    s.until = now() + SESSION_MS; // an open dashboard keeps its session
    return s.who;
  }

  const isValid = (req: Request) => who(req) !== undefined;

  const cookie = (req: Request, value: string, maxAge: number) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` +
    (req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "");

  function start(req: Request, res: Response, who: string): void {
    const id = randomBytes(32).toString("base64url");
    sessions.set(sha256(id), { until: now() + SESSION_MS, who });
    res.setHeader("Set-Cookie", cookie(req, id, SESSION_MS / 1000));
  }

  /** Signs out everyone approved under this name. */
  function drop(who: string): void {
    for (const [id, s] of sessions) if (s.who.toLowerCase() === who.toLowerCase()) sessions.delete(id);
  }

  function routes(router: Router): void {
    router.get("/api/owner", (req, res) => {
      // Tunnel visitors carry Cloudflare's header, so the owner link only works on the host's computer.
      if (!ownerKey || req.headers["cf-connecting-ip"] || req.query.key !== ownerKey) {
        return void res.status(403).json({ error: "Forbidden" });
      }
      start(req, res, ownerName);
      res.redirect("/");
    });

    router.post("/api/logout", (req, res) => {
      const id = sessionId(req);
      if (id) sessions.delete(sha256(id));
      res.setHeader("Set-Cookie", cookie(req, "", 0));
      res.json({ ok: true });
    });
  }

  return { isValid, who, start, drop, routes };
}
export type Sessions = ReturnType<typeof createSessions>;
