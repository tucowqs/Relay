import { execFile } from "node:child_process";
import { existsSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ROOT } from "../db.js";
import { name } from "../schemas.js";
// These values become command-line arguments, so only safe characters are accepted.
export const hubUrl = z
    .string()
    .trim()
    .transform((u) => u.replace(/\/+$/, ""))
    .refine((u) => /^(https:\/\/[a-z0-9.-]+|http:\/\/127\.0\.0\.1:\d+)$/i.test(u), "Enter the https:// link the host sent you");
export const token = z.string().trim().regex(/^(rly|rbh)_[\w-]{20,100}$/, "That is not a hub token");
const invite = z.object({ u: hubUrl, t: token, p: name.optional() });
const PREFIX = "relay1.";
export const makeInvite = (i) => PREFIX + Buffer.from(JSON.stringify(i)).toString("base64url");
export function parseInvite(code) {
    const text = code.trim();
    if (!text.startsWith(PREFIX))
        throw new Error("That is not an invite code");
    try {
        return invite.parse(JSON.parse(Buffer.from(text.slice(PREFIX.length), "base64url").toString()));
    }
    catch {
        throw new Error("The invite code is damaged; ask the host for a new one");
    }
}
function findClaude() {
    const dirs = [path.join(os.homedir(), ".local", "bin"), ...(process.env.PATH ?? "").split(path.delimiter),
        path.join(process.env.APPDATA ?? "", "npm")];
    for (const dir of dirs) {
        for (const file of ["claude.exe", "claude.cmd"]) {
            const full = path.join(dir, file);
            if (dir && existsSync(full))
                return full;
        }
    }
    throw new Error("Claude Code was not found. Install it, then try again.");
}
function run(args) {
    const exe = findClaude();
    const shell = exe.endsWith(".cmd");
    const quote = (s) => (shell ? `"${s}"` : s);
    return new Promise((resolve, reject) => {
        execFile(quote(exe), args.map(quote), { shell, windowsHide: true, timeout: 30_000 }, (error, _out, stderr) => {
            if (!error)
                return resolve();
            // error.message contains the full command line (with the token), so never surface it.
            reject(new Error(`Claude Code refused the change: ${stderr.replace(/(rly|rbh)_[\w-]+/g, "[token]").slice(0, 300)}`));
        });
    });
}
/** Registers the MCP server. It runs on this app's own executable, so Node.js is not needed. */
export async function connectClaude(i, execPath) {
    const env = [`HUB_URL=${i.u}`, `HUB_TOKEN=${i.t}`, "ELECTRON_RUN_AS_NODE=1", ...(i.p ? [`HUB_PROJECT=${i.p}`] : [])];
    await run(["mcp", "remove", "roblox-hub", "--scope", "user"]).catch(() => { }); // name before the rename
    await run(["mcp", "remove", "relay", "--scope", "user"]).catch(() => { }); // fine if absent
    await run(["mcp", "add", "relay", "--scope", "user", ...env.flatMap((e) => ["-e", e]),
        "--", execPath, path.join(ROOT, "dist", "src", "mcp.js")]);
}
/** Adds the working rules to <folder>/CLAUDE.md, once. */
export function installInstructions(folder) {
    const template = readFileSync(path.join(ROOT, "CLAUDE.md.template"), "utf8");
    const target = path.join(folder, "CLAUDE.md");
    if (!existsSync(target))
        writeFileSync(target, template);
    else if (readFileSync(target, "utf8").match(/\((relay|roblox-hub)\)/))
        return `${target} already has the hub rules.`;
    else
        appendFileSync(target, `\n\n${template}`);
    return `Hub rules added to ${target}`;
}
