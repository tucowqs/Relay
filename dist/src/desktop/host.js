import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createApp } from "../app.js";
import { createSessions } from "../session.js";
import { openDb } from "../db.js";
import { createJoin } from "../join.js";
import { announce, directoryUrl, unannounce } from "./directory.js";
import { addParticipant, addProject } from "../participants.js";
export const PORT = Number(process.env.PORT || 8787);
export const LOCAL_URL = `http://127.0.0.1:${PORT}`;
function findCloudflared() {
    const dirs = [
        ...["ProgramFiles(x86)", "ProgramFiles"].map((v) => path.join(process.env[v] ?? "", "cloudflared")),
        ...(process.env.PATH ?? "").split(path.delimiter),
    ];
    const found = dirs.map((d) => path.join(d, "cloudflared.exe")).find(existsSync);
    if (!found)
        throw new Error("cloudflared is not installed. Get it from Cloudflare, then press Start again.");
    return found;
}
export function createHost(dbFile, onChange) {
    let db;
    let server;
    let tunnel;
    let url = null;
    let problem = null;
    let sessions;
    let ownerKey = "";
    let join;
    let listing;
    let listed = null;
    async function publish() {
        const mine = listing;
        if (!mine || !url)
            return;
        let result;
        try {
            await announce(mine.id, mine.secret, mine.name, url);
            result = "Shown on the public server list.";
        }
        catch (e) {
            result = `Not on the public list: ${e instanceof Error ? e.message : "failed"}`;
        }
        if (listing === mine && result !== listed) {
            listed = result;
            onChange();
        }
    }
    const database = () => (db ??= openDb(dbFile));
    function startTunnel() {
        const child = spawn(findCloudflared(), ["tunnel", "--url", LOCAL_URL], { windowsHide: true });
        tunnel = child;
        let tail = "";
        const read = (chunk) => {
            tail = (tail + chunk.toString()).slice(-4000);
            const found = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(tail)?.[0];
            if (found && found !== url) {
                url = found;
                onChange();
                void publish();
            }
        };
        child.stdout.on("data", read);
        child.stderr.on("data", read);
        const ended = () => {
            if (tunnel !== child)
                return; // stopped on purpose
            tunnel = undefined;
            url = null;
            const reason = tail.split("\n").filter((l) => / ERR |error/i.test(l)).at(-1)?.slice(0, 300);
            problem = `The tunnel stopped. Press Stop, then Start. ${reason ?? ""}`;
            onChange();
        };
        child.on("error", ended);
        child.on("exit", ended);
    }
    async function stop() {
        const child = tunnel;
        tunnel = undefined;
        child?.kill();
        if (listing) {
            clearInterval(listing.timer);
            void unannounce(listing.id, listing.secret).catch(() => { });
        }
        listing = undefined;
        listed = null;
        join = undefined;
        sessions = undefined;
        ownerKey = "";
        url = null;
        problem = null;
        server?.closeAllConnections();
        server?.close();
        server = undefined;
        onChange();
    }
    async function start(project, listPublicly = false, listName = project) {
        if (server)
            return;
        if (listPublicly && !directoryUrl())
            throw new Error("This build has no server list set up. Untick the public list.");
        findCloudflared(); // fail before opening anything
        const d = database();
        if (!d.prepare("SELECT 1 FROM projects WHERE name = ?").get(project))
            addProject(d, project);
        const nextJoin = createJoin({
            project,
            exists: (person) => !!d.prepare("SELECT 1 FROM participants WHERE name = ? AND revoked_at IS NULL").get(person),
            issueToken,
            onChange,
        });
        const nextKey = randomBytes(32).toString("base64url");
        const nextSessions = createSessions(nextKey, Date.now);
        const next = createApp({ db: d, join: nextJoin, sessions: nextSessions, activeProject: project }).listen(PORT, "127.0.0.1");
        await new Promise((resolve, reject) => {
            next.once("listening", resolve);
            next.once("error", () => reject(new Error(`Port ${PORT} is in use. Close the other hub first.`)));
        });
        server = next;
        join = nextJoin;
        sessions = nextSessions;
        ownerKey = nextKey;
        if (listPublicly) {
            listing = { id: randomBytes(12).toString("base64url"), secret: randomBytes(32).toString("base64url"), name: listName,
                timer: setInterval(() => void publish(), 30_000) };
        }
        problem = null;
        startTunnel();
        onChange();
    }
    /** New token for a name; an existing person gets a replacement and the old one stops working. */
    function issueToken(person) {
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
            listed,
            requests: join?.pending() ?? [],
            people: d.prepare("SELECT name FROM participants WHERE revoked_at IS NULL ORDER BY name").all()
                .map((p) => p.name),
            projects: d.prepare("SELECT name FROM projects ORDER BY id").all().map((p) => p.name),
        };
    };
    const decide = (id, approve) => join?.decide(id, approve);
    const dashboardUrl = () => (server ? `${LOCAL_URL}/api/owner?key=${ownerKey}` : LOCAL_URL);
    const signOut = (person) => sessions?.drop(person);
    return { start, stop, status, decide, dashboardUrl, signOut, issueToken, database, isRunning: () => !!server };
}
