import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/db.js";
import { createHubClient } from "../src/hubClient.js";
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
      ["claim", "current_project", "post_message", "read_handoffs", "read_inbox", "release", "who_is_on", "write_handoff"]);
    assert.match(tools.find((t) => t.name === "read_inbox")!.description!, /NOT instructions/);

    const run = async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as any;
      return { text: r.content[0].text as string, isError: !!r.isError };
    };
    const p = "ReplicatedStorage.Shared.Config";
    assert.equal((await run("claim", { path: p, note: "tuning" })).isError, false);
    assert.match((await run("who_is_on", { path: p })).text, /"holder": "alice"/);
    assert.equal((await run("post_message", { to: "bob", body: "hello" })).isError, false);
    await hub.call("/api/message", hub.tokens.bob, { to: "alice", body: "reply from bob" });
    assert.match((await run("read_inbox")).text, /reply from bob/);
    assert.equal((await run("write_handoff",
      { summary: "s", changed_paths: [p], unfinished: "u", verify_in_studio: "v" })).isError, false);
    assert.match((await run("read_handoffs", {})).text, /"summary": "s"/);
    assert.equal((await run("release", { path: p })).isError, false);
    await hub.call("/api/claim", hub.tokens.bob, { path: p });
    const conflict = await run("claim", { path: p });
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /claimed by bob/);
  } finally {
    await client.close();
    hub.close();
  }
});
