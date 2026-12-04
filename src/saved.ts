import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Saved } from "./hubClient.js";

/**
 * The connection the Relay app last saved in Claude Code's user settings. A running session was started with an older
 * copy of it if its user has left and joined again since.
 */
export function savedConnection(dir = process.env.CLAUDE_CONFIG_DIR || os.homedir()): Saved | undefined {
  try {
    const env = JSON.parse(readFileSync(path.join(dir, ".claude.json"), "utf8")).mcpServers.relay.env;
    const { HUB_URL: url, HUB_TOKEN: token, HUB_CODE: code, HUB_DIRECTORY: directory } = env;
    if (typeof url !== "string" || typeof token !== "string") return undefined;
    return { url, token, follow: code && directory ? { code, directory } : undefined };
  } catch {
    return undefined; // not there, or being rewritten
  }
}
