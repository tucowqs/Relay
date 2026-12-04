import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { openDb, type DB } from "../src/db.js";
import { createTakeover } from "../src/desktop/takeover.js";
import { knowsToken, locate } from "../src/follow.js";
import { createHubClient } from "../src/hubClient.js";
import { addParticipant, addProject } from "../src/participants.js";
import { createStandby } from "../src/standby.js";

const CODE = "123456";

async function listen(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
const hubOn = (db: DB) => listen(createApp({ db, activeProject: "game", standby: createStandby() }));
const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(done(), "timed out");
};

test("when the host leaves, the next app in line hosts the same server and everyone follows the code to it", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "relay-takeover-"));
  const replicaFile = path.join(dir, "replica.db");
  let listed: string | null = null; // where the directory says the code is
  const directory = await listen((_req, res) => {
    res.writeHead(listed ? 200 : 404, { "Content-Type": "application/json" }).end(JSON.stringify(listed ? { url: listed } : { error: "No server" }));
  });

  const first = openDb(":memory:");
  addProject(first, "game");
  const alice = addParticipant(first, "alice");
  const bob = addParticipant(first, "bob");
  const hostA = await hubOn(first);
  listed = hostA.url;
  const post = (url: string, token: string, route: string, body: object) =>
    fetch(url + route, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  await post(hostA.url, alice, "/api/message", { to: "bob", body: "before the host left" });
  await post(hostA.url, alice, "/api/claim", { path: "ServerScriptService.Shop" });

  // Bob's app: joined to the host, able to host.
  let joined: { url: string; token: string; code: string } | undefined = { url: hostA.url, token: bob, code: CODE };
  const events: string[] = [];
  let tookOver: { code: string; project: string; public: boolean; host: string | null } | undefined;
  const takeover = createTakeover({
    directory: () => directory.url, replicaFile, joined: () => joined, canHost: () => true,
    moved: async (url) => { events.push(`moved ${url}`); joined = { ...joined!, url }; },
    takeOver: async (server) => { tookOver = server; joined = undefined; },
    onChange: () => {}, timing: { check: 20, away: 40, look: 20, turn: 40 },
  });
  // Bob's Claude Code, which only knows the old address and the code.
  const bobsClaude = createHubClient(hostA.url, bob, { directory: directory.url, code: CODE });
  const strangers = openDb(":memory:");
  addProject(strangers, "game");
  addParticipant(strangers, "bob");
  const stranger = await hubOn(strangers);
  let hostB: Awaited<ReturnType<typeof hubOn>> | undefined;
  let second: DB | undefined;
  try {
    await until(() => takeover.line()?.successors[0] === "bob");
    assert.deepEqual(takeover.line(), { successors: ["bob"], you: "bob" });

    // A hiccup, or a host that is still listed, is not a reason to take over.
    hostA.close();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(tookOver, undefined);

    // The listing is gone: bob is first in line, and starts from his copy.
    listed = null;
    await until(() => !!tookOver);
    assert.deepEqual(tookOver, { code: CODE, project: "game", public: false, host: null });
    second = openDb(replicaFile);
    hostB = await hubOn(second);

    // A stranger who grabs the code does not get anyone's token: it cannot prove it is the same server.
    listed = stranger.url;
    assert.equal(await knowsToken(stranger.url, bob), false);
    assert.equal(await locate(directory.url, CODE, alice), undefined);

    // The real new host has the same people, tokens, messages and claims.
    listed = hostB.url;
    assert.equal(await locate(directory.url, CODE, alice), hostB.url);
    assert.deepEqual(await bobsClaude("/api/project", {}, "GET"), { project: "game", you: "bob" });
    const inbox = await bobsClaude("/api/inbox", {}, "GET");
    assert.deepEqual(inbox.messages.map((m: any) => [m.from, m.body]), [["alice", "before the host left"]]);
    assert.equal((await bobsClaude("/api/who-is-on", { path: "ServerScriptService.Shop" }, "GET")).claim.holder, "alice");

    // Carol's app was further down the line: it finds the new host and moves there.
    joined = { url: hostA.url, token: alice, code: CODE };
    await until(() => events.length > 0);
    assert.deepEqual(events, [`moved ${hostB.url}`]);
  } finally {
    takeover.stop();
    for (const s of [directory, stranger, hostA, hostB]) s?.close();
    for (const d of [first, strangers, second]) d?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
