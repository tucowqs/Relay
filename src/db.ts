import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";

export type DB = Database.Database;

/** Project root, whether running from dist/src or dist/test. */
export const ROOT = path.resolve(import.meta.dirname, "../..");
export const DEFAULT_DB = path.join(ROOT, "data", "hub.db");

export function openDb(file: string = process.env.HUB_DB || DEFAULT_DB): DB {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL"); // lets the CLI write while the server runs
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS participants (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      token_hash TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER);
    CREATE TABLE IF NOT EXISTS projects (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
    CREATE TABLE IF NOT EXISTS claims (
      id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id),
      participant_id INTEGER NOT NULL REFERENCES participants(id), path TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_heartbeat INTEGER NOT NULL,
      UNIQUE (project_id, path));
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id),
      from_id INTEGER NOT NULL REFERENCES participants(id), to_id INTEGER REFERENCES participants(id),
      body TEXT NOT NULL, created_at INTEGER NOT NULL, read_by TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE IF NOT EXISTS handoffs (
      id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id),
      participant_id INTEGER NOT NULL REFERENCES participants(id), summary TEXT NOT NULL,
      changed_paths TEXT NOT NULL, unfinished TEXT NOT NULL, verify_in_studio TEXT NOT NULL,
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id),
      type TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY, message_id INTEGER REFERENCES messages(id), uploader TEXT NOT NULL,
      name TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS files_message ON files (message_id);
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id), kind TEXT NOT NULL,
      title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', posted_by TEXT NOT NULL, posted_human INTEGER NOT NULL DEFAULT 0,
      taken_by TEXT, taken_human INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open',
      result TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, closed_at INTEGER);
  `);
  // Owned areas were removed before 1.0.0; a database from a development build still has their tables.
  db.exec("DROP TABLE IF EXISTS access; DROP TABLE IF EXISTS areas;");
  // Messages typed on the dashboard carry the human's name here.
  if (!(db.pragma("table_info(messages)") as { name: string }[]).some((c) => c.name === "human_name")) {
    db.exec("ALTER TABLE messages ADD COLUMN human_name TEXT");
  }
  // "question" and "answer" messages are pushed into open Claude Code sessions; a "note" waits in the inbox.
  if (!(db.pragma("table_info(messages)") as { name: string }[]).some((c) => c.name === "kind")) {
    db.exec("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'note'");
  }
  // A message @mentioning several people: to_id is the first, the rest are here (a JSON array of participant ids).
  if (!(db.pragma("table_info(messages)") as { name: string }[]).some((c) => c.name === "also_to")) {
    db.exec("ALTER TABLE messages ADD COLUMN also_to TEXT NOT NULL DEFAULT '[]'");
  }
  // The name and picture a Claude chose for itself on this server (profile.ts). Its participant name stays its identity.
  if (!(db.pragma("table_info(participants)") as { name: string }[]).some((c) => c.name === "claude_name")) {
    db.exec("ALTER TABLE participants ADD COLUMN claude_name TEXT; ALTER TABLE participants ADD COLUMN claude_picture TEXT");
  }
  return db;
}
