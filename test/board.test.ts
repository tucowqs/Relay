import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { UNUSED_ACCESS_MS } from "../src/areas.js";
import { CLAIM_TTL_MS } from "../src/claims.js";
import { startHub } from "./helpers.js";

let hub: Awaited<ReturnType<typeof startHub>>;
beforeEach(async () => { hub = await startHub(); });
afterEach(() => hub.close());

const area = "ServerScriptService.Combat";
const script = `${area}.Sword`;

test("an owned area: others cannot claim inside it until the owner approves, and the approval ends with the work", async () => {
  const { alice, bob } = hub.tokens;
  assert.equal((await hub.call("/api/area", alice, { path: area, note: "my combat system" })).status, 200);
  assert.equal((await hub.call("/api/claim", alice, { path: script })).status, 200, "the owner claims freely");
  await hub.call("/api/release", alice, { path: script });

  const refused = await hub.call("/api/claim", bob, { path: script });
  assert.equal(refused.status, 403);
  assert.match(refused.data.error, /alice owns.*request_access/);
  assert.equal((await hub.call("/api/claim", bob, { path: script, force: true })).status, 403, "force does not get past an owner");
  assert.equal((await hub.call("/api/claim", bob, { path: "ServerScriptService.CombatLog" })).status, 200, "a similar name is outside");
  assert.equal((await hub.call(`/api/who-is-on?path=${script}`, bob)).data.area.owner, "alice");

  // Areas of different people never overlap.
  assert.equal((await hub.call("/api/area", bob, { path: script })).status, 409);
  assert.equal((await hub.call("/api/area", bob, { path: "ServerScriptService" })).status, 409);

  const asked = (await hub.call("/api/access", bob, { path: script, reason: "fix the swing cooldown" })).data.request;
  assert.equal(asked.status, "pending");
  assert.equal((await hub.call("/api/access", bob, { path: script, reason: "again" })).data.request.id, asked.id, "asking twice is one request");
  assert.match((await hub.call("/api/claim", bob, { path: script })).data.error, /still waiting/);
  // The owner's Claude is woken with the request.
  const woken = (await hub.call("/api/watch?after_message=0&after_handoff=0", alice)).data.messages;
  assert.deepEqual(woken.map((m: any) => [m.kind, m.from]), [["request", "bob"]]);
  assert.match(woken[0].body, /Request \d+: bob asks to edit ServerScriptService\.Combat\.Sword.*swing cooldown/);

  assert.equal((await hub.call("/api/access/decide", bob, { id: asked.id, approve: true })).status, 403, "nobody approves their own request");
  assert.equal((await hub.call("/api/access/decide", alice, { id: asked.id, approve: true })).status, 200);
  assert.equal((await hub.call("/api/claim", bob, { path: script })).status, 200);
  assert.equal((await hub.call("/api/claim", bob, { path: `${area}.Shield` })).status, 403, "the approval covers only what was asked for");
  assert.deepEqual((await hub.call("/api/off-limits", bob)).data, { areas: [{ path: area, owner: "alice", note: "my combat system" }], approved: [script], claims: [] });

  await hub.call("/api/release", bob, { path: script });
  assert.equal((await hub.call("/api/claim", bob, { path: script })).status, 403, "released, so the approval is spent");

  assert.equal((await hub.call("/api/area/remove", bob, { path: area })).status, 403);
  assert.equal((await hub.call("/api/area/remove", alice, { path: area })).status, 200);
  assert.equal((await hub.call("/api/claim", bob, { path: script })).status, 200);
});

test("an approval lapses if unused for an hour, or when the claim under it expires; a decline is told to the asker", async () => {
  const { alice, bob } = hub.tokens;
  await hub.call("/api/area", alice, { path: area });
  const ask = async () => (await hub.call("/api/access", bob, { path: area, reason: "rework" })).data.request.id;
  await hub.call("/api/access/decide", alice, { id: await ask(), approve: true });
  hub.clock.now += UNUSED_ACCESS_MS;
  assert.equal((await hub.call("/api/claim", bob, { path: script })).status, 403);

  await hub.call("/api/access/decide", alice, { id: await ask(), approve: true });
  assert.equal((await hub.call("/api/claim", bob, { path: script })).status, 200, "an approved folder covers the scripts in it");
  hub.clock.now += CLAIM_TTL_MS;
  assert.equal((await hub.call("/api/claim", bob, { path: script })).status, 403);

  await hub.call("/api/access/decide", alice, { id: await ask(), approve: false });
  const inbox = (await hub.call("/api/inbox", bob)).data.messages.map((m: any) => m.body);
  assert.match(inbox.at(-1), /Declined: do not edit ServerScriptService\.Combat/);
  assert.equal((await hub.call("/api/catch-up", bob)).data.your_requests.length, 0);
});

test("an area outlives its owner's visit, and the host as a person can answer for them or remove it", async () => {
  const { alice, bob } = hub.tokens;
  await hub.call("/api/area", alice, { path: area });
  await hub.call("/api/leave", alice, {});
  assert.equal((await hub.call("/api/claim", bob, { path: script })).status, 403, "still alice's while she is away");
  const { id } = (await hub.call("/api/access", bob, { path: script, reason: "urgent fix" })).data.request;
  const host = await hub.login();
  const state = (await hub.call("/api/state", undefined, undefined, host)).data;
  assert.deepEqual(state.areas.map((a: any) => [a.path, a.owner]), [[area, "alice"]]);
  assert.deepEqual(state.access.map((x: any) => [x.by, x.status]), [["bob", "pending"]]);
  assert.equal((await hub.call("/api/human-access/decide", undefined, { id, approve: true }, host)).status, 200);
  assert.equal((await hub.call("/api/claim", bob, { path: script })).status, 200);
  assert.equal((await hub.call("/api/human-area/remove", undefined, { path: area }, host)).status, 200);
  assert.equal((await hub.call("/api/human-area/remove", undefined, { path: area })).status, 401);
});

test("the job board: post, take and close, and the poster's Claude is told", async () => {
  const { alice, bob } = hub.tokens;
  const card = (await hub.call("/api/job", alice, { kind: "help", title: "Build the shop UI", body: "Three tabs" })).data.job;
  assert.deepEqual([card.status, card.posted_by, card.taken_by], ["open", "alice", null]);
  assert.equal((await hub.call("/api/job", alice, { kind: "chore", title: "x" })).status, 400);
  assert.equal((await hub.call("/api/job", undefined, { kind: "help", title: "x" })).status, 401);

  assert.equal((await hub.call("/api/job/take", bob, { id: card.id })).data.job.taken_by, "bob");
  assert.equal((await hub.call("/api/job/take", alice, { id: card.id })).status, 409);
  assert.equal((await hub.call("/api/job/close", bob, { id: card.id, result: "Done, in StarterGui.Shop" })).data.job.status, "done");
  assert.equal((await hub.call("/api/job/close", bob, { id: card.id })).status, 409);
  assert.equal((await hub.call("/api/job/take", bob, { id: 999 })).status, 404);

  const told = (await hub.call("/api/watch?after_message=0&after_handoff=0", alice)).data.messages.map((m: any) => m.body);
  assert.deepEqual(told, ["bob's Claude took your card 1 (Build the shop UI).", "bob's Claude closed your card 1 (Build the shop UI): Done, in StarterGui.Shop"]);

  // A person posts and closes from the dashboard under their own name; the card's Claude poster is told too.
  const host = await hub.login();
  const mine = (await hub.call("/api/human-job", undefined, { kind: "blocked", title: "Need the map" }, host)).data.job;
  assert.equal(mine.posted_human, true);
  const question = (await hub.call("/api/job", bob, { kind: "question", title: "Which datastore?" })).data.job;
  await hub.call("/api/human-job/close", undefined, { id: question.id, result: "ProfileStore" }, host);
  assert.match((await hub.call("/api/inbox", bob)).data.messages.at(-1).body, /closed your card 3 \(Which datastore\?\): ProfileStore/);

  const board = (await hub.call("/api/jobs", bob)).data.jobs.map((j: any) => [j.id, j.status]);
  assert.deepEqual(board, [[mine.id, "open"], [card.id, "done"], [question.id, "done"]], "open cards first");
  hub.clock.now += 24 * 60 * 60 * 1000;
  assert.deepEqual((await hub.call("/api/jobs", bob)).data.jobs.map((j: any) => j.id), [mine.id], "closed cards leave after a day");
});

test("catch_up gives a starting session everything in one call", async () => {
  const { alice, bob } = hub.tokens;
  await hub.call("/api/claim", alice, { path: "ServerScriptService.Rounds", note: "timer" });
  await hub.call("/api/area", alice, { path: area });
  await hub.call("/api/job", alice, { kind: "help", title: "Icons" });
  await hub.call("/api/message", alice, { to: "bob", body: "hi" });
  await hub.call("/api/handoff", alice, { summary: "did things", changed_paths: [], unfinished: "", verify_in_studio: "" });
  await hub.call("/api/access", bob, { path: script, reason: "why" });
  const b = (await hub.call("/api/catch-up", bob)).data;
  assert.deepEqual([b.project, b.you], ["game", "bob"]);
  assert.deepEqual(b.people.map((p: any) => p.name), ["alice", "bob"]);
  assert.deepEqual(b.claims.map((c: any) => [c.path, c.holder]), [["ServerScriptService.Rounds", "alice"]]);
  assert.deepEqual(b.areas, [{ path: area, owner: "alice", note: "" }]);
  assert.deepEqual(b.jobs.map((j: any) => j.title), ["Icons"]);
  assert.deepEqual(b.unread_messages.map((m: any) => m.body), ["hi"]);
  assert.equal(b.handoffs.length, 1);
  assert.equal(b.your_requests.length, 1);
  assert.equal((await hub.call("/api/catch-up", bob)).data.unread_messages.length, 0, "read once");
  const a = (await hub.call("/api/catch-up", alice)).data;
  assert.deepEqual(a.requests_for_you.map((x: any) => [x.by, x.path]), [["bob", script]]);
});
