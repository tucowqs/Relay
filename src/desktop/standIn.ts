import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT } from "../db.js";
import { STAND_IN_TOOLS, standInPrompt, unanswered, type Asked } from "../standIn.js";
import { run } from "./claude.js";

const CHECK_MS = 20_000;
const RUN_MS = 4 * 60_000;
/** Each run spends this person's Claude usage with nobody watching, so there are only so many an hour. */
const RUNS_AN_HOUR = 6;

/**
 * Answers for this person while their Claude Code is closed: when a question has waited and no session of theirs has
 * dealt with it, Claude Code is run once in the background with only Relay's tools, and replies on Relay. It works
 * however Claude Code is normally started, with no flag.
 */
export function createStandIn(opts: {
  /** The server this app is in, and this person's name there. */
  server: () => { url: string; token: string; project?: string; me: string } | undefined;
  messages: () => Promise<Asked[]>;
  on: () => boolean;
  execPath: string;
  /** An empty folder to run in, so no project's files or settings come along. */
  dir: string;
  ran?: (questions: Asked[]) => void;
}) {
  let at: string | undefined; // the server `since` belongs to
  let since = 0;
  const firstSeen = new Map<number, number>(); // by this computer's clock: the host's may differ
  const runs: number[] = [];
  let busy = false;

  async function answer(server: NonNullable<ReturnType<typeof opts.server>>, asked: Asked[]): Promise<void> {
    mkdirSync(opts.dir, { recursive: true });
    const config = path.join(opts.dir, "relay-only.json");
    writeFileSync(config, JSON.stringify({ mcpServers: { relay: {
      command: opts.execPath, args: [path.join(ROOT, "dist", "src", "mcp.js")],
      env: { HUB_URL: server.url, HUB_TOKEN: server.token, HUB_WATCH: "off", ELECTRON_RUN_AS_NODE: "1",
        ...(server.project ? { HUB_PROJECT: server.project } : {}) },
    } } }));
    try {
      // No built-in tools and no other MCP servers; anything not listed is refused, since nobody is there to ask.
      await run(["-p", "--strict-mcp-config", "--mcp-config", config, "--tools", "", "--allowedTools", STAND_IN_TOOLS.join(","),
        "--permission-mode", "dontAsk", "--no-session-persistence", "--model", "sonnet"],
      { input: standInPrompt(server.me, asked), cwd: opts.dir, env: { RELAY_STAND_IN: "1" }, timeout: RUN_MS });
    } finally {
      rmSync(config, { force: true }); // it holds the token
    }
  }

  async function check(): Promise<void> {
    const server = opts.server();
    if (!server || !opts.on()) return void (at = undefined);
    const messages = await opts.messages();
    const newest = Math.max(0, ...messages.map((m) => m.id));
    // Only what is asked while this app is in the server counts: nothing from before is replayed.
    if (at !== server.url) return void ([at, since] = [server.url, newest]);
    const now = Date.now();
    for (const id of firstSeen.keys()) if (id <= since) firstSeen.delete(id);
    for (const m of messages) if (m.id > since && !firstSeen.has(m.id)) firstSeen.set(m.id, now);
    const asked = unanswered(messages.map((m) => ({ ...m, created_at: firstSeen.get(m.id) ?? now })), server.me, since, now);
    while (runs.length && now - runs[0]! > 60 * 60_000) runs.shift();
    if (!asked.length || runs.length >= RUNS_AN_HOUR) return;
    since = Math.max(...asked.map((m) => m.id)); // one try each, whether or not the run works
    runs.push(now);
    opts.ran?.(asked);
    await answer(server, asked);
  }

  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void check().catch(() => {}).finally(() => (busy = false)); // the server is away, or Claude Code is not installed
  }, CHECK_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
