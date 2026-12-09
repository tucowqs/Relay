import express, { type ErrorRequestHandler } from "express";
import { ZodError } from "zod";
import { apiRoutes, type Ctx } from "./api.js";
import { createCalls } from "./call.js";
import { callRoutes } from "./callRoutes.js";
import { dashboardRoutes } from "./dashboard.js";
import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import { createSessions, type Sessions } from "./session.js";
import { createStandby, type Standby } from "./standby.js";

export function createApp(opts: { db: DB; ownerKey?: string; now?: () => number; join?: { routes: (r: express.Router, s: Sessions) => void };
  sessions?: Sessions; ownerName?: string; activeProject?: string; joinCode?: () => string | null;
  standby?: Standby; isPublic?: () => boolean }) {
  const now = opts.now ?? Date.now;
  const sessions = opts.sessions ?? createSessions(opts.ownerKey, now, opts.ownerName);
  const ctx: Ctx = { db: opts.db, now, hasSession: sessions.isValid, viewer: sessions.who, lastSeen: new Map(), activeProject: opts.activeProject, joinCode: opts.joinCode,
    startSession: sessions.start, signOut: sessions.drop, ownerName: opts.ownerName, standby: opts.standby ?? createStandby(), isPublic: opts.isPublic, calls: createCalls(now) };

  const app = express();
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  // A handoff may carry the source of the scripts it changed, for the hub's backup.
  app.use("/api/handoff", express.json({ limit: "8mb" }));
  app.use(express.json({ limit: "512kb" }));

  sessions.routes(app);
  opts.join?.routes(app, sessions);
  apiRoutes(app, ctx);
  dashboardRoutes(app, ctx);
  callRoutes(app, ctx);

  app.use((_req, res) => void res.status(404).json({ error: "Not found" }));

  // Never log request headers or bodies: they carry tokens and keys.
  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (res.headersSent) return void res.end();
    if (err instanceof ZodError) {
      const error = err.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; ");
      return void res.status(400).json({ error });
    }
    if (err instanceof HubError) return void res.status(err.status).json({ error: err.message, details: err.details });
    const status = (err as { status?: number }).status;
    if (status && status < 500) return void res.status(status).json({ error: status === 413 ? "Too large (files can be up to 50 MB)" : "Bad request" });
    console.error("Internal error:", err instanceof Error ? err.name : typeof err);
    res.status(500).json({ error: "Internal error" });
  };
  app.use(onError);
  return app;
}
