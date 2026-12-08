import type { DB } from "./db.js";

export function logEvent(db: DB, projectId: number, type: string, payload: object, now: number): void {
  db.prepare("INSERT INTO events (project_id, type, payload, created_at) VALUES (?, ?, ?, ?)").run(
    projectId, type, JSON.stringify(payload), now,
  );
}

/** viewer = participant name; direct messages between other people are hidden from them. null = dashboard. */
export function eventsSince(db: DB, projectId: number, since: number, viewer: string | null) {
  const rows = db
    .prepare("SELECT id, type, payload, created_at FROM events WHERE project_id = ? AND id > ? ORDER BY id LIMIT 500")
    .all(projectId, since) as { id: number; type: string; payload: string; created_at: number }[];
  const last_id = rows.at(-1)?.id ?? since;
  const events = rows
    .map((r) => ({ ...r, payload: JSON.parse(r.payload) as Record<string, unknown> }))
    .filter((e) => viewer === null || e.type !== "message" || !e.payload.to || e.payload.to === viewer || e.payload.from === viewer ||
      (Array.isArray(e.payload.also) && e.payload.also.includes(viewer)));
  return { events, last_id };
}
