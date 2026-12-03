export function logEvent(db, projectId, type, payload, now) {
    db.prepare("INSERT INTO events (project_id, type, payload, created_at) VALUES (?, ?, ?, ?)").run(projectId, type, JSON.stringify(payload), now);
}
/** viewer = participant name; direct messages between other people are hidden from them. null = dashboard. */
export function eventsSince(db, projectId, since, viewer) {
    const rows = db
        .prepare("SELECT id, type, payload, created_at FROM events WHERE project_id = ? AND id > ? ORDER BY id LIMIT 500")
        .all(projectId, since);
    const last_id = rows.at(-1)?.id ?? since;
    const events = rows
        .map((r) => ({ ...r, payload: JSON.parse(r.payload) }))
        .filter((e) => viewer === null || e.type !== "message" || !e.payload.to || e.payload.to === viewer || e.payload.from === viewer);
    return { events, last_id };
}
