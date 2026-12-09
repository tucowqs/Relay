import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createApp } from "../app.js";
import { createSessions, type Sessions } from "../session.js";
import { openDb, type DB } from "../db.js";
import { createJoin } from "../join.js";
import { announce, directoryUrl, NO_DIRECTORY, unannounce } from "./directory.js";
import { addParticipant, addProject, isMember, memberNames, rememberMember } from "../participants.js";
import { createStandby } from "../standby.js";

export const PORT = Number(process.env.PORT || 8787);
export const LOCAL_URL = `http://127.0.0.1:${PORT}`;

function findCloudflared(): string {
  const dirs = [
    ...["ProgramFiles(x86)", "ProgramFiles"].map((v) => path.join(process.env[v] ?? "", "cloudflared")),
    ...(process.env.PATH ?? "").split(path.delimiter),
  ];
  const found = dirs.map((d) => path.join(d, "cloudflared.exe")).find(existsSync);
  if (!found) throw new Error("cloudflared is not installed. Get it from Cloudflare, then press Start again.");
  return found;
}

/**
 * `onDisplaced` is called when the directory gives this hub a different code than the one it had or asked for:
 * someone else is using that code, which may be this same server carried on by a friend.
 */
/** Hosting needs cloudflared, which friends only have if they installed it. */
export const canHost = (): boolean => {
  try {
    findCloudflared();
    return true;
  } catch {
    return false;
  }
};

export function createHost(dbFile: string, onChange: () => void, onDisplaced: (wanted: string) => void) {
  let db: DB | undefined;
  let standby = createStandby();
  let isPublic = false;
  let server: Server | undefined;
  let tunnel: ChildProcess | undefined;
  let url: string | null = null;
  let connected = false; // the address exists before the tunnel can carry anything
  let problem: string | null = null;

  let sessions: Sessions | undefined;
  let ownerKey = "";
  let join: ReturnType<typeof createJoin> | undefined;
  let listing: { id: string; secret: string; name: string; public: boolean; code?: string; timer: NodeJS.Timeout } | undefined;
  let code: string | null = null; // set once the directory has confirmed it
  let codeProblem: string | null = null;

  async function publish(): Promise<void> {
    const mine = listing;
    if (!mine || !url || !connected) return;
    const before = `${code} ${codeProblem}`;
    const wanted = mine.code;
    try {
      const confirmed = await announce({ id: mine.id, secret: mine.secret, name: mine.name, url, public: mine.public, code: mine.code });
      if (listing !== mine) return;
      mine.code = code = confirmed;
      codeProblem = null;
      if (wanted && wanted !== confirmed) onDisplaced(wanted);
    } catch (e) {
      if (listing !== mine) return;
      codeProblem = `No join code yet: ${e instanceof Error ? e.message : "failed"}`;
    }
    if (before !== `${code} ${codeProblem}`) onChange();
  }

  const database = () => (db ??= openDb(dbFile));

  /** Hosts from another database file from now on: the copy of a server this app is taking over. */
  function use(file: string): void {
    if (server) throw new Error("Stop hosting first.");
    if (file === dbFile) return;
    db?.close();
    db = undefined;
    dbFile = file;
  }

  function startTunnel(): void {
    const child = spawn(findCloudflared(), ["tunnel", "--url", LOCAL_URL], { windowsHide: true });
    tunnel = child;
    let tail = "";
    const read = (chunk: Buffer) => {
      tail = (tail + chunk.toString()).slice(-4000);
      const found = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(tail)?.[0];
      if (found && found !== url) {
        url = found;
        onChange();
      }
      if (!connected && url && tail.includes("Registered tunnel connection")) {
        connected = true;
        void publish();
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    const ended = () => {
      if (tunnel !== child) return; // stopped on purpose
      tunnel = undefined;
      url = null;
      connected = false;
      const reason = tail.split("\n").filter((l) => / ERR |error/i.test(l)).at(-1)?.slice(0, 300);
      problem = `The tunnel stopped. Press Stop, then Start. ${reason ?? ""}`;
      onChange();
    };
    child.on("error", ended);
    child.on("exit", ended);
  }

  async function stop(): Promise<void> {
    const child = tunnel;
    tunnel = undefined;
    child?.kill();
    let removed: Promise<unknown> | undefined;
    if (listing) {
      clearInterval(listing.timer);
      removed = unannounce(listing.id, listing.secret).catch(() => {});
    }
    listing = undefined;
    code = codeProblem = null;
    join = undefined;
    sessions = undefined;
    ownerKey = "";
    url = null;
    connected = false;
    problem = null;
    server?.closeAllConnections();
    server?.close();
    server = undefined;
    onChange();
    await removed; // quitting waits for this, or the dead server stays listed and keeps its code
  }

  async function start(project: string, myName: string, listPublicly = false, preferredCode?: string): Promise<void> {
    if (server) return;
    if (!directoryUrl()) throw new Error(NO_DIRECTORY);
    findCloudflared(); // fail before opening anything
    const d = database();
    if (!d.prepare("SELECT 1 FROM projects WHERE name = ?").get(project)) addProject(d, project);
    const nextJoin = createJoin({
      project,
      exists: (person) => !!d.prepare("SELECT 1 FROM participants WHERE name = ? AND revoked_at IS NULL").get(person),
      issueToken,
      isMember: (person, key) => isMember(d, person, key),
      remember: (person, key) => rememberMember(d, person, key, Date.now()),
      onChange,
    });
    const nextKey = randomBytes(32).toString("base64url");
    const nextSessions = createSessions(nextKey, Date.now, myName);
    standby = createStandby();
    isPublic = listPublicly;
    const next = createApp({ db: d, join: nextJoin, sessions: nextSessions, ownerName: myName, activeProject: project, joinCode: () => code,
      standby, isPublic: () => isPublic }).listen(PORT, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      next.once("listening", resolve);
      next.once("error", () => reject(new Error(`Port ${PORT} is in use. Close the other hub first.`)));
    });
    server = next;
    join = nextJoin;
    sessions = nextSessions;
    ownerKey = nextKey;
    listing = { id: randomBytes(12).toString("base64url"), secret: randomBytes(32).toString("base64url"), name: project,
      public: listPublicly, code: preferredCode, timer: setInterval(() => void publish(), 30_000) };
    problem = null;
    startTunnel();
    onChange();
  }

  /** New token for a name; an existing person gets a replacement and the old one stops working. */
  function issueToken(person: string): string {
    const d = database();
    d.prepare("UPDATE participants SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL").run(Date.now(), person);
    return addParticipant(d, person);
  }

  const status = () => {
    const d = database();
    return {
      running: !!server,
      url,
      problem,
      code,
      codeProblem,
      requests: join?.pending() ?? [],
      /** Friends whose apps can take over if this host leaves, first in line first. */
      successors: server ? standby.successors(Date.now()) : [],
      people: (d.prepare("SELECT name FROM participants WHERE revoked_at IS NULL ORDER BY name").all() as { name: string }[])
        .map((p) => p.name),
      /** People the host approved: they come back without asking again until the host removes them. */
      members: memberNames(d),
      projects: (d.prepare("SELECT name FROM projects ORDER BY id").all() as { name: string }[]).map((p) => p.name),
    };
  };

  const decide = (id: string, approve: boolean) => join?.decide(id, approve);

  const signOut = (person: string) => sessions?.drop(person);

  return { start, stop, status, decide, signOut, issueToken, database, use, isRunning: () => !!server };
}
