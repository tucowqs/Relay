import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from "electron";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z, ZodError } from "zod";
import { ROOT } from "../db.js";
import { findByToken, revokeParticipant } from "../participants.js";
import { name } from "../schemas.js";
import { connectClaude, connection, type Connection } from "./claude.js";
import { findServer, joinCode, joinStatus, listServers, requestJoin } from "./directory.js";
import { createHost, LOCAL_URL } from "./host.js";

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

const host = createHost(data("hub.db"), () => {
  const { code } = host.status();
  // Remembered so the same code is asked for next time.
  if (code && code !== load().hostCode) save({ hostCode: code });
  if (window && !window.isDestroyed()) window.webContents.send("changed");
});

/** Points the host's own Claude Code at the hub. The token is reused so a running Claude Code keeps working. */
async function connectHost(myName: string): Promise<void> {
  const s = load();
  const old = s.myToken ? findByToken(host.database(), s.myToken) : undefined;
  const same = old?.name.toLowerCase() === myName.toLowerCase();
  const myToken = same ? s.myToken! : host.issueToken(myName);
  if (old && !same) revokeParticipant(host.database(), old.name); // the host renamed themselves
  save({ myName, myToken });
  await connectClaude({ u: LOCAL_URL, t: myToken, p: s.project }, process.execPath);
  save({ joined: undefined, joinedCode: undefined });
}

const actions: Record<string, (arg: any) => unknown> = {
  state: () => {
    const s = load();
    const status = host.status();
    const myName = s.myName ?? "";
    return { ...status, people: status.people.filter((p) => p.toLowerCase() !== myName.toLowerCase()),
      project: s.project ?? "mygame", listPublicly: s.listPublicly ?? false, myName,
      joinedCode: s.joined ? s.joinedCode ?? "" : null };
  },
  async start(arg) {
    const { project, myName, listPublicly } = z.object({ project: name, myName: name, listPublicly: z.boolean() }).parse(arg);
    if (myName.toLowerCase() === "all") throw new Error('"all" is reserved; use another name');
    await host.start(project, myName, listPublicly, load().hostCode);
    // Drop any passwords an older version saved.
    save({ project, listPublicly, password: undefined, joinPassword: undefined } as Settings);
    try {
      await connectHost(myName);
    } catch (e) {
      throw new Error(`Hosting, but your Claude Code was not connected. ${e instanceof Error ? e.message : ""}`);
    }
    return "Hosting. Restart Claude Code if this is your first time or you changed your name or project.";
  },
  stop: () => host.stop(),
  dashboard: () => shell.openExternal(host.dashboardUrl()),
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
      await connectClaude(joined, process.execPath);
      save({ joined, joinedCode: code, myName: username });
      return "Approved and joined. Restart Claude Code to use it.";
    }
    throw new Error("The host did not answer in time.");
  },
  openJoined: () => {
    const { joined, myName = "" } = load();
    // The page takes the name from the link, so it is not typed a second time.
    return joined ? shell.openExternal(`${joined.u}/#name=${encodeURIComponent(myName)}`) : undefined;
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
    width: 720, height: 780, autoHideMenuBar: true, title: "Relay",
    webPreferences: { preload: path.join(ROOT, "desktop-ui", "preload.cjs") },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (e) => e.preventDefault());
  window.on("close", (e) => {
    if (!host.isRunning()) return;
    const choice = dialog.showMessageBoxSync(window!, {
      type: "question", buttons: ["Keep hosting", "Stop and quit"], defaultId: 0, cancelId: 0,
      message: "You are hosting. Quitting disconnects everyone, until you start again.",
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
