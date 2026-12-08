import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { safeName } from "../src/fileNames.js";
import { createMcpServer } from "../src/mcpServer.js";
import { addParticipant } from "../src/participants.js";
import { startHub } from "./helpers.js";

test("a Claude attaches a file that only the recipient (and the dashboard) can download", async () => {
  const hub = await startHub();
  const eve = addParticipant(hub.db, "eve", hub.clock.now);
  const dir = mkdtempSync(path.join(os.tmpdir(), "relay-test-"));
  const clients: Client[] = [];
  const connect = async (token: string) => {
    const { server } = createMcpServer({ url: hub.url, token, watch: "off", offerProfile: false, downloads: path.join(dir, "in") });
    const [toClient, toServer] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "1" });
    await Promise.all([server.connect(toServer), client.connect(toClient)]);
    clients.push(client);
    return async (name: string, args: Record<string, unknown> = {}) => {
      const r = (await client.callTool({ name, arguments: args })) as any;
      return { text: r.content[0].text as string, isError: !!r.isError };
    };
  };
  try {
    const alice = await connect(hub.tokens.alice);
    const bob = await connect(hub.tokens.bob);
    const source = path.join(dir, "model.rbxm");
    const bytes = Buffer.from([0, 1, 2, 255]);
    writeFileSync(source, bytes);
    assert.equal((await alice("post_message", { to: "bob", body: "here", file: source })).isError, false);
    const inbox = (await bob("read_inbox")).text;
    assert.match(inbox, /"name": "model\.rbxm"/);
    const id = /"id": "([0-9a-f]{24})"/.exec(inbox)![1]!;
    const saved = await bob("download_file", { file_id: id });
    assert.equal(saved.isError, false, saved.text);
    assert.deepEqual(readFileSync(path.join(dir, "in", id, "model.rbxm")), bytes);

    assert.equal((await hub.call(`/api/file/${id}`, eve)).status, 404, "not eve's message");
    const page = await fetch(`${hub.url}/api/file/${id}`, { headers: await hub.login() });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-disposition")!, /^attachment/);
    assert.equal((await fetch(`${hub.url}/api/file/${id}`)).status, 401);
    // Someone else's file cannot be re-attached, and strangers cannot upload.
    assert.equal((await hub.call("/api/message", eve, { body: "x", file_id: id })).status, 404);
    assert.equal((await fetch(`${hub.url}/api/upload?name=a`, { method: "POST", body: "x" })).status, 401);

    writeFileSync(path.join(dir, ".env"), "KEY=1");
    assert.match((await alice("post_message", { body: "x", file: path.join(dir, ".env") })).text, /secrets/);
  } finally {
    for (const c of clients) await c.close();
    hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("file names cannot leave their folder", () => {
  assert.equal(safeName("..\\..\\evil.txt"), "evil.txt");
  assert.equal(safeName("../.."), "file");
  assert.equal(safeName("CON.txt"), "_CON.txt");
  assert.equal(safeName("a:b?.zip. "), "a_b_.zip");
});
