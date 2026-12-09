import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Turn } from "../call.js";
import { CALL_TOOLS, callRules, spokenText, turnPrompt, type Briefing } from "../callPrompt.js";
import { ROOT } from "../db.js";
import { start } from "./claude.js";
import { callReply, callTurn, type Hub } from "./viewer.js";

const CHECK_MS = 3_000;
const TURN_MS = 1_000;
const THINK_MS = 55_000;

export interface CallServer extends Hub { project?: string; me: string }

/** One Claude Code process kept open for the whole call, so it remembers what was said and answers quickly. */
function openClaude(dir: string, execPath: string, server: CallServer) {
  mkdirSync(dir, { recursive: true });
  const config = path.join(dir, "relay-only.json");
  writeFileSync(config, JSON.stringify({ mcpServers: { relay: {
    command: execPath, args: [path.join(ROOT, "dist", "src", "mcp.js")],
    env: { HUB_URL: server.url, HUB_TOKEN: server.token, HUB_WATCH: "off", ELECTRON_RUN_AS_NODE: "1",
      ...(server.project ? { HUB_PROJECT: server.project } : {}) },
  } } }));
  // No built-in tools and no other MCP servers; anything not listed is refused, since nobody is there to ask.
  const child = start(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--strict-mcp-config", "--mcp-config", config, "--tools", "", "--allowedTools", CALL_TOOLS.join(","),
    "--permission-mode", "dontAsk", "--no-session-persistence", "--model", "sonnet"], { cwd: dir, env: { RELAY_STAND_IN: "1" } });
  let waiting: { resolve: (text: string) => void; reject: (e: Error) => void } | undefined;
  let closed = false;
  const over = (e: Error) => {
    closed = true;
    waiting?.reject(e);
    waiting = undefined;
    rmSync(config, { force: true }); // it holds the token
  };
  child.on("error", over);
  child.on("exit", () => over(new Error("Claude Code stopped")));
  child.stdin!.on("error", () => {});
  child.stderr!.resume();
  createInterface({ input: child.stdout! }).on("line", (line) => {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type !== "result" || !waiting) return;
    if (event.is_error) waiting.reject(new Error(String(event.result ?? "Claude could not answer").slice(0, 200)));
    else waiting.resolve(String(event.result ?? ""));
    waiting = undefined;
  });

  return {
    closed: () => closed,
    ask(text: string): Promise<string> {
      if (closed) return Promise.reject(new Error("Claude Code stopped"));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("Claude took too long"));
          child.kill(); // its late answer would be taken for the next turn's
        }, THINK_MS);
        waiting = { resolve: (t) => (clearTimeout(timer), resolve(t)), reject: (e) => (clearTimeout(timer), reject(e)) };
        child.stdin!.write(`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
      });
    },
    close(): void {
      child.stdin!.end(); // lets it finish what it is doing, such as writing a handoff
      setTimeout(() => child.kill(), 30_000).unref();
    },
  };
}

/**
 * Puts this person's Claude on every call in the server they are in, whether or not they join it themselves: it
 * listens to the transcript and speaks when the hub gives it the floor.
 */
export function createCallAgent(opts: {
  server: () => CallServer | undefined;
  /** The call going on in that server, if any, and what the board shows. */
  look: () => Promise<{ call: number | null; briefing: Briefing } | undefined>;
  on: () => boolean;
  execPath: string;
  dir: string;
  problem: (text: string) => void;
}) {
  let busy = false;

  async function attend(server: CallServer, id: number, briefing: Briefing): Promise<void> {
    let claude: ReturnType<typeof openClaude> | undefined;
    let briefed = false;
    let spoke = false;
    let failures = 0;
    try {
      while (opts.on() && opts.server()?.token === server.token) {
        const now = await callTurn(server);
        if (now.call !== id) break;
        const turn = now.turn as Turn | null;
        if (turn) {
          let text = "";
          try {
            if (!claude || claude.closed()) {
              claude = openClaude(opts.dir, opts.execPath, server);
              briefed = false;
            }
            text = spokenText(await claude.ask(turnPrompt(turn, briefed ? undefined : callRules(briefing))));
            briefed = true;
            failures = 0;
          } catch (e) {
            if (++failures === 2) opts.problem(`Your Claude can't speak on the call. ${e instanceof Error ? e.message : ""}`);
          }
          await callReply(server, turn.turn, text);
          spoke ||= !!text;
          if (failures >= 3) break;
        }
        await new Promise((r) => setTimeout(r, TURN_MS));
      }
      if (spoke && claude && !claude.closed()) {
        await claude.ask("The call has ended. If anything was decided or left for you to do, record it now with " +
          "write_handoff (changed_paths: []), and release any claim you will not work on. Reply with PASS.").catch(() => {});
      }
    } finally {
      claude?.close();
    }
  }

  let attended: number | undefined; // a call given up on is not joined again

  const timer = setInterval(() => {
    if (busy || !opts.on() || !opts.server()) return;
    busy = true;
    void (async () => {
      const server = opts.server();
      const seen = await opts.look();
      if (!server || !seen?.call || seen.call === attended) return;
      await attend(server, seen.call, seen.briefing);
      attended = seen.call;
    })().catch(() => {}).finally(() => (busy = false)); // the server is away: look again shortly
  }, CHECK_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
