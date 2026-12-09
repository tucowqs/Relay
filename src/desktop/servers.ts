import Database from "better-sqlite3";
import { existsSync } from "node:fs";

/**
 * The servers this person has hosted, so one can be hosted again with a button instead of retyping its name. Each has
 * its own database file, so its people, messages and files stay with it. One is listed only if something happened in
 * it (a chat, a claim, a handoff, a card, an approval, a backup or a member who joined); an empty one is forgotten.
 */
export interface SavedServer {
  id: string; project: string; db: string; code?: string; public: boolean; myName?: string; lastHosted: number;
}

export interface Stats { messages: number; claims: number; handoffs: number; jobs: number; approvals: number; backups: number; members: number }

export const hasContent = (s: Stats): boolean => Object.values(s).some((n) => n > 0);

const COUNTS: [keyof Stats, string][] = [
  ["messages", "SELECT COUNT(*) n FROM messages WHERE project_id = @p"],
  ["claims", "SELECT COUNT(*) n FROM claims WHERE project_id = @p"],
  ["handoffs", "SELECT COUNT(*) n FROM handoffs WHERE project_id = @p"],
  ["jobs", "SELECT COUNT(*) n FROM jobs WHERE project_id = @p"],
  ["approvals", "SELECT COUNT(*) n FROM approvals WHERE project_id = @p"],
  ["backups", "SELECT COUNT(*) n FROM script_backups WHERE project_id = @p"],
  ["members", "SELECT COUNT(*) n FROM members"],
];

/** What a server's database holds for a project, read without changing it. Undefined if there is no such database. */
export function statsOf(file: string, project: string): Stats | undefined {
  if (!existsSync(file)) return undefined;
  let db: Database.Database | undefined;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const row = db.prepare("SELECT id FROM projects WHERE name = ?").get(project) as { id: number } | undefined;
    if (!row) return undefined;
    const stats = {} as Stats;
    for (const [key, sql] of COUNTS) {
      try {
        stats[key] = (db.prepare(sql).get({ p: row.id }) as { n: number }).n;
      } catch {
        stats[key] = 0; // a database from an older version lacks the newer tables
      }
    }
    return stats;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

/** The project names a database holds, for servers hosted before this list existed. */
export function projectsIn(file: string): string[] {
  if (!existsSync(file)) return [];
  let db: Database.Database | undefined;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    return (db.prepare("SELECT name FROM projects ORDER BY id").all() as { name: string }[]).map((p) => p.name);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}
