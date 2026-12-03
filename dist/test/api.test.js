import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { CLAIM_TTL_MS } from "../src/claims.js";
import { revokeParticipant, sha256 } from "../src/participants.js";
import { startHub } from "./helpers.js";
let hub;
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
    const types = (await hub.call("/api/events?since=0", bob)).data.events.map((e) => e.type);
    assert.deepEqual(types, ["claim", "claim_expired", "claim"]);
});
test("message delivery: direct and broadcast, delivered once", async () => {
    const { alice, bob } = hub.tokens;
    await hub.call("/api/message", alice, { to: "bob", body: "direct" });
    await hub.call("/api/message", alice, { to: null, body: "everyone" });
    await hub.call("/api/message", bob, { to: "all", body: "from bob" });
    assert.deepEqual((await hub.call("/api/inbox", bob)).data.messages.map((m) => m.body), ["direct", "everyone"]);
    assert.deepEqual((await hub.call("/api/inbox", bob)).data.messages, []);
    assert.deepEqual((await hub.call("/api/inbox", alice)).data.messages.map((m) => m.body), ["from bob"]);
    assert.equal((await hub.call("/api/message", alice, { to: "nobody", body: "x" })).status, 404);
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
    const row = hub.db.prepare("SELECT token_hash FROM participants WHERE name = 'alice'").get();
    assert.equal(row.token_hash, sha256(hub.tokens.alice));
});
test("revocation: token rejected and claims dropped", async () => {
    const { alice, bob } = hub.tokens;
    await hub.call("/api/claim", alice, { path });
    revokeParticipant(hub.db, "alice", hub.clock.now);
    assert.equal((await hub.call("/api/inbox", alice)).status, 401);
    assert.equal((await hub.call("/api/message", alice, { body: "hi" })).status, 401);
    assert.equal((await hub.call("/api/claim", bob, { path })).status, 200);
    const row = hub.db.prepare("SELECT revoked_at FROM participants WHERE name = 'alice'").get();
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
    const seen = (await hub.call("/api/events", bob)).data.events.map((e) => e.type);
    assert.deepEqual(seen, ["handoff"]);
});
