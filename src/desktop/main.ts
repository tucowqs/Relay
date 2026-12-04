import { app, BrowserWindow, dialog, ipcMain, safeStorage } from "electron";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z, ZodError } from "zod";
import { ROOT } from "../db.js";
import { findByToken, revokeParticipant } from "../participants.js";
import type { WatchMode } from "../mcpServer.js";
import { humanMessageBody, name } from "../schemas.js";
import { connectClaude, connection, type Connection } from "./claude.js";
import { locate } from "../follow.js";
import { directoryUrl, findServer, joinCode, joinStatus, listServers, requestJoin } from "./directory.js";
import { canHost, createHost, LOCAL_URL } from "./host.js";
import { createTakeover } from "./takeover.js";
import { HubAway, OldHub, openSession, readDashboard, sendMessage, SessionEnded, type Hub } from "./viewer.js";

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
  /** The user lets their Claude continue other people's unfinished handoffs without being asked each time. */
  pickUpHandoffs?: boolean;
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

/** What the watchdog may push into this user's Claude Code. Questions are always on; handoffs are the user's choice. */
const watchMode = (): WatchMode => (load().pickUpHandoffs ? "handoffs" : "questions");
/** Points Claude Code at a hub. With the server's code, Claude Code follows the server if its host changes. */
const connect = (to: Connection, code?: string) =>
  connectClaude(to, process.execPath, watchMode(), code ? { code, directory: directoryUrl() } : undefined);

const changed = () => {
  if (window && !window.isDestroyed()) window.webContents.send("changed");
};
/** A line the person should see, whatever screen they are on. */
const notice = (text: string) => {
  if (window && !window.isDestroyed()) window.webContents.send("notice", text);
};

let waiting = 0;
const host = createHost(data(load().hostDb ?? "hub.db"), () => {
  const { code, requests } = host.status();
  // Remembered so the same code is asked for next time.
  if (code && code !== load().hostCode) save({ hostCode: code });
  // Someone new is asking to join: get the host's attention if they are in another window.
  if (window && !window.isDestroyed() && requests.length > waiting && !window.isFocused()) window.flashFrame(true);
  waiting = requests.length;
  changed();
}, (wanted) => void stepAside(wanted).catch(() => {}));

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
  save({ joined: undefined, joinedCode: undefined });
}

/** Joins a server this app already has a token for: after it moved, or when its old host comes back to it. */
async function follow(url: string, code: string, token: string, project?: string): Promise<void> {
  const joined = connection.parse({ u: url, t: token, p: project });
  save({ joined, joinedCode: code });
  changed();
  await connect(joined, code).catch(() => {}); // an open Claude Code finds the new address by itself
}

/**
 * This hub lost its join code to someone else. If that is this same server, carried on by a friend while this
 * computer was away, stop and rejoin it as a member. If it is a stranger, keep hosting under the new code.
 */
async function stepAside(wanted: string): Promise<void> {
  const { myToken } = load();
  const url = myToken ? await locate(directoryUrl(), wanted, myToken) : undefined;
  if (!url || !myToken || !host.isRunning()) return;
  await host.stop();
  save({ hostCode: wanted });
  await follow(url, wanted, myToken, load().project);
  notice("A friend's Relay took over hosting while this computer was away. You are still connected, as a member.");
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
    try {
      await host.start(server.project, s.myName ?? "host", server.public, server.code);
    } catch (e) {
      host.use(data(s.hostDb ?? "hub.db"));
      throw e;
    }
    // The token this person joined with is in the copy, so their Claude carries on as the same participant.
    save({ hostDb, hostCode: server.code, project: server.project, listPublicly: server.public, myToken: s.joined!.t });
    notice("The host left, so your computer is hosting now. Keep Relay open; everyone else reconnects by themselves.");
    await connectHost(s.myName ?? "host").catch(() => {});
    changed();
  },
  onChange: changed,
});

const actions: Record<string, (arg: any) => unknown> = {
  state: () => {
    const s = load();
    const status = host.status();
    const myName = s.myName ?? "";
    return { ...status, people: status.people.filter((p) => p.toLowerCase() !== myName.toLowerCase()),
      project: s.project ?? "mygame", listPublicly: s.listPublicly ?? false, myName,
      joinedCode: s.joined ? s.joinedCode ?? "" : null, hostedBefore: !!s.hostCode, pickUpHandoffs: s.pickUpHandoffs ?? false,
      line: takeover.line() ?? null, canHost: canHost() };
  },
  /** Saved at once, and written to Claude Code if it is already connected. */
  async setPickUpHandoffs(arg) {
    save({ pickUpHandoffs: z.boolean().parse(arg) });
    const s = load();
    if (s.joined) await connect(s.joined, s.joinedCode);
    else if (s.myToken) await connect({ u: LOCAL_URL, t: s.myToken, p: s.project }, s.hostCode);
    return "Saved. Restart Claude Code for it to take effect.";
  },
  async start(arg) {
    const { project, myName, listPublicly } = z.object({ project: name, myName: name, listPublicly: z.boolean() }).parse(arg);
    if (myName.toLowerCase() === "all") throw new Error('"all" is reserved; use another name');
    const s = load();
    // If a friend's Relay carried this server on while this computer was away, go back to it instead of starting a second one.
    const carriedOn = s.hostCode && s.myToken ? await locate(directoryUrl(), s.hostCode, s.myToken) : undefined;
    if (carriedOn) {
      await follow(carriedOn, s.hostCode!, s.myToken!, s.project);
      return "A friend's Relay kept your server going while you were away, and is hosting it now. You have rejoined it.";
    }
    await host.start(project, myName, listPublicly, s.hostCode);
    // Drop any passwords an older version saved.
    save({ project, listPublicly, password: undefined, joinPassword: undefined } as Settings);
    try {
      await connectHost(myName);
    } catch (e) {
      throw new Error(`Hosting, but your Claude Code was not connected. ${e instanceof Error ? e.message : ""}`);
    }
    return "Hosting. Restart Claude Code if this is your first time hosting or you changed your name or project.";
  },
  stop: () => host.stop(),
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
    const { to, body } = humanMessageBody.parse(arg);
    await onDashboard((url, cookie) => sendMessage(url, cookie, { to, body })).catch((e) => {
      throw e instanceof HubAway || e instanceof SessionEnded ? new Error("Not sent: the server can't be reached.") : e;
    });
  },
  /** Back to the first screen. Claude Code keeps its connection until another server is joined or hosted. */
  leave: () => save({ joined: undefined, joinedCode: undefined }),
  revoke(person) {
    revokeParticipant(host.database(), name.parse(person));
    host.signOut(name.parse(person));
  },
  servers: () => listServers(),
  decide(arg) {
    const { id, approve } = z.object({ id: z.string().max(40), approve: z.boolean() }).parse(arg);
    host.decide(id, approve);
  },
  async joinServer(arg) {
    const { code, username } = z.object({ code: joinCode, username: name }).parse(arg);
    const { url } = await findServer(code);
    const request = await requestJoin(url, username);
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
      save({ joined, joinedCode: code, myName: username });
      return "Approved and joined. Restart Claude Code so your Claude connects too.";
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
    webPreferences: { preload: path.join(ROOT, "desktop-ui", "preload.cjs") },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (e) => e.preventDefault());
  window.on("focus", () => window?.flashFrame(false));
  window.on("close", (e) => {
    if (!host.isRunning()) return;
    const choice = dialog.showMessageBoxSync(window!, {
      type: "question", buttons: ["Keep hosting", "Stop and quit"], defaultId: 0, cancelId: 0,
      message: host.status().successors.length
        ? `You are hosting. If you quit, ${host.status().successors[0]}'s Relay takes over and everyone stays connected.`
        : "You are hosting. Quitting disconnects everyone until you start again: nobody else's Relay can take over.",
    });
    if (choice === 0) e.preventDefault();
  });
  void window.loadFile(page);
}

app.on("second-instance", () => {
  window?.restore();
  window?.focus();
});
app.on("window-all-closed", () => app.quit());
app.once("will-quit", (e) => {
  if (!host.isRunning()) return;
  e.preventDefault();
  void host.stop().finally(() => app.quit());
});
void app.whenReady().then(createWindow); // top-level await here would deadlock an ESM main process
