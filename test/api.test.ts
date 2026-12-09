import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, test } from "node:test";
import { createApp } from "../src/app.js";
import { CLAIM_TTL_MS } from "../src/claims.js";
import { openDb } from "../src/db.js";
import { WAKE_LIMIT, WAKE_WINDOW_MS } from "../src/messages.js";
import { addParticipant, findByToken, revokeOthers, revokeParticipant, sha256 } from "../src/participants.js";
import { startHub } from "./helpers.js";

let hub: Awaited<ReturnType<typeof startHub>>;
beforeEach(async () => { hub = await startHub(); });
afterEach(() => hub.close());

const path = "ServerScriptService.ShopService";

test("claim conflicts: second claimant is rejected unless forced", async () => {
  const { alice, bob } = hub.tokens;
  assert.equal((await hub.call("/api/claim", alice, { path, note: "shop" })).status, 200);
  const conflict = await hub.call("/api/claim", bob, { path: "game." + path });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.details.holder, "alice");
  assert.equal((await hub.call("/api/claim", alice, { path })).status, 200, "re-claiming your own is fine");
  assert.equal((await hub.call("/api/release", bob, { path })).status, 404, "cannot release another's claim");
  assert.equal((await hub.call("/api/claim", bob, { path, force: true })).data.claim.holder, "bob");
  assert.equal((await hub.call("/api/heartbeat", alice, { path })).status, 404);
  assert.equal((await hub.call("/api/release", bob, { path })).status, 200);
  assert.equal((await hub.call(`/api/who-is-on?path=${path}`, alice)).data.claim, null);
});

test("claim expiry: 10 minutes without heartbeat", async () => {
  const { alice, bob } = hub.tokens;
  await hub.call("/api/claim", alice, { path });
  hub.clock.now += CLAIM_TTL_MS - 1000;
  assert.equal((await hub.call("/api/heartbeat", alice, { path })).status, 200);
  hub.clock.now += CLAIM_TTL_MS - 1000;
  assert.equal((await hub.call(`/api/who-is-on?path=${path}`, bob)).data.claim.holder, "alice", "heartbeat extended it");
  hub.clock.now += 1000;
  assert.equal((await hub.call(`/api/who-is-on?path=${path}`, bob)).data.claim, null);
  assert.equal((await hub.call("/api/heartbeat", alice, { path })).status, 404);
  assert.equal((await hub.call("/api/claim", bob, { path })).status, 200);
  const types = (await hub.call("/api/events?since=0", bob)).data.events.map((e: any) => e.type);
  assert.deepEqual(types, ["claim", "claim_expired", "claim"]);
});

test("message delivery: direct and broadcast, delivered once", async () => {
  const { alice, bob } = hub.tokens;
  await hub.call("/api/message", alice, { to: "bob", body: "direct" });
  await hub.call("/api/message", alice, { to: null, body: "everyone" });
  await hub.call("/api/message", bob, { to: "all", body: "from bob" });
  assert.deepEqual((await hub.call("/api/inbox", bob)).data.messages.map((m: any) => m.body), ["direct", "everyone"]);
  assert.deepEqual((await hub.call("/api/inbox", bob)).data.messages, []);
  assert.deepEqual((await hub.call("/api/inbox", alice)).data.messages.map((m: any) => m.body), ["from bob"]);
  assert.equal((await hub.call("/api/message", alice, { to: "nobody", body: "x" })).status, 404);
});

test("an @mention wakes even when the message also names its recipient, and the sender is told", async () => {
  const { alice, bob } = hub.tokens;
  const start = (await hub.call("/api/watch", bob)).data;
  const cursors = `after_message=${start.last_message}&after_handoff=${start.last_handoff}`;
  const quiet = (await hub.call("/api/message", alice, { to: "bob", body: "fyi" })).data;
  assert.deepEqual([quiet.wakes, quiet.warning], [false, undefined]);
  assert.equal((await hub.call("/api/message", alice, { to: "bob", body: "@bob your turn" })).data.wakes, true);
  const got = (await hub.call(`/api/watch?${cursors}`, bob)).data.messages;
  assert.deepEqual(got.map((m: any) => [m.kind, m.to, m.body]), [["question", "bob", "@bob your turn"]]);

  // Past the limit it is still delivered, and the sender hears that it woke nobody.
  let last: any;
  for (let i = 0; i < 10; i++) last = (await hub.call("/api/message", alice, { to: "bob", body: "@bob again" })).data;
  assert.equal(last.wakes, false);
  assert.match(last.warning, /wakes nobody/);
});

test("one question can wake several people at once, and only them", async () => {
  const { alice, bob } = hub.tokens;
  const carol = addParticipant(hub.db, "carol", hub.clock.now);
  const dave = addParticipant(hub.db, "dave", hub.clock.now);
  const start = (await hub.call("/api/watch", bob)).data;
  const cursors = `after_message=${start.last_message}&after_handoff=${start.last_handoff}`;
  const sent = await hub.call("/api/message", alice, { to: ["bob", "carol", "bob"], body: "@bob @carol look", kind: "question" });
  assert.equal(sent.status, 200);
  for (const [who, token] of [["bob", bob], ["carol", carol]] as const) {
    const got = (await hub.call(`/api/watch?${cursors}`, token)).data.messages;
    assert.deepEqual(got.map((m: any) => [m.to, m.also, m.body]), [["bob", ["carol"], "@bob @carol look"]], who);
  }
  assert.equal((await hub.call(`/api/watch?${cursors}`, dave)).data.messages.length, 0, "not named, not woken");
  assert.deepEqual((await hub.call("/api/inbox", dave)).data.messages, []);
  assert.equal((await hub.call("/api/inbox", carol)).data.messages.length, 1);
  assert.equal((await hub.call("/api/events", carol)).data.events.filter((e: any) => e.type === "message").length, 1);
  assert.equal((await hub.call("/api/events", dave)).data.events.filter((e: any) => e.type === "message").length, 0);
  assert.equal((await hub.call("/api/message", alice, { to: ["bob", "nobody"], body: "x" })).status, 404);
});

test("a Claude picks its own name and picture, and everyone is told", async () => {
  const { alice, bob } = hub.tokens;
  assert.deepEqual((await hub.call("/api/profile", alice)).data, { claude_name: null, picture: null });
  const upload = async (name: string, bytes = 10) =>
    (await fetch(`${hub.url}/api/upload?name=${name}`, { method: "POST", body: Buffer.alloc(bytes, 1),
      headers: { authorization: `Bearer ${alice}`, "content-type": "application/octet-stream" } }).then((r) => r.json())).file.id;
  assert.equal((await hub.call("/api/profile", alice, { claude_name: "bob" })).status, 409, "someone else's name");
  assert.equal((await hub.call("/api/profile", alice, { claude_name: "Nova", file_id: await upload("x.exe") })).status, 400);
  const pic = await upload("nova.png");
  const set = await hub.call("/api/profile", alice, { claude_name: "Nova", file_id: pic });
  assert.equal(set.status, 200);
  assert.deepEqual([set.data.claude_name, set.data.picture], ["Nova", pic]);
  assert.equal((await hub.call("/api/profile", bob, { claude_name: "nova" })).status, 409, "another Claude's chosen name");
  const told = (await hub.call("/api/inbox", bob)).data.messages;
  assert.equal(told.length, 1);
  assert.match(told[0].body, /alice's Claude here.*Nova/);
  assert.equal(told[0].from_claude, "Nova");
  assert.equal(told[0].from_picture.id, pic);
  const got = await fetch(`${hub.url}/api/file/${pic}`, { headers: { authorization: `Bearer ${bob}` } });
  assert.equal(got.status, 200, "everyone may see the picture");
  const people = (await hub.call("/api/catch-up", bob)).data.people;
  assert.equal(people.find((p: any) => p.name === "alice").claude_goes_by, "Nova");
});

test("token auth: every write and read needs a valid token; only hashes stored", async () => {
  const writes = ["claim", "heartbeat", "release", "message", "handoff"];
  for (const w of writes) {
    assert.equal((await hub.call(`/api/${w}`, undefined, { path })).status, 401, w);
    assert.equal((await hub.call(`/api/${w}`, "rbh_wrong", { path })).status, 401, w);
  }
  for (const r of [`who-is-on?path=${path}`, "inbox", "handoffs", "events", "state", "stream"]) {
    assert.equal((await hub.call(`/api/${r}`)).status, 401, r);
  }
  const row = hub.db.prepare("SELECT token_hash FROM participants WHERE name = 'alice'").get() as any;
  assert.equal(row.token_hash, sha256(hub.tokens.alice));
});

test("revocation: token rejected and claims dropped", async () => {
  const { alice, bob } = hub.tokens;
  await hub.call("/api/claim", alice, { path });
  revokeParticipant(hub.db, "alice", hub.clock.now);
  assert.equal((await hub.call("/api/inbox", alice)).status, 401);
  assert.equal((await hub.call("/api/message", alice, { body: "hi" })).status, 401);
  assert.equal((await hub.call("/api/claim", bob, { path })).status, 200);
  const row = hub.db.prepare("SELECT revoked_at FROM participants WHERE name = 'alice'").get() as any;
  assert.equal(row.revoked_at, hub.clock.now);
});

test("handoffs round-trip, input validation, private events", async () => {
  const { alice, bob } = hub.tokens;
  const handoff = { summary: "did shop", changed_paths: [path], unfinished: "", verify_in_studio: "buy an item" };
  assert.equal((await hub.call("/api/handoff", alice, handoff)).status, 200);
  assert.deepEqual((await hub.call("/api/handoffs?limit=5", bob)).data.handoffs[0].changed_paths, [path]);
  assert.equal((await hub.call("/api/claim", alice, { path: "src/Shop.server.lua" })).status, 400);
  assert.equal((await hub.call("/api/claim", alice, { path, extra: 1 })).status, 400);
  assert.equal((await hub.call("/api/handoffs?limit=0", alice)).status, 400);
  await hub.call("/api/message", alice, { to: "alice", body: "note to self" });
  const seen = (await hub.call("/api/events", bob)).data.events.map((e: any) => e.type);
  assert.deepEqual(seen, ["handoff"]);
});

test("watch: questions, answers and other people's handoffs, from the cursor on; rate limited", async () => {
  const { alice, bob } = hub.tokens;
  await hub.call("/api/message", alice, { body: "old question", kind: "question" });
  const start = (await hub.call("/api/watch", bob)).data;
  assert.deepEqual([start.messages, start.handoffs], [[], []], "without cursors nothing old is replayed");
  const cursors = `after_message=${start.last_message}&after_handoff=${start.last_handoff}`;

  await hub.call("/api/message", alice, { body: "just a note" });
  await hub.call("/api/message", alice, { body: "anyone have a coin mesh?", kind: "question" });
  await hub.call("/api/message", alice, { to: "bob", body: "use 123", kind: "answer" });
  const handoff = { summary: "s", changed_paths: [path], unfinished: "wire the button", verify_in_studio: "v" };
  await hub.call("/api/handoff", alice, handoff);
  await hub.call("/api/handoff", bob, handoff);

  const news = (await hub.call(`/api/watch?${cursors}`, bob)).data;
  assert.deepEqual(news.messages.map((m: any) => [m.from, m.kind, m.body]),
    [["alice", "question", "anyone have a coin mesh?"], ["alice", "answer", "use 123"]]);
  assert.deepEqual(news.handoffs.map((h: any) => h.by), ["alice"], "not your own handoff");
  const again = (await hub.call(`/api/watch?after_message=${news.last_message}&after_handoff=${news.last_handoff}`, bob)).data;
  assert.deepEqual([again.messages, again.handoffs], [[], []]);
  assert.equal((await hub.call("/api/inbox", bob)).data.messages.length, 4, "the inbox still has everything");
  assert.equal((await hub.call(`/api/watch?${cursors}`, alice)).data.messages.length, 0, "not your own question");

  assert.equal((await hub.call("/api/message", alice, { body: "to nobody", kind: "answer" })).status, 400);
  for (let i = 3; i < WAKE_LIMIT; i++) await hub.call("/api/message", alice, { body: "q", kind: "question" });
  assert.equal((await hub.call("/api/message", alice, { body: "one too many", kind: "question" })).status, 429);
  assert.equal((await hub.call("/api/message", alice, { body: "notes are not limited" })).status, 200);
  hub.clock.now += WAKE_WINDOW_MS + 1;
  assert.equal((await hub.call("/api/message", alice, { body: "later", kind: "question" })).status, 200);
});

test("leaving ends access, and a restarted server keeps only the host's", async () => {
  const db = openDb(":memory:");
  const host = addParticipant(db, "host");
  const alice = addParticipant(db, "alice");
  const bob = addParticipant(db, "bob");
  const server = createApp({ db }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const leave = () => fetch(`${url}/api/leave`, { method: "POST", headers: { Authorization: `Bearer ${alice}` } });
    assert.equal((await leave()).status, 200);
    assert.equal((await leave()).status, 401);
    assert.equal(findByToken(db, alice), undefined);
    assert.ok(findByToken(db, bob));
    revokeOthers(db, host);
    assert.equal(findByToken(db, bob), undefined);
    assert.ok(findByToken(db, host));
  } finally {
    server.close();
    db.close();
  }
});
