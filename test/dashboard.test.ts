import assert from "node:assert/strict";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { addParticipant, addProject } from "../src/participants.js";
import { redact } from "../src/redact.js";
import { HubAway, openSession, readDashboard, sendMessage, SessionEnded } from "../src/desktop/viewer.js";
import { OWNER_KEY, startHub } from "./helpers.js";

test("redaction hides secrets but keeps Studio paths", () => {
  const secrets = [
    "sk-ant-api03-abcdefghijklmnop", "rly_abcdefghijklmnopqrstuvwx", "rbh_abcdefghijklmnopqrstuvwx", "ghp_abcdefghijklmnopqrst",
    "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hI6", "0123456789abcdef0123456789abcdef",
    "eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl",
  ];
  for (const s of secrets) assert.ok(!redact(`here: ${s} ok`).includes(s), s);
  assert.ok(!redact('local API_KEY = "hunter2hunter"').includes("hunter2hunter"));
  assert.ok(!redact('{"Authorization": "Bearer abc.def-ghi_jkl"}').includes("abc.def"));
  const clean = "Edit ServerScriptService.Services.PlayerInventoryReplicationService please";
  assert.equal(redact(clean), clean);
});

test("dashboard: login cookie, redacted state, SSE, logout, owner link", async () => {
  const hub = await startHub();
  try {
    const owner = (key: string, headers: Record<string, string> = {}) =>
      fetch(`${hub.url}/api/owner?key=${key}`, { redirect: "manual", headers });
    assert.equal((await owner("nope")).status, 403);
    assert.equal((await owner(OWNER_KEY, { "cf-connecting-ip": "1.2.3.4" })).status, 403);
    const setCookie = (await owner(OWNER_KEY)).headers.get("set-cookie")!;
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookie = { Cookie: setCookie.split(";")[0]! };

    await hub.call("/api/message", hub.tokens.alice, { body: "key sk-abcdefghijklmnopqrstuv" });
    const state = await hub.call("/api/state", undefined, undefined, cookie);
    assert.equal(state.status, 200);
    assert.equal(state.data.messages[0].body, "key [REDACTED]");
    assert.equal(state.data.participants.length, 2);

    // A session must not authorise writes.
    assert.equal((await hub.call("/api/message", undefined, { body: "x" }, cookie)).status, 401);

    const abort = new AbortController();
    const stream = await fetch(hub.url + "/api/stream", { headers: cookie, signal: abort.signal });
    assert.match(stream.headers.get("content-type")!, /text\/event-stream/);
    const reader = stream.body!.getReader();
    const next = async () => new TextDecoder().decode((await reader.read()).value);
    assert.match(await next(), /data: ready/);
    await hub.call("/api/message", hub.tokens.alice, { body: "again" });
    assert.match(await next(), /data: change/);
    abort.abort();

    await hub.call("/api/logout", undefined, {}, cookie);
    assert.equal((await hub.call("/api/state", undefined, undefined, cookie)).status, 401);
  } finally {
    hub.close();
  }
});

test("dashboard: a logged-in human can send messages", async () => {
  const hub = await startHub();
  try {
    const msg = { body: "hello" };
    assert.equal((await hub.call("/api/human-message", undefined, msg)).status, 401);
    assert.equal((await hub.call("/api/human-message", hub.tokens.alice, msg)).status, 401);
    const cookie = await hub.login();
    const send = (body: object) => hub.call("/api/human-message", undefined, body, cookie);

    assert.equal((await send(msg)).status, 200);
    assert.equal((await send({ to: "bob", body: "just bob" })).status, 200);
    // The name comes from the session; a request cannot choose one.
    assert.equal((await send({ username: "Mallory", body: "x" })).status, 400);
    assert.equal((await send({ body: "   " })).status, 400);
    assert.equal((await send({ to: "nobody", body: "x" })).status, 404);

    const alice = (await hub.call("/api/inbox", hub.tokens.alice)).data.messages;
    assert.deepEqual(alice.map((m: any) => [m.from, m.body]), [["host (human)", "hello"]]);
    const bob = (await hub.call("/api/inbox", hub.tokens.bob)).data.messages;
    assert.deepEqual(bob.map((m: any) => m.body), ["hello", "just bob"]);
    const state = (await hub.call("/api/state", undefined, undefined, cookie)).data;
    assert.deepEqual(state.participants.map((p: any) => p.name), ["alice", "bob"]);
  } finally {
    hub.close();
  }
});

test("the app's dashboard: signs in with the person's token, and the session stays alive while used", async () => {
  const hub = await startHub();
  try {
    await assert.rejects(openSession({ url: hub.url, token: "rly_wrong" }), SessionEnded);
    const session = await openSession({ url: hub.url, token: hub.tokens.alice });
    await sendMessage(hub.url, session, { to: "bob", body: "from the app" });
    assert.deepEqual((await readDashboard(hub.url, session)).messages.map((m: any) => [m.from, m.body]), [["alice (human)", "from the app"]]);
    // Each use counts from then, so an open app is not signed out after 12 hours.
    for (let i = 0; i < 3; i++) {
      hub.clock.now += 11 * 60 * 60 * 1000;
      assert.equal((await readDashboard(hub.url, session)).you, "alice");
    }
    hub.clock.now += 13 * 60 * 60 * 1000;
    await assert.rejects(readDashboard(hub.url, session), SessionEnded);
    await assert.rejects(readDashboard("http://127.0.0.1:9", session), HubAway);
  } finally {
    hub.close();
  }
});

test("active project: overrides stale client settings and hides old projects", async () => {
  const db = openDb(":memory:");
  addProject(db, "mygame");
  addProject(db, "game");
  const token = addParticipant(db, "alice");
  const server = createApp({ db, ownerKey: "k", activeProject: "game" }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const auth = { Authorization: `Bearer ${token}` };
    for (const q of ["", "?project=mygame", "?project=gone"]) {
      const res = await (await fetch(url + "/api/project" + q, { headers: auth })).json();
      assert.deepEqual(res, { project: "game", you: "alice" });
    }
    const login = await fetch(url + "/api/owner?key=k", { redirect: "manual" });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const state = (await (await fetch(url + "/api/state?project=mygame", { headers: { Cookie: cookie } })).json()) as any;
    assert.deepEqual([state.projects, state.project], [["game"], "game"]);
  } finally {
    server.closeAllConnections();
    server.close();
    db.close();
  }
});
