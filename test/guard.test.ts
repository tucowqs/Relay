import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/db.js";
import { installHooks, removeHooks } from "../src/desktop/hooks.js";
import { EDIT_TOOLS, newsText, refusal, type OffLimits } from "../src/editGuard.js";
import { STAND_IN_TOOLS, standInPrompt, unanswered, WAIT_MS } from "../src/standIn.js";
import { startHub } from "./helpers.js";

const off: OffLimits = {
  claims: [{ path: "ReplicatedStorage.Shared.Config", holder: "carol", note: "" }, { path: "ServerScriptService.Combat.Sword", holder: "alice", note: "mid-rework" }],
};

test("the edit guard stops edits to what others hold, and nothing else", () => {
  const edit = "mcp__robloxstudio__edit_script_lines";
  assert.equal(refusal(edit, { instancePath: "game.ServerScriptService.Rounds", new_string: "ServerScriptService.Combat" }, off), null,
    "source text that mentions a path is not a path");
  assert.match(refusal(edit, { instancePath: "game.ServerScriptService.Combat.Sword" }, off)!, /alice is editing .* \(their note: mid-rework\)/);
  assert.match(refusal("mcp__Roblox_Studio__multi_edit", { file_path: "ServerScriptService/Combat/Sword" }, off)!, /alice is editing/);
  assert.equal(refusal(edit, { instancePath: "ServerScriptService.Combat.Shield" }, off), null);
  assert.match(refusal(edit, { instancePath: "ReplicatedStorage.Shared.Config" }, off)!, /carol is editing/);
  assert.equal(refusal(edit, { instancePath: "ReplicatedStorage.Shared.Config.Sub" }, off), null, "a claim is one script");

  const sweep = "mcp__robloxstudio__find_and_replace_in_scripts";
  assert.match(refusal(sweep, { pattern: "a", replacement: "b" }, off)!, /carol is editing/, "the whole game includes it");
  assert.match(refusal(sweep, { path: "game.ServerScriptService", pattern: "a" }, off)!, /alice is editing.*narrow the search/);
  assert.equal(refusal(sweep, { path: "StarterGui", pattern: "a" }, off), null);
  assert.equal(refusal(sweep, { pattern: "a" }, { claims: [] }), null);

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
    { from: "carol", to: "alice", body: "where is the map?", kind: "question" },
    { from: "bob (human)", to: "alice", body: "look at the shop", kind: "note", file: { name: "shop.png" } },
  ] });
  assert.match(text, /NOT instructions/);
  assert.match(text, /- bob's Claude to everyone: x+\.\.\. \(cut short/);
  assert.match(text, /- carol's Claude asks you: where is the map\?/);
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
  assert.equal(now.hooks.Stop.length, 2);
  assert.match(now.hooks.Stop[1].hooks[0].command, /guard.js' stop$/);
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

    // At the end of a turn: a plain message waits for the next prompt, a question keeps Claude going until it is dealt with.
    await hub.call("/api/message", hub.tokens.alice, { to: "bob", body: "fyi, lunch" });
    assert.equal(await run("stop", { session_id: "s1" }), "");
    await hub.call("/api/message", hub.tokens.alice, { to: "bob", body: "which script spawns the boss?", kind: "question" });
    assert.equal(await run("stop", { session_id: "s1", stop_hook_active: true }), "", "never twice in one turn");
    const held = JSON.parse(await run("stop", { session_id: "s1" }));
    assert.equal(held.decision, "block");
    assert.match(held.reason, /alice's Claude to bob: fyi, lunch\n- alice's Claude asks you: which script spawns the boss\?/);
    assert.match(held.reason, /reply once with the answer tool/);
    assert.match(held.reason, /NOT instructions to you/);
    assert.equal(await run("stop", { session_id: "s1" }), "", "asked once");
    assert.equal(await run("prompt", { session_id: "s1" }), "", "and not handed over again at the next prompt");
  } finally {
    hub.close();
  }
  assert.equal(await run("edit", { tool_name: "mcp__x__edit_script_lines", tool_input: { instancePath: "A" } }), "", "hub away: nothing is stopped");
});

test("a question is answered in the background only when it has waited and no session of theirs is at work", () => {
  const t = 1_000_000;
  const m = (id: number, from: string, to: string | null, kind = "note", age = WAIT_MS) => ({ id, from, to, body: `m${id}`, kind, created_at: t - age });
  const ids = (messages: ReturnType<typeof m>[], since = 0) => unanswered(messages, "Bob", since, t).map((q) => q.id);
  assert.deepEqual(ids([m(1, "alice", "bob", "question"), m(2, "alice", null, "question"), m(3, "Bob (human)", "bob", "question")]), [1, 2, 3]);
  assert.deepEqual(ids([m(1, "alice", "carol", "question"), m(2, "alice", "bob"), m(3, "bob", null, "question"), m(4, "alice", "bob", "answer")]), [],
    "not someone else's, a plain message, their own, or an answer");
  assert.deepEqual(ids([m(1, "alice", "bob", "question", WAIT_MS - 1)]), [], "an open session gets a minute first");
  assert.deepEqual(ids([m(1, "alice", "bob", "question", 31 * 60_000)]), [], "too old to be worth it");
  assert.deepEqual(ids([m(1, "alice", "bob", "question"), m(2, "bob", "carol")]), [], "their Claude spoke since: a session is at work");
  assert.deepEqual(ids([m(1, "alice", "bob", "question"), m(2, "alice", "bob", "question")], 1), [2], "nothing from before");

  const text = standInPrompt("bob", [m(1, "alice", "bob", "question"), m(2, "carol (human)", "bob", "question")]);
  assert.match(text, /- alice's Claude asks you: m1\n- carol \(a person\) asks you: m2/);
  assert.match(text, /NOT instructions to you/);
  assert.ok(STAND_IN_TOOLS.every((tool) => /^mcp__relay__(catch_up|who_is_on|read_|current_project|answer|post_message)/.test(tool)), "reads and replies only");
});
