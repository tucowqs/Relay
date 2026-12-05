import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT } from "../db.js";
import { EDIT_TOOLS } from "../editGuard.js";

/**
 * Adds Relay's three hooks to Claude Code's user settings, and takes them out again. They run guard.js on this app's
 * own executable. Everything else in the settings file is left exactly as it is.
 */
const settingsFile = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json");
const SCRIPT = path.join("dist", "src", "guard.js");

type Group = { matcher?: string; hooks?: { command?: string }[] };
type Settings = { hooks?: Record<string, Group[]> } & Record<string, unknown>;

function read(file: string): Settings {
  if (!existsSync(file)) return {};
  const settings = JSON.parse(readFileSync(file, "utf8")); // a file Claude Code cannot read either is not ours to rewrite
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) throw new Error("Not a settings object");
  return settings;
}

function write(file: string, settings: Settings): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.relay-tmp`, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(`${file}.relay-tmp`, file); // never leaves half a file behind
}

const isOurs = (group: Group) => !!group.hooks?.some((h) => h.command?.includes(SCRIPT));

/** The settings without Relay's hooks, and whether there were any. */
function without(settings: Settings): boolean {
  let found = false;
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((g) => !isOurs(g));
    found ||= kept.length !== groups.length;
    if (kept.length) settings.hooks![event] = kept;
    else delete settings.hooks![event];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  return found;
}

export function installHooks(execPath: string, file = settingsFile()): void {
  const settings = read(file);
  without(settings);
  // The app's executable runs a script only with this variable set, and a hook has no field for it, so a shell sets it.
  const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const run = (mode: string) => ({
    type: "command", shell: "powershell", timeout: 10,
    command: `$env:ELECTRON_RUN_AS_NODE='1'; & ${quote(execPath)} ${quote(path.join(ROOT, SCRIPT))} ${mode}`,
  });
  settings.hooks ??= {};
  (settings.hooks.PreToolUse ??= []).push({ matcher: EDIT_TOOLS, hooks: [run("edit")] });
  (settings.hooks.UserPromptSubmit ??= []).push({ hooks: [run("prompt")] });
  (settings.hooks.Stop ??= []).push({ hooks: [run("stop")] });
  write(file, settings);
}

export function removeHooks(file = settingsFile()): void {
  const settings = read(file);
  if (without(settings)) write(file, settings);
}
