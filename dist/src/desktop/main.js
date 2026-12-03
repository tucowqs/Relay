import { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage, shell } from "electron";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z, ZodError } from "zod";
import { ROOT } from "../db.js";
import { revokeParticipant } from "../participants.js";
import { name } from "../schemas.js";
import { connectClaude, hubUrl, installInstructions, makeInvite, parseInvite } from "./claude.js";
import { joinStatus, listServers, requestJoin, tunnelUrl } from "./directory.js";
import { createHost, LOCAL_URL } from "./host.js";
if (process.env.HUB_APPDATA)
    app.setPath("userData", process.env.HUB_APPDATA); // used for testing
else
    migrateOldData();
if (!app.requestSingleInstanceLock())
    app.exit(0);
/** Brings settings and the database over from before the rename. "Local State" holds the decryption key. */
function migrateOldData() {
    const from = path.join(app.getPath("appData"), "roblox-hub");
    const to = app.getPath("userData");
    if (existsSync(path.join(to, "settings.bin")) || !existsSync(path.join(from, "settings.bin")))
        return;
    mkdirSync(to, { recursive: true });
    for (const file of ["Local State", "settings.bin", "hub.db", "hub.db-wal", "hub.db-shm"]) {
        if (existsSync(path.join(from, file)))
            copyFileSync(path.join(from, file), path.join(to, file));
    }
}
let window;
const page = path.join(ROOT, "desktop-ui", "index.html");
const data = (file) => path.join(app.getPath("userData"), file);
function load() {
    try {
        return JSON.parse(safeStorage.decryptString(readFileSync(data("settings.bin"))));
    }
    catch {
        return {};
    }
}
const save = (change) => writeFileSync(data("settings.bin"), safeStorage.encryptString(JSON.stringify({ ...load(), ...change })));
const host = createHost(data("hub.db"), () => {
    if (window && !window.isDestroyed())
        window.webContents.send("changed");
});
const actions = {
    state: () => {
        const s = load();
        return { ...host.status(), project: s.project ?? "mygame", listPublicly: s.listPublicly ?? false, myName: s.myName ?? "",
            joinedUrl: s.joined?.u ?? null };
    },
    async start(arg) {
        const { project, listPublicly } = z.object({ project: name, listPublicly: z.boolean() }).parse(arg);
        await host.start(project, listPublicly);
        // Drop any passwords an older version saved.
        save({ project, listPublicly, password: undefined, joinPassword: undefined });
    },
    stop: () => host.stop(),
    dashboard: () => shell.openExternal(host.dashboardUrl()),
    copy: (text) => clipboard.writeText(z.string().max(5000).parse(text)),
    invite(person) {
        const { url, running } = host.status();
        if (!running || !url)
            throw new Error("Wait for the public link before creating an invite.");
        return makeInvite({ u: url, t: host.issueToken(name.parse(person)), p: load().project });
    },
    revoke(person) {
        revokeParticipant(host.database(), name.parse(person));
        host.signOut(name.parse(person));
    },
    async connectMe(person) {
        if (!host.isRunning())
            throw new Error("Start the hub first.");
        const myName = name.parse(person);
        await connectClaude({ u: LOCAL_URL, t: host.issueToken(myName), p: load().project }, process.execPath);
        save({ myName, joined: undefined });
        return "Connected. Restart Claude Code to use it.";
    },
    async join(code) {
        const joined = parseInvite(z.string().max(2000).parse(code));
        await connectClaude(joined, process.execPath);
        save({ joined });
        return "Joined. Restart Claude Code to use it.";
    },
    servers: () => listServers(),
    decide(arg) {
        const { id, approve } = z.object({ id: z.string().max(40), approve: z.boolean() }).parse(arg);
        host.decide(id, approve);
    },
    async joinServer(arg) {
        const { url, username } = z.object({ url: tunnelUrl, username: name }).parse(arg);
        const request = await requestJoin(url, username);
        // Wait for the host to click Approve (requests expire after 10 minutes).
        for (let i = 0; i < 200; i++) {
            await new Promise((r) => setTimeout(r, 3000));
            const reply = await joinStatus(url, request.id, request.secret);
            if (reply.status === "denied")
                throw new Error("The host declined.");
            if (reply.status !== "approved")
                continue;
            const joined = parseInvite(makeInvite({ u: url, t: reply.token, p: reply.project })); // validates the reply
            await connectClaude(joined, process.execPath);
            save({ joined });
            return "Approved and joined. Restart Claude Code to use it.";
        }
        throw new Error("The host did not answer in time.");
    },
    async relink(link) {
        const old = load().joined;
        if (!old)
            throw new Error("Join with an invite code first.");
        const joined = { ...old, u: hubUrl.parse(link) };
        await connectClaude(joined, process.execPath);
        save({ joined });
        return "Link updated. Restart Claude Code.";
    },
    openJoined: () => {
        const u = load().joined?.u;
        return u ? shell.openExternal(u) : undefined;
    },
    async instructions() {
        const picked = await dialog.showOpenDialog(window, { title: "Choose your Roblox project folder", properties: ["openDirectory"] });
        return picked.canceled ? "" : installInstructions(picked.filePaths[0]);
    },
};
ipcMain.handle("hub", async (event, action, arg) => {
    try {
        if (event.senderFrame?.url !== pathToFileURL(page).href)
            throw new Error("Blocked");
        if (!Object.hasOwn(actions, action))
            throw new Error("Unknown action");
        return { ok: true, value: await actions[action](arg) };
    }
    catch (e) {
        const error = e instanceof ZodError ? e.issues[0]?.message : e instanceof Error ? e.message : "Failed";
        return { ok: false, error };
    }
});
function createWindow() {
    window = new BrowserWindow({
        width: 720, height: 780, autoHideMenuBar: true, title: "Relay",
        webPreferences: { preload: path.join(ROOT, "desktop-ui", "preload.cjs") },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (e) => e.preventDefault());
    window.on("close", (e) => {
        if (!host.isRunning())
            return;
        const choice = dialog.showMessageBoxSync(window, {
            type: "question", buttons: ["Keep hosting", "Stop and quit"], defaultId: 0, cancelId: 0,
            message: "You are hosting. Quitting disconnects everyone, and the link will change next time.",
        });
        if (choice === 0)
            e.preventDefault();
    });
    void window.loadFile(page);
}
app.on("second-instance", () => {
    window?.restore();
    window?.focus();
});
app.on("window-all-closed", () => app.quit());
app.on("quit", () => void host.stop());
void app.whenReady().then(createWindow); // top-level await here would deadlock an ESM main process
