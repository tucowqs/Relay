import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { asksSomething, newsText, refusal, stopText, type News, type OffLimits } from "./editGuard.js";
import { savedConnection } from "./saved.js";

/**
 * Run by Claude Code as a hook (the Relay app installs it, hooks.ts): `guard.js edit` before a Studio script edit,
 * `guard.js prompt` when the user sends a prompt, `guard.js stop` when Claude finishes a turn. Claude Code passes the
 * event as JSON on stdin.
 * If the hub cannot be asked, nothing is stopped and nothing is added: a server that is away must not block work.
 */
const ASK_MS = 2500;

async function ask(pathAndQuery: string): Promise<any> {
  const hub = savedConnection();
  if (!hub) return undefined;
  const res = await fetch(new URL(pathAndQuery, hub.url), {
    headers: { Authorization: `Bearer ${hub.token}` }, redirect: "error", signal: AbortSignal.timeout(ASK_MS),
  });
  return res.ok ? res.json() : undefined;
}

async function edit(event: { tool_name: string; tool_input: unknown }): Promise<void> {
  const off = (await ask("/api/off-limits")) as OffLimits | undefined;
  const reason = off && refusal(event.tool_name, event.tool_input, off);
  if (!reason) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  }));
}

/** Each session remembers the last message it was handed, so it gets every message once and nothing old. */
function cursor(session: string) {
  const dir = path.join(os.tmpdir(), "relay-guard");
  const file = path.join(dir, `${session.replace(/[^\w-]/g, "")}.json`);
  let after: number | undefined;
  try {
    after = JSON.parse(readFileSync(file, "utf8")).after;
  } catch { /* this session's first prompt */ }
  return {
    news: () => ask(`/api/watch?notes=1${after === undefined ? "" : `&after_message=${after}&after_handoff=0`}`) as
      Promise<(News & { last_message: number }) | undefined>,
    handed(news: { last_message: number }): void {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify({ after: news.last_message }));
    },
  };
}

async function prompt(event: { session_id: string }): Promise<void> {
  const mine = cursor(event.session_id);
  const news = await mine.news();
  if (!news) return;
  mine.handed(news);
  process.stdout.write(newsText(news));
}

/**
 * Claude is about to stop. If someone asked it something meanwhile, it is handed the question and keeps going until
 * it has dealt with it. Anything else waits for the next prompt. `stop_hook_active` means this already happened in
 * this turn, and Claude Code also ends a turn that is held open too many times.
 */
async function stop(event: { session_id: string; stop_hook_active?: boolean }): Promise<void> {
  if (event.stop_hook_active) return;
  const mine = cursor(event.session_id);
  const news = await mine.news();
  if (!news || !asksSomething(news)) return;
  mine.handed(news);
  process.stdout.write(JSON.stringify({ decision: "block", reason: stopText(news) }));
}

try {
  const event = JSON.parse(readFileSync(0, "utf8"));
  // Relay's own background run (desktop/standIn.ts) is handed its question directly.
  if (!process.env.RELAY_STAND_IN) await ({ edit, prompt, stop }[process.argv[2]!] ?? prompt)(event);
} catch { /* the hub is away, or the event is not one this understands */ }
