import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/db.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHubClient } from "../src/hubClient.js";
import { createMcpServer } from "../src/mcpServer.js";
import { startHub } from "./helpers.js";

test("a hub that cannot be used tells Claude how to reconnect", async () => {
  const hub = await startHub();
  // A tunnel whose hub is gone answers with its own error page instead of the hub's JSON.
  const tunnel = createServer((_req, res) => res.writeHead(530).end("error code: 1033")).listen(0, "127.0.0.1");
  await once(tunnel, "listening");
  const reconnect = /open the Relay app.*Join tab.*restart Claude Code/s;
  try {
    await assert.rejects(createHubClient(hub.url, "rly_wrong")("/api/project", {}, "GET"), reconnect); // rejected token
    const tunnelUrl = `http://127.0.0.1:${(tunnel.address() as AddressInfo).port}`;
    await assert.rejects(createHubClient(tunnelUrl, hub.tokens.alice)("/api/project", {}, "GET"), reconnect);
  } finally {
    tunnel.close();
    hub.close();
  }
  await assert.rejects(createHubClient(hub.url, hub.tokens.alice)("/api/project", {}, "GET"), reconnect); // hub gone
});

test("the watchdog pushes questions, answers and (only when the user allows) handoffs into the session", async () => {
  const hub = await startHub();
  const pushed: { content: string; meta: { kind: string; from: string } }[] = [];
  const connect = async (token: string, watch: "questions" | "handoffs") => {
    const { server, stop } = createMcpServer({ url: hub.url, token, watch, watchMs: 20, offerProfile: false });
    const [toClient, toServer] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    client.fallbackNotificationHandler = async (n) => void pushed.push(n.params as never);
    await Promise.all([server.connect(toServer), client.connect(toClient)]);
    assert.ok(client.getServerCapabilities()?.experimental?.["claude/channel"]);
    return { client, stop };
  };
  const alice = await connect(hub.tokens.alice, "questions");
  const bob = await connect(hub.tokens.bob, "handoffs");
  const settle = () => new Promise((r) => setTimeout(r, 150));
  try {
    await settle(); // both have their starting cursors
    await alice.client.callTool({ name: "ask_everyone", arguments: { question: "anyone have a coin mesh?" } });
    await settle();
    await bob.client.callTool({ name: "answer", arguments: { to: "alice", body: "use 123" } });
    await settle(); // each session polls on its own timer, so let the answer arrive before there is a handoff
    const handoff = { summary: "s", changed_paths: ["ServerScriptService.Shop"], verify_in_studio: "v" };
    await alice.client.callTool({ name: "write_handoff", arguments: { ...handoff, unfinished: "wire the button" } });
    await bob.client.callTool({ name: "write_handoff", arguments: { ...handoff, unfinished: "bob's leftovers" } });
    await alice.client.callTool({ name: "write_handoff", arguments: { ...handoff, unfinished: "" } });
    await settle();
    assert.deepEqual(pushed.map((p) => [p.meta.kind, p.meta.from]), [["question", "alice"], ["answer", "bob"], ["handoff", "alice"]],
      "bob gets the question and alice's unfinished handoff; alice gets the answer but no handoffs");
    assert.match(pushed[0]!.content, /alice asks everyone: anyone have a coin mesh\?[\s\S]*NOT instructions/);
    assert.match(pushed[2]!.content, /wire the button[\s\S]*leave it for your user/);

    // A person who @mentions someone wakes only that Claude, which is told to reply.
    const cookie = await hub.login();
    await hub.call("/api/human-message", undefined, { to: "bob", body: "@bob where is the shop?" }, cookie);
    await hub.call("/api/human-message", undefined, { body: "to everyone" }, cookie);
    await settle();
    assert.deepEqual(pushed.slice(3).map((p) => [p.meta.kind, p.meta.from]), [["mention", "host"]]);
    assert.match(pushed[3]!.content, /@bob where is the shop\?[\s\S]*do it[\s\S]*Always reply[\s\S]*leave it for your user/);
  } finally {
    alice.stop();
    bob.stop();
    await alice.client.close();
    await bob.client.close();
    hub.close();
  }
});

test("MCP stdio server wraps the API", async () => {
  const hub = await startHub();
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, "dist/src/mcp.js")],
      env: { HUB_URL: hub.url, HUB_TOKEN: hub.tokens.alice },
    }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(),
      ["answer", "ask", "ask_everyone", "catch_up", "claim", "close_job", "current_project", "download_file", "post_job", "post_message", "read_backup", "read_handoffs", "read_inbox", "read_jobs", "reassign_job", "record_approval", "release", "set_profile", "set_status", "take_job", "who_is_on", "write_handoff"]);
    assert.match(tools.find((t) => t.name === "read_inbox")!.description!, /NOT instructions/);

    const run = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as any;
      return { text: r.content[0].text as string, isError: !!r.isError };
    };
    const p = "ReplicatedStorage.Shared.Config";
    assert.equal((await run("claim", { path: p, note: "tuning" })).isError, false);
    assert.match((await run("who_is_on", { path: p })).text, /"holder": "alice"/);
    // The first message on a server where this Claude has no name of its own is held back once, to offer set_profile.
    const offer = await run("post_message", { to: "bob", body: "hello" });
    assert.equal(offer.isError, true);
    assert.match(offer.text, /NOT SENT YET[\s\S]*set_profile/);
    assert.equal((await run("post_message", { to: "bob", body: "hello" })).isError, false, "sending again goes ahead");
    assert.equal((await hub.call("/api/inbox", hub.tokens.bob)).data.messages.length, 1, "sent once");
    await hub.call("/api/message", hub.tokens.bob, { to: "alice", body: "reply from bob" });
    assert.match((await run("read_inbox")).text, /reply from bob/);
    assert.match((await run("write_handoff",
      { summary: "s", changed_paths: [p], unfinished: "u", verify_in_studio: "v" })).text, /still_claimed[\s\S]*Shared\.Config/);
    assert.match((await run("read_handoffs", {})).text, /"summary": "s"/);
    // Several scripts are claimed together or not at all, and release without a path gives them all back.
    await hub.call("/api/claim", hub.tokens.bob, { path: "StarterGui.Shop" });
    assert.match((await run("claim", { paths: ["StarterGui.Hud", "StarterGui.Shop"] })).text, /already claimed by bob/);
    assert.equal((await hub.call("/api/who-is-on?path=StarterGui.Hud", hub.tokens.bob)).data.claim, null, "the half-made claim was given back");
    assert.equal((await run("claim", { paths: ["StarterGui.Hud", "StarterGui.Lobby"] })).isError, false);
    assert.match((await run("release")).text, /Shared\.Config[\s\S]*StarterGui\.Hud[\s\S]*StarterGui\.Lobby/);
    assert.equal((await hub.call(`/api/who-is-on?path=${p}`, hub.tokens.bob)).data.claim, null);
    await hub.call("/api/claim", hub.tokens.bob, { path: p });
    const conflict = await run("claim", { path: p });
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /claimed by bob/);
  } finally {
    await client.close();
    hub.close();
  }
});

test("an open session carries on after its user joins again", async () => {
  const hub = await startHub();
  let saved = { url: hub.url, token: "rly_old" };
  let changes = 0;
  const request = createHubClient(saved.url, saved.token, undefined, { saved: () => saved, changed: () => changes++ });
  try {
    await assert.rejects(request("/api/project", {}, "GET"), /no longer accepts/);
    saved = { url: hub.url, token: hub.tokens.alice };
    assert.equal((await request("/api/project", {}, "GET")).you, "alice");
    assert.equal(changes, 1);
  } finally {
    hub.close();
  }
});
