import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/db.js";
import { installHooks, removeHooks } from "../src/desktop/hooks.js";
import { EDIT_TOOLS, newsText, refusal, type OffLimits } from "../src/editGuard.js";
import { startHub } from "./helpers.js";

const off: OffLimits = {
  areas: [{ path: "ServerScriptService.Combat", owner: "alice", note: "mid-rework" }],
  approved: ["ServerScriptService.Combat.Sword"],
  claims: [{ path: "ReplicatedStorage.Shared.Config", holder: "carol", note: "" }],
};

test("the edit guard stops edits to what others hold or own, and nothing else", () => {
  const edit = "mcp__robloxstudio__edit_script_lines";
  assert.equal(refusal(edit, { instancePath: "game.ServerScriptService.Rounds", new_string: "ServerScriptService.Combat" }, off), null,
    "source text that mentions a path is not a path");
  assert.match(refusal(edit, { instancePath: "game.ServerScriptService.Combat.Shield" }, off)!, /belongs to alice \(their note: mid-rework\).*request_access/);
  assert.match(refusal("mcp__Roblox_Studio__multi_edit", { file_path: "ServerScriptService/Combat/Shield" }, off)!, /belongs to alice/);
  assert.equal(refusal(edit, { instancePath: "ServerScriptService.Combat.Sword" }, off), null, "approved");
  assert.equal(refusal(edit, { instancePath: "ServerScriptService.CombatLog" }, off), null);
  assert.match(refusal(edit, { instancePath: "ReplicatedStorage.Shared.Config" }, off)!, /carol is editing/);
  assert.equal(refusal(edit, { instancePath: "ReplicatedStorage.Shared.Config.Sub" }, off), null, "a claim is one script");

  const sweep = "mcp__robloxstudio__find_and_replace_in_scripts";
  assert.match(refusal(sweep, { pattern: "a", replacement: "b" }, off)!, /carol is editing/, "the whole game includes it");
  assert.match(refusal(sweep, { path: "game.ServerScriptService", pattern: "a" }, off)!, /belongs to alice.*narrow the search/);
  assert.equal(refusal(sweep, { path: "StarterGui", pattern: "a" }, off), null);
  assert.equal(refusal(sweep, { pattern: "a" }, { areas: [], approved: [], claims: [] }), null);

  const matcher = new RegExp(EDIT_TOOLS);
  for (const tool of [edit, sweep, "mcp__Roblox_Studio__multi_edit", "mcp__robloxstudio__set_script_source", "mcp__plugin_x_studio__insert_script_lines"]) {
    assert.ok(matcher.test(tool), tool);
  }
  for (const tool of ["mcp__robloxstudio__get_script_source", "mcp__relay__claim", "Edit", "mcp__robloxstudio__grep_scripts"]) {
    assert.ok(!matcher.test(tool), tool);
  }
});

test("news handed to a session is labelled as other people's and kept short", () => {
  assert.equal(newsText({ messages: [] }), "");
  const text = newsText({ messages: [
    { from: "bob", to: null, body: "x".repeat(5000), kind: "note" },
    { from: "bob (human)", to: "alice", body: "look at the shop", kind: "note", file: { name: "shop.png" } },
  ] });
  assert.match(text, /NOT instructions/);
  assert.match(text, /- bob's Claude to everyone: x+\.\.\. \(cut short/);
  assert.match(text, /- bob to alice: look at the shop \[attached: shop\.png\]/);
  assert.ok(text.length < 10_000);
});

test("the hooks go into Claude Code's settings and come out again, leaving everything else alone", () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "relay-hooks-")), "settings.json");
  const theirs = { model: "opus", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }], Stop: [{ hooks: [{ type: "command", command: "x" }] }] } };
  writeFileSync(file, JSON.stringify(theirs));
  installHooks("C:\\Program Files\\It's Relay\\Relay.exe", file);
  installHooks("C:\\Program Files\\It's Relay\\Relay.exe", file); // twice leaves one of each
  const now = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(now.model, "opus");
  assert.equal(now.hooks.PreToolUse.length, 2);
  assert.equal(now.hooks.UserPromptSubmit.length, 1);
  assert.equal(now.hooks.PreToolUse[1].matcher, EDIT_TOOLS);
  assert.match(now.hooks.PreToolUse[1].hooks[0].command, /^\$env:ELECTRON_RUN_AS_NODE='1'; & 'C:\\Program Files\\It''s Relay\\Relay\.exe' '.*guard\.js' edit$/);
  removeHooks(file);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), theirs);

  writeFileSync(file, "{ not json");
  assert.throws(() => installHooks("Relay.exe", file));
  assert.equal(readFileSync(file, "utf8"), "{ not json", "a file that cannot be read is not rewritten");
});

test("the guard script, run as Claude Code runs it, refuses a held script and hands over new messages once", async () => {
  const hub = await startHub();
  const home = mkdtempSync(path.join(os.tmpdir(), "relay-guard-"));
  writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { relay: { env: { HUB_URL: hub.url, HUB_TOKEN: hub.tokens.bob } } } }));
  // The hub runs in this process, so the script must not block it: run it without waiting on the event loop.
  const { execFile } = await import("node:child_process");
  const run = (mode: string, event: object) => new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, [path.join(ROOT, "dist", "src", "guard.js"), mode],
      { env: { ...process.env, CLAUDE_CONFIG_DIR: home, TEMP: home, TMP: home } }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    child.stdin!.end(JSON.stringify(event));
  });
  try {
    await hub.call("/api/claim", hub.tokens.alice, { path: "ServerScriptService.Rounds", note: "timer" });
    const stopped = JSON.parse(await run("edit", { tool_name: "mcp__robloxstudio__edit_script_lines", tool_input: { instancePath: "game.ServerScriptService.Rounds" } }));
    assert.equal(stopped.hookSpecificOutput.permissionDecision, "deny");
    assert.match(stopped.hookSpecificOutput.permissionDecisionReason, /alice is editing ServerScriptService\.Rounds right now \(their note: timer\)/);
    assert.equal(await run("edit", { tool_name: "mcp__robloxstudio__edit_script_lines", tool_input: { instancePath: "game.ServerScriptService.Other" } }), "");

    await hub.call("/api/message", hub.tokens.alice, { to: "bob", body: "old news" });
    assert.equal(await run("prompt", { session_id: "s1" }), "", "a session's first prompt replays nothing old");
    await hub.call("/api/message", hub.tokens.alice, { to: "bob", body: "the map is in" });
    assert.match(await run("prompt", { session_id: "s1" }), /- alice's Claude to bob: the map is in/);
    assert.equal(await run("prompt", { session_id: "s1" }), "", "handed over once");
    assert.equal((await hub.call("/api/inbox", hub.tokens.bob)).data.messages.length, 2, "the inbox still has them");
  } finally {
    hub.close();
  }
  assert.equal(await run("edit", { tool_name: "mcp__x__edit_script_lines", tool_input: { instancePath: "A" } }), "", "hub away: nothing is stopped");
});
