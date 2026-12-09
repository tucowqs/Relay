import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from "electron";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z, ZodError } from "zod";
import { ROOT } from "../db.js";
import { FILE_ID, MAX_FILE_BYTES, safeName } from "../fileNames.js";
import { filesDir } from "../files.js";
import { randomBytes } from "node:crypto";
import { findByToken, removeMember, revokeParticipant } from "../participants.js";
import type { WatchMode } from "../mcpServer.js";
import { humanMessageBody, name } from "../schemas.js";
import { createCallAgent } from "./callAgent.js";
import { connectClaude, connection, type Connection } from "./claude.js";
import { directoryUrl, findServer, joinCode, joinStatus, listServers, requestJoin } from "./directory.js";
import { installHooks, removeHooks } from "./hooks.js";
import { canHost, createHost, LOCAL_URL } from "./host.js";
import { hasContent, projectsIn, statsOf, type SavedServer } from "./servers.js";
import { createSpeechService } from "./speech.js";
import { SAMPLE_RATE, VOICES } from "./speechModels.js";
import { createStandIn } from "./standIn.js";
import { createTakeover } from "./takeover.js";
import { createUpdates } from "./update.js";
import { BOARD_ACTS, boardAct, CALL_ACTS, callAct, fetchFile, HubAway, leaveServer, OldHub, openSession, readDashboard, sendMessage, uploadFile, SessionEnded, type Hub } from "./viewer.js";

if (process.env.HUB_APPDATA) app.setPath("userData", process.env.HUB_APPDATA); // used for testing
else migrateOldData();
if (!app.requestSingleInstanceLock()) app.exit(0);

/** Brings settings and the database over from before the rename. "Local State" holds the decryption key. */
function migrateOldData(): void {
  const from = path.join(app.getPath("appData"), "roblox-hub");
  const to = app.getPath("userData");
  if (existsSync(path.join(to, "settings.bin")) || !existsSync(path.join(from, "settings.bin"))) return;
  mkdirSync(to, { recursive: true });
  for (const file of ["Local State", "settings.bin", "hub.db", "hub.db-wal", "hub.db-shm"]) {
    if (existsSync(path.join(from, file))) copyFileSync(path.join(from, file), path.join(to, file));
  }
}

let window: BrowserWindow | undefined;
const page = path.join(ROOT, "desktop-ui", "index.html");
const data = (file: string) => path.join(app.getPath("userData"), file);

// Settings hold the hub tokens, so they are encrypted with Windows DPAPI.
interface Settings {
  project?: string; listPublicly?: boolean; myName?: string; myToken?: string; hostCode?: string;
  joined?: Connection; joinedCode?: string;
  /** The database hosted from: "hub.db", or the copy of a friend's server this app took over. */
  hostDb?: string;
  /** Off only if the person turned off answering while their Claude Code is closed. */
  standIn?: boolean;
  /** Off only if the person does not want their Claude on calls. */
  claudeCalls?: boolean;
  /** Servers hosted before, to host again with a button (servers.ts). */
  servers?: SavedServer[];
  /** The saved server being hosted now. */
  hostingId?: string;
  /** Per join code: the key the host gave this app, to come back without asking again (join.ts). */
  memberKeys?: Record<string, string>;
  /** The code of the server last joined, filled in again next time. */
  lastJoinedCode?: string;
}
function load(): Settings {
  try {
    return JSON.parse(safeStorage.decryptString(readFileSync(data("settings.bin"))));
  } catch {
    return {};
  }
}
const save = (change: Settings) =>
  writeFileSync(data("settings.bin"), safeStorage.encryptString(JSON.stringify({ ...load(), ...change })));

/** What the watchdog may push into this user's Claude Code: questions, and unfinished work others hand off. */
const WATCH: WatchMode = "handoffs";
/** Points Claude Code at a hub. With the server's code, Claude Code follows the server if its host changes. */
const connect = (to: Connection, code?: string) =>
  connectClaude(to, process.execPath, WATCH, code ? { code, directory: directoryUrl() } : undefined);

const changed = () => {
  if (window && !window.isDestroyed()) window.webContents.send("changed");
};
/** A line the person should see, whatever screen they are on. */
const notice = (text: string) => {
  if (window && !window.isDestroyed()) window.webContents.send("notice", text);
};

/**
 * While in a server, Claude Code is stopped from editing scripts others hold, and is handed new messages at each
 * prompt (editGuard.ts). The hooks are taken out again on leaving, so they never run against a server that is gone.
 */
function guard(inServer: boolean): void {
  try {
    if (inServer) installHooks(process.execPath);
    else removeHooks();
  } catch {
    if (inServer) notice("Relay could not add its hooks to Claude Code's settings file, so your Claude is not stopped from editing what others hold. Everything else works.");
  }
}

let waiting = 0;
const host = createHost(data(load().hostDb ?? "hub.db"), () => {
  const { code, requests } = host.status();
  // Remembered, with the server it belongs to, so the same code is asked for next time.
  const now = load();
  if (code && code !== now.hostCode) {
    save({ hostCode: code, servers: now.servers?.map((e) => (e.id === now.hostingId ? { ...e, code } : e)) });
  }
  // Someone new is asking to join: get the host's attention if they are in another window.
  if (window && !window.isDestroyed() && requests.length > waiting && !window.isFocused()) window.flashFrame(true);
  waiting = requests.length;
  changed();
}, () => notice("Your join code changed: someone else is using the old one. If a friend's Relay took over your server, " +
  "press Stop hosting, then ask to join them."));

/**
 * The saved servers. The first time, servers hosted before the list existed are added: they all lived in one database,
 * one project each. Nothing is listed unless something happened in it, so an empty one is dropped here.
 */
function savedServers(): SavedServer[] {
  const s = load();
  const kept = (s.servers ?? (() => {
    const db = s.hostDb ?? "hub.db";
    return projectsIn(data(db)).map((project): SavedServer => {
      const current = project.toLowerCase() === s.project?.toLowerCase();
      return { id: randomBytes(6).toString("hex"), project, db, code: current ? s.hostCode : undefined, public: current && !!s.listPublicly,
        myName: s.myName, lastHosted: 0 };
    });
  })()).filter((e) => (host.isRunning() && e.id === s.hostingId) || (() => {
    const stats = statsOf(data(e.db), e.project);
    return !!stats && hasContent(stats);
  })());
  if (JSON.stringify(kept) !== JSON.stringify(s.servers)) save({ servers: kept });
  return kept;
}

/** Hosts a server: an existing saved one, or a new one with its own database. */
async function hostServer(project: string, myName: string, listPublicly: boolean): Promise<string> {
  if (myName.toLowerCase() === "all") throw new Error('"all" is reserved; use another name');
  const list = host.isRunning() ? load().servers ?? [] : savedServers();
  const known = list.find((e) => e.project.toLowerCase() === project.toLowerCase());
  const entry: SavedServer = { ...(known ?? { id: randomBytes(6).toString("hex"), db: "", public: listPublicly, lastHosted: 0 }),
    project: known?.project ?? project };
  if (!known) entry.db = `server-${entry.id}.db`;
  if (!host.isRunning()) host.use(data(entry.db)); // its own people, messages and files come with it
  await host.start(entry.project, myName, listPublicly, entry.code);
  const saved: SavedServer = { ...entry, public: listPublicly, myName, lastHosted: Date.now() };
  // Drop any passwords an older version saved.
  save({ servers: [saved, ...list.filter((e) => e.id !== saved.id)], hostingId: saved.id, hostDb: saved.db, hostCode: saved.code,
    project: saved.project, listPublicly, password: undefined, joinPassword: undefined } as Settings);
  try {
    await connectHost(myName);
  } catch (e) {
    throw new Error(`Hosting, but your Claude Code was not connected. ${e instanceof Error ? e.message : ""}`);
  }
  return "Hosting. Restart Claude Code if this is your first time hosting or you changed your name or project.";
}

/** The hub hosted here, or the one joined. */
function hub(): Hub | undefined {
  const s = load();
  if (host.isRunning()) return s.myToken ? { url: LOCAL_URL, token: s.myToken } : undefined;
  return s.joined ? { url: s.joined.u, token: s.joined.t } : undefined;
}

let session: (Hub & { cookie: string }) | undefined; // this app's dashboard session on that hub

/** Runs work on the dashboard, signing in first, and once more if the hub has forgotten the session. */
async function onDashboard<T>(work: (url: string, cookie: string) => Promise<T>): Promise<T> {
  const at = hub();
  if (!at) throw new SessionEnded();
  if (session?.url !== at.url || session.token !== at.token) session = { ...at, cookie: await openSession(at) };
  try {
    return await work(at.url, session.cookie);
  } catch (e) {
    if (!(e instanceof SessionEnded)) throw e;
    session = { ...at, cookie: await openSession(at) };
    return work(at.url, session.cookie);
  }
}

const AWAY = "The host can't be reached. This comes back by itself: after a hiccup, or when another person's Relay " +
  "takes over hosting, which can take a couple of minutes. If nobody can take over, wait for the host to start again.";
const ENDED = "Your access to this server ended. Press Leave, then ask to join again.";
const OLD_HOST = "You are joined, but the host's Relay is an older version that cannot show the dashboard here. Ask them to update.";

/** Points the host's own Claude Code at the hub. The token is reused so a running Claude Code keeps working. */
async function connectHost(myName: string): Promise<void> {
  const s = load();
  const old = s.myToken ? findByToken(host.database(), s.myToken) : undefined;
  const same = old?.name.toLowerCase() === myName.toLowerCase();
  const myToken = same ? s.myToken! : host.issueToken(myName);
  if (old && !same) revokeParticipant(host.database(), old.name); // the host renamed themselves
  save({ myName, myToken });
  await connect({ u: LOCAL_URL, t: myToken, p: s.project }, s.hostCode);
  guard(true);
  save({ joined: undefined, joinedCode: undefined });
}

/** Carries on with a joined server that moved to another host. */
async function follow(url: string, code: string, token: string, project?: string): Promise<void> {
  const joined = connection.parse({ u: url, t: token, p: project });
  save({ joined, joinedCode: code });
  changed();
  await connect(joined, code).catch(() => {}); // an open Claude Code finds the new address by itself
  guard(true);
}

/** Access lasts only while someone is in the server: leaving or quitting gives it up. */
async function leaveJoined(): Promise<void> {
  const { joined } = load();
  if (!joined) return;
  save({ joined: undefined, joinedCode: undefined });
  session = undefined;
  guard(false);
  // An unreachable host cannot be told. The token is forgotten here either way.
  await leaveServer({ url: joined.u, token: joined.t }).catch(() => {});
}

const takeover = createTakeover({
  directory: directoryUrl,
  replicaFile: data("replica.db"),
  joined: () => {
    const s = load();
    return !host.isRunning() && s.joined && s.joinedCode ? { url: s.joined.u, token: s.joined.t, code: s.joinedCode } : undefined;
  },
  canHost,
  async moved(url) {
    const s = load();
    await follow(url, s.joinedCode!, s.joined!.t, s.joined!.p);
    notice("The host left and someone else took over. You are still connected.");
  },
  /** The host is gone and this app is next in line: host the same server, under the same code, from the copy. */
  async takeOver(server) {
    const s = load();
    const hostDb = `server-${server.code}.db`;
    host.use(data(hostDb)); // closes it if it was open, so it can be replaced
    copyFileSync(data("replica.db"), data(hostDb));
    for (const leftover of ["-wal", "-shm"]) rmSync(data(hostDb + leftover), { force: true });
    rmSync(filesDir(data(hostDb)), { recursive: true, force: true });
    if (existsSync(filesDir(data("replica.db")))) cpSync(filesDir(data("replica.db")), filesDir(data(hostDb)), { recursive: true });
    // The old host left, so their access ends with it.
    if (server.host && server.host.toLowerCase() !== s.myName?.toLowerCase()) {
      try {
        revokeParticipant(host.database(), server.host);
      } catch { /* already gone */ }
    }
    try {
      await host.start(server.project, s.myName ?? "host", server.public, server.code);
    } catch (e) {
      host.use(data(s.hostDb ?? "hub.db"));
      throw e;
    }
    // The token this person joined with is in the copy, so their Claude carries on as the same participant.
    const taken: SavedServer = { id: randomBytes(6).toString("hex"), project: server.project, db: hostDb, code: server.code,
      public: server.public, myName: s.myName, lastHosted: Date.now() };
    const others = (load().servers ?? []).filter((e) => e.db !== hostDb);
    save({ hostDb, hostCode: server.code, project: server.project, listPublicly: server.public, myToken: s.joined!.t,
      servers: [taken, ...others], hostingId: taken.id });
    notice("The host left, so your computer is hosting now. Keep Relay open; everyone else reconnects by themselves.");
    await connectHost(s.myName ?? "host").catch(() => {});
    save({ joined: undefined, joinedCode: undefined }); // hosting now, even if Claude Code could not be connected
    changed();
  },
  onChange: changed,
});

const updates = createUpdates(changed);

createStandIn({
  server() {
    const at = hub();
    const s = load();
    return at && s.myName ? { ...at, project: host.isRunning() ? s.project : s.joined?.p, me: s.myName } : undefined;
  },
  messages: async () => (await onDashboard(readDashboard)).messages ?? [],
  on: () => load().standIn !== false,
  execPath: process.execPath,
  dir: data("stand-in"),
});

const speech = createSpeechService(data("models"));

/** The server this app is in, for this person's Claude. */
function claudeServer() {
  const at = hub();
  const s = load();
  return at && s.myName ? { ...at, project: host.isRunning() ? s.project : s.joined?.p, me: s.myName } : undefined;
}

createCallAgent({
  server: claudeServer,
  async look() {
    const state = await onDashboard(readDashboard);
    const me = load().myName ?? "";
    const label = state.participants?.find((p: { name: string }) => p.name.toLowerCase() === me.toLowerCase())?.claude_name ?? me;
    return { call: state.call?.id ?? null, briefing: { me, label, project: state.project ?? "",
      board: { statuses: state.statuses, claims: state.claims, jobs: state.jobs?.filter((j: { status: string }) => j.status !== "done"),
        recent_handoffs: state.handoffs?.slice(0, 5) } } };
  },
  on: () => load().claudeCalls !== false,
  execPath: process.execPath,
  dir: data("call"),
  problem: notice,
});

/**
 * Asks the host before they stop or quit, and says what it does to the others. This is the one place the host is
 * told that nobody can take over, and how a friend's Relay could.
 */
function mayStop(stop: string): boolean {
  const next = host.status().successors[0];
  const choice = dialog.showMessageBoxSync(window!, {
    type: next ? "question" : "warning", buttons: ["Keep hosting", stop], defaultId: 0, cancelId: 0,
    message: next ? `${next}'s Relay takes over and everyone stays connected.` : "If you leave, everyone is disconnected.",
    detail: next ? "" : "A friend's Relay can take over if they keep it open and install cloudflared " +
      "(in PowerShell: winget install --id Cloudflare.cloudflared).",
  });
  return choice === 1;
}

async function stopHosting(): Promise<void> {
  guard(false);
  await host.stop();
}

const actions: Record<string, (arg: any) => unknown> = {
  state: () => {
    const s = load();
    const status = host.status();
    const myName = s.myName ?? "";
    return { ...status, people: status.people.filter((p) => p.toLowerCase() !== myName.toLowerCase()),
      project: s.project ?? "mygame", listPublicly: s.listPublicly ?? false, myName,
      joinedCode: s.joined ? s.joinedCode ?? "" : null, hostedBefore: !!s.servers?.length || !!s.hostCode, lastJoinedCode: s.lastJoinedCode ?? "",
      line: takeover.line() ?? null, canHost: canHost(), update: updates.ready(), standIn: s.standIn !== false,
      claudeCalls: s.claudeCalls !== false };
  },
  setStandIn: (on) => save({ standIn: z.boolean().parse(on) }),
  setClaudeCalls: (on) => save({ claudeCalls: z.boolean().parse(on) }),
  /** Start, join, leave and so on, plus what is said and the voice setup between apps. The hub checks it all. */
  async call(arg) {
    const { what, body } = z.object({ what: z.enum(CALL_ACTS), body: z.record(z.string(), z.unknown()).default({}) }).parse(arg);
    return onDashboard((url, cookie) => callAct(url, cookie, what, body)).catch((e) => {
      throw e instanceof HubAway || e instanceof SessionEnded ? new Error("The server can't be reached.") : e;
    });
  },
  /** Gets the voice models ready (a download the first time). */
  prepareSpeech: () => speech.ask<void>({ what: "warmUp" }),
  /** This person's microphone, as text. The audio never leaves this computer for it. */
  transcribe(audio) {
    const samples = z.instanceof(Float32Array).parse(audio);
    if (samples.length > SAMPLE_RATE * 40) throw new Error("Too long");
    return speech.ask<string>({ what: "transcribe", audio: samples });
  },
  /** A Claude's reply as sound. */
  synthesize(arg) {
    const { text, voice } = z.object({ text: z.string().min(1).max(600), voice: z.number().int().min(0) }).parse(arg);
    return speech.ask<{ audio: Float32Array; rate: number }>({ what: "synthesize", text, voice: VOICES[voice % VOICES.length]! });
  },
  endSpeech: () => speech.stop(),
  /** Someone is calling: get this person's attention if they are in another window. */
  ring() {
    if (window && !window.isFocused()) window.flashFrame(true);
  },
  async start(arg) {
    const { project, myName, listPublicly } = z.object({ project: name, myName: name, listPublicly: z.boolean() }).parse(arg);
    return hostServer(project, myName, listPublicly);
  },
  /** The servers hosted before that had something in them, newest first. */
  savedServers() {
    return savedServers().map((e) => ({ ...e, stats: statsOf(data(e.db), e.project) ?? null }))
      .sort((a, b) => b.lastHosted - a.lastHosted);
  },
  /** Hosts a saved server again, as it was: same project, name, listing and join code. */
  rehost(id) {
    const entry = savedServers().find((e) => e.id === z.string().max(40).parse(id));
    if (!entry) throw new Error("That server is no longer in the list.");
    return hostServer(entry.project, entry.myName ?? load().myName ?? "host", entry.public);
  },
  /** Takes a server off the list. Its data stays on this computer. */
  forgetServer(id) {
    const wanted = z.string().max(40).parse(id);
    save({ servers: (load().servers ?? []).filter((e) => e.id !== wanted) });
  },
  async stop() {
    if (mayStop("Stop hosting")) await stopHosting();
  },
  /** Closes Relay, installs the downloaded version and opens it again. */
  async update() {
    if (!updates.ready()) return;
    const inside = host.isRunning() ? "Hosting stops (a friend's Relay takes over if one can). "
      : load().joined ? "You leave the server and have to ask to join again. " : "";
    const { response } = await dialog.showMessageBox(window!, {
      type: "question", buttons: ["Update now", "Later"], defaultId: 0, cancelId: 1,
      message: `Update Relay to ${updates.ready()}?`,
      detail: `Relay closes and opens again. ${inside}Open Claude Code sessions lose Relay until you restart them.`,
    });
    if (response !== 0) return;
    // Done before the installer starts, because it closes Relay without waiting.
    await (host.isRunning() ? stopHosting() : leaveJoined());
    updates.install();
  },
  /** What the dashboard shows, or the reason it cannot be shown. */
  async dashboard() {
    try {
      return { state: await onDashboard(readDashboard) };
    } catch (e) {
      if (e instanceof OldHub) return { problem: OLD_HOST };
      if (e instanceof SessionEnded) return { problem: ENDED };
      if (e instanceof HubAway) return { problem: AWAY };
      throw e;
    }
  },
  async sendMessage(arg) {
    const { file, ...message } = z.object({ to: z.union([z.string(), z.array(z.string())]).nullish(), body: z.string(),
      file: z.object({ name: z.string().min(1).max(300), data: z.instanceof(Uint8Array) }).optional() }).parse(arg);
    if (file && file.data.length > MAX_FILE_BYTES) throw new Error("Files can be up to 50 MB");
    // A stand-in id lets a message that is only a file pass the check before it is uploaded.
    const { to, body } = humanMessageBody.parse({ ...message, file_id: file ? "0".repeat(24) : undefined });
    await onDashboard(async (url, cookie) => {
      const file_id = file && await uploadFile(url, cookie, file.name, file.data);
      await sendMessage(url, cookie, { to, body, file_id });
    }).catch((e) => {
      throw e instanceof HubAway || e instanceof SessionEnded ? new Error("Not sent: the server can't be reached.") : e;
    });
  },
  /** Posts, takes or closes a card. The hub checks what this person may do. */
  async board(arg) {
    const { what, body, file } = z.object({ what: z.enum(BOARD_ACTS), body: z.record(z.string(), z.unknown()),
      file: z.object({ name: z.string().min(1).max(300), data: z.instanceof(Uint8Array) }).nullish() }).parse(arg);
    if (file && file.data.length > MAX_FILE_BYTES) throw new Error("Files can be up to 50 MB");
    await onDashboard(async (url, cookie) => {
      const file_id = file ? await uploadFile(url, cookie, file.name, file.data) : undefined;
      return boardAct(url, cookie, what, file_id ? { ...body, file_id } : body);
    }).catch((e) => {
      throw e instanceof HubAway || e instanceof SessionEnded ? new Error("Not done: the server can't be reached.") : e;
    });
  },
  /** An attached file's bytes, for a picture the dashboard shows in its message. */
  readFile: (id) => onDashboard((url, cookie) => fetchFile(url, cookie, z.string().regex(FILE_ID).parse(id))),
  /** Saves an attached file where the person chooses, and shows it there. It is never opened or run for them. */
  async saveFile(arg) {
    const file = z.object({ id: z.string().regex(FILE_ID), name: z.string().max(300) }).parse(arg);
    const choice = await dialog.showSaveDialog(window!, { defaultPath: path.join(app.getPath("downloads"), safeName(file.name)) });
    if (choice.canceled || !choice.filePath) return;
    const contents = await onDashboard((url, cookie) => fetchFile(url, cookie, file.id)).catch((e) => {
      throw e instanceof HubAway || e instanceof SessionEnded ? new Error("Not saved: the server can't be reached.") : e;
    });
    writeFileSync(choice.filePath, contents);
    shell.showItemInFolder(choice.filePath);
  },
  /** Back to the first screen, giving up access to the server. */
  leave: leaveJoined,
  /** Removes a member: their access ends, and they must be approved again to come back. */
  revoke(person) {
    removeMember(host.database(), name.parse(person));
    host.signOut(name.parse(person));
    changed();
  },
  servers: () => listServers(),
  decide(arg) {
    const { id, approve } = z.object({ id: z.string().max(40), approve: z.boolean() }).parse(arg);
    host.decide(id, approve);
  },
  async joinServer(arg) {
    const { code, username } = z.object({ code: joinCode, username: name }).parse(arg);
    const { url } = await findServer(code);
    const request = await requestJoin(url, username, load().memberKeys?.[code]);
    // Wait for the host to click Approve (requests expire after 10 minutes).
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      // A dropped connection while waiting is not an answer, so keep asking. A reply with an error still ends it.
      const reply = await joinStatus(url, request.id, request.secret).catch((e) => {
        if (e instanceof TypeError || e?.name === "TimeoutError") return { status: "pending" };
        throw e;
      });
      if (reply.status === "denied") throw new Error("The host declined.");
      if (reply.status !== "approved") continue;
      const joined = connection.parse({ u: url, t: reply.token, p: reply.project }); // validates the reply
      await connect(joined, code);
      const memberKeys = typeof reply.member_key === "string" ? { ...load().memberKeys, [code]: reply.member_key } : load().memberKeys;
      save({ joined, joinedCode: code, lastJoinedCode: code, myName: username, memberKeys });
      guard(true);
      return "Approved and joined. If this is your first time, restart Claude Code so your Claude connects too.";
    }
    throw new Error("The host did not answer in time.");
  },
};

ipcMain.handle("hub", async (event, action: string, arg: unknown) => {
  try {
    if (event.senderFrame?.url !== pathToFileURL(page).href) throw new Error("Blocked");
    if (!Object.hasOwn(actions, action)) throw new Error("Unknown action");
    return { ok: true, value: await actions[action]!(arg) };
  } catch (e) {
    const error = e instanceof ZodError ? e.issues[0]?.message : e instanceof Error ? e.message : "Failed";
    return { ok: false, error };
  }
});

function createWindow(): void {
  window = new BrowserWindow({
    width: 1180, height: 800, minWidth: 420, minHeight: 500, autoHideMenuBar: true, title: "Relay",
    icon: path.join(ROOT, "public", "icon.png"),
    webPreferences: { preload: path.join(ROOT, "desktop-ui", "preload.cjs") },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (e) => e.preventDefault());
  window.on("focus", () => window?.flashFrame(false));
  window.on("close", (e) => {
    if (host.isRunning() && !mayStop("Stop and quit")) e.preventDefault();
  });
  void window.loadFile(page);
}

app.on("second-instance", () => {
  window?.restore();
  window?.focus();
});
app.on("window-all-closed", () => app.quit());
app.once("will-quit", (e) => {
  if (!host.isRunning() && !load().joined) return;
  e.preventDefault();
  void (host.isRunning() ? stopHosting() : leaveJoined()).finally(() => app.quit());
});
/** Rewrites an existing Claude Code connection, so one saved by an older version gets the current settings. */
async function refreshClaude(): Promise<void> {
  const s = load();
  if (s.myToken) await connect({ u: LOCAL_URL, t: s.myToken, p: s.project }, s.hostCode);
}

void app.whenReady().then(() => { // top-level await here would deadlock an ESM main process
  // Still joined at startup means the app did not close cleanly: that access ends now.
  void leaveJoined();
  guard(false); // left behind if the app did not close cleanly
  createWindow();
  void refreshClaude().catch(() => {}); // pressing Start or joining connects again and reports why it failed
});
