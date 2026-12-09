import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { ROOT } from "../db.js";
import type { WatchMode } from "../mcpServer.js";
import { name } from "../schemas.js";

// These values become command-line arguments, so only safe characters are accepted.
export const hubUrl = z
  .string()
  .trim()
  .transform((u) => u.replace(/\/+$/, ""))
  .refine((u) => /^(https:\/\/[a-z0-9.-]+|http:\/\/127\.0\.0\.1:\d+)$/i.test(u), "Enter the https:// link the host sent you");
export const token = z.string().trim().regex(/^(rly|rbh)_[\w-]{20,100}$/, "That is not a hub token");
/** What Claude Code needs to reach a hub: its address, a token and the project. */
export const connection = z.object({ u: hubUrl, t: token, p: name.optional() });
export type Connection = z.infer<typeof connection>;

function findClaude(): string {
  const dirs = [path.join(os.homedir(), ".local", "bin"), ...(process.env.PATH ?? "").split(path.delimiter),
    path.join(process.env.APPDATA ?? "", "npm")];
  for (const dir of dirs) {
    for (const file of ["claude.exe", "claude.cmd"]) {
      const full = path.join(dir, file);
      if (dir && existsSync(full)) return full;
    }
  }
  throw new Error("Claude Code was not found. Install it, then try again.");
}

/** Runs Claude Code's command line. `input` is typed into it, for text that must not pass through a shell. */
export function run(args: string[], with_: { input?: string; cwd?: string; env?: Record<string, string>; timeout?: number } = {}): Promise<void> {
  const exe = findClaude();
  const shell = exe.endsWith(".cmd");
  const quote = (s: string) => (shell ? `"${s}"` : s);
  return new Promise((resolve, reject) => {
    const child = execFile(quote(exe), args.map(quote), { shell, windowsHide: true, timeout: with_.timeout ?? 30_000,
      cwd: with_.cwd, env: { ...process.env, ...with_.env } }, (error, _out, stderr) => {
      if (!error) return resolve();
      // error.message contains the full command line (with the token), so never surface it.
      reject(new Error(`Claude Code refused the change: ${stderr.replace(/(rly|rbh)_[\w-]+/g, "[token]").slice(0, 300)}`));
    });
    child.stdin?.end(with_.input ?? "");
  });
}

/** Starts Claude Code and leaves it running, to talk to over its input and output. */
export function start(args: string[], with_: { cwd?: string; env?: Record<string, string> } = {}): ChildProcess {
  const exe = findClaude();
  const shell = exe.endsWith(".cmd");
  const quote = (s: string) => (shell ? `"${s}"` : s);
  return spawn(quote(exe), args.map(quote), { shell, windowsHide: true, cwd: with_.cwd, env: { ...process.env, ...with_.env } });
}

/** Registers the MCP server. It runs on this app's own executable, so Node.js is not needed. */
export async function connectClaude(i: Connection, execPath: string, watch: WatchMode, follow?: { code: string; directory: string }): Promise<void> {
  // With the join code, Claude Code follows the server by itself when someone else takes over hosting.
  const following = follow && /^\d{6}$/.test(follow.code) && /^https:\/\/[a-z0-9.-]+$/.test(follow.directory)
    ? [`HUB_CODE=${follow.code}`, `HUB_DIRECTORY=${follow.directory}`] : [];
  const env = [`HUB_URL=${i.u}`, `HUB_TOKEN=${i.t}`, `HUB_WATCH=${watch}`, "ELECTRON_RUN_AS_NODE=1", ...(i.p ? [`HUB_PROJECT=${i.p}`] : []), ...following];
  await run(["mcp", "remove", "roblox-hub", "--scope", "user"]).catch(() => {}); // name before the rename
  await run(["mcp", "remove", "relay", "--scope", "user"]).catch(() => {}); // fine if absent
  await run(["mcp", "add", "relay", "--scope", "user", ...env.flatMap((e) => ["-e", e]),
    "--", execPath, path.join(ROOT, "dist", "src", "mcp.js")]);
}
