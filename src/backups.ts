import type { DB } from "./db.js";
import { HubError } from "./errors.js";
import type { Participant } from "./participants.js";

/**
 * Scripts pushed with a handoff, so the repo backup does not depend on Studio's HTTP setting (which Claudes cannot
 * switch on). The hub keeps the last few versions of each script, within a size limit per project.
 */
export const MAX_SCRIPT_BYTES = 1_000_000;
export const KEEP_VERSIONS = 5;
export const MAX_PROJECT_BYTES = 30_000_000;

export interface ScriptInput { path: string; source: string }
export interface BackupInfo { path: string; by: string; bytes: number; created_at: number; versions: number }

export function saveBackups(db: DB, me: Participant, projectId: number, handoffId: number, scripts: ScriptInput[], now: number): string[] {
  const kept: string[] = [];
  db.transaction(() => {
    for (const { path, source } of scripts) {
      if (Buffer.byteLength(source) > MAX_SCRIPT_BYTES) throw new HubError(413, `${path} is over 1 MB, too large to back up here`);
      const latest = db.prepare("SELECT source FROM script_backups WHERE project_id = ? AND path = ? ORDER BY id DESC LIMIT 1").get(projectId, path) as
        { source: string } | undefined;
      if (latest?.source === source) continue; // nothing changed since the last copy
      db.prepare("INSERT INTO script_backups (project_id, path, source, by_name, handoff_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(projectId, path, source, me.name, handoffId, now);
      db.prepare(
        "DELETE FROM script_backups WHERE project_id = ? AND path = ? AND id NOT IN (SELECT id FROM script_backups WHERE project_id = ? AND path = ? ORDER BY id DESC LIMIT ?)",
      ).run(projectId, path, projectId, path, KEEP_VERSIONS);
      kept.push(path);
    }
    // Over the limit: the oldest copies go first, but a script's newest copy always stays.
    for (;;) {
      const { total } = db.prepare("SELECT COALESCE(SUM(LENGTH(CAST(source AS BLOB))), 0) total FROM script_backups WHERE project_id = ?").get(projectId) as { total: number };
      if (total <= MAX_PROJECT_BYTES) break;
      const { changes } = db.prepare(
        `DELETE FROM script_backups WHERE id = (SELECT id FROM script_backups b WHERE project_id = ?
           AND EXISTS (SELECT 1 FROM script_backups n WHERE n.project_id = b.project_id AND n.path = b.path AND n.id > b.id) ORDER BY id LIMIT 1)`,
      ).run(projectId);
      if (!changes) break;
    }
  })();
  return kept;
}

export function listBackups(db: DB, projectId: number): BackupInfo[] {
  return db.prepare(
    `SELECT path, by_name AS by, LENGTH(CAST(source AS BLOB)) AS bytes, created_at, (SELECT COUNT(*) FROM script_backups x WHERE x.project_id = b.project_id AND x.path = b.path) AS versions
     FROM script_backups b WHERE project_id = ? AND id = (SELECT MAX(id) FROM script_backups y WHERE y.project_id = b.project_id AND y.path = b.path) ORDER BY path`,
  ).all(projectId) as unknown as BackupInfo[];
}

/** The newest copy of a script, or an older one: `back` = 1 is the one before. */
export function readBackup(db: DB, projectId: number, path: string, back = 0) {
  const row = db.prepare("SELECT source, by_name AS by, created_at FROM script_backups WHERE project_id = ? AND path = ? ORDER BY id DESC LIMIT 1 OFFSET ?")
    .get(projectId, path, back) as { source: string; by: string; created_at: number } | undefined;
  if (!row) throw new HubError(404, `No backup of ${path}${back ? ` that far back` : ""}`);
  return { path, ...row };
}
