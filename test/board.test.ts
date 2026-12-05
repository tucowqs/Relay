import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { addParticipant } from "../src/participants.js";
import { startHub } from "./helpers.js";

let hub: Awaited<ReturnType<typeof startHub>>;
beforeEach(async () => { hub = await startHub(); });
afterEach(() => hub.close());

test("a claim says who last changed the script, so its source is read again; a question to one person wakes only them", async () => {
  const { alice, bob } = hub.tokens;
  const path = "ServerScriptService.Combat.Sword";
  assert.equal((await hub.call("/api/claim", bob, { path })).data.last_change, null);
  await hub.call("/api/release", bob, { path });
  await hub.call("/api/handoff", alice, { summary: "new swing cooldown", changed_paths: [path], unfinished: "", verify_in_studio: "" });
  hub.clock.now += 90_000;
  assert.deepEqual((await hub.call("/api/claim", bob, { path })).data.last_change, { by: "alice", summary: "new swing cooldown", seconds_ago: 90 });
  assert.equal((await hub.call(`/api/who-is-on?path=${path}`, alice)).data.last_change, null, "your own change is not news to you");
  assert.equal((await hub.call(`/api/who-is-on?path=${path}.Sub`, bob)).data.last_change, null);

  await hub.call("/api/message", alice, { to: "bob", body: "where is the sword mesh?", kind: "question" });
  const woken = async (token: string) => (await hub.call("/api/watch?after_message=0&after_handoff=0", token)).data.messages.map((m: any) => [m.kind, m.to]);
  assert.deepEqual(await woken(bob), [["question", "bob"]]);
  assert.deepEqual(await woken(addParticipant(hub.db, "carol", hub.clock.now)), [], "nobody else is woken");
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
  await hub.call("/api/job", alice, { kind: "help", title: "Icons" });
  await hub.call("/api/message", alice, { to: "bob", body: "hi" });
  await hub.call("/api/handoff", alice, { summary: "did things", changed_paths: [], unfinished: "", verify_in_studio: "" });
  const b = (await hub.call("/api/catch-up", bob)).data;
  assert.deepEqual([b.project, b.you], ["game", "bob"]);
  assert.deepEqual(b.people.map((p: any) => p.name), ["alice", "bob"]);
  assert.deepEqual(b.claims.map((c: any) => [c.path, c.holder]), [["ServerScriptService.Rounds", "alice"]]);
  assert.deepEqual(b.jobs.map((j: any) => j.title), ["Icons"]);
  assert.deepEqual(b.unread_messages.map((m: any) => m.body), ["hi"]);
  assert.equal(b.handoffs.length, 1);
  assert.equal((await hub.call("/api/catch-up", bob)).data.unread_messages.length, 0, "read once");
});
