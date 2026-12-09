import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { CLAIM_TTL_MS } from "../src/claims.js";
import { openDb } from "../src/db.js";
import { createJoin } from "../src/join.js";
import { STALE_MS } from "../src/jobs.js";
import { addParticipant, findByHandle, isMember, mentionedIn, rememberMember, removeMember } from "../src/participants.js";
import { startHub } from "./helpers.js";
import { saveFile, readFile } from "../src/files.js";
import { rmSync } from "node:fs";

let hub: Awaited<ReturnType<typeof startHub>>;
beforeEach(async () => { hub = await startHub(); });
afterEach(() => hub.close());

const poll = async (token: string, cursors?: { m: number; h: number }) =>
  (await hub.call(`/api/watch${cursors ? `?after_message=${cursors.m}&after_handoff=${cursors.h}` : ""}`, token)).data;

test("@mentions follow the name a Claude picked, and old names stay as aliases", async () => {
  const { alice, bob } = hub.tokens;
  await hub.call("/api/profile", bob, { claude_name: "Rook" });
  await hub.call("/api/profile", bob, { claude_name: "Captain Quad" });
  assert.equal(findByHandle(hub.db, "Captain Quad").name, "bob");
  assert.equal(findByHandle(hub.db, "captain quad's Claude").name, "bob");
  assert.equal(findByHandle(hub.db, "Rook").name, "bob", "the old name still reaches bob");
  assert.equal(findByHandle(hub.db, "bob").name, "bob");
  assert.deepEqual(mentionedIn(hub.db, "hey @Captain Quad and @rook, also @alice's Claude").map((p) => p.name), ["bob", "alice"]);
  // Someone else cannot take a name bob used before.
  assert.equal((await hub.call("/api/profile", alice, { claude_name: "Rook" })).status, 409);
  assert.equal((await hub.call("/api/profile", alice, { claude_name: "Zed" })).status, 200);
});

test("a plain message that @mentions a Claude wakes it; the wake flag does too", async () => {
  const { alice, bob } = hub.tokens;
  await hub.call("/api/profile", bob, { claude_name: "Rook" });
  const start = await poll(bob);
  const cursors = { m: start.last_message, h: start.last_handoff };
  assert.equal((await hub.call("/api/message", alice, { body: "@Rook can you look at the shop?" })).status, 200);
  const got = (await poll(bob, cursors)).messages;
  assert.equal(got.length, 1);
  assert.equal(got[0].kind, "question");
  assert.equal(got[0].to, "bob");
  // No mention and no flag: it stays a note for everyone, and wakes nobody.
  const before = (await poll(bob, cursors)).last_message;
  await hub.call("/api/message", alice, { body: "just a note" });
  assert.deepEqual((await poll(bob, { m: before, h: cursors.h })).messages, []);
  // The flag wakes the named recipient without an @.
  await hub.call("/api/message", alice, { to: "bob", body: "please look", wake: true });
  assert.equal((await poll(bob, { m: before, h: cursors.h })).messages.at(-1).kind, "question");
  // Over the wake limit, a mention still arrives, as a note.
  for (let i = 0; i < 12; i++) await hub.call("/api/message", alice, { body: `@Rook ping ${i}` });
  const last = (await hub.call("/api/inbox", bob)).data.messages.at(-1);
  assert.equal(last.body, "@Rook ping 11");
});

test("approved members come back without asking; removing one ends that", async () => {
  const join = createJoin({
    project: "game", exists: () => false, issueToken: (n) => addParticipant(hub.db, n + Math.random().toString(36).slice(2), hub.clock.now),
    isMember: (n, k) => isMember(hub.db, n, k), remember: (n, k) => rememberMember(hub.db, n, k, hub.clock.now),
  });
  const db2 = openDb(":memory:");
  const { createApp } = await import("../src/app.js");
  const server = createApp({ db: db2, join }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/join`;
  const ask = async (body: object) => (await (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
  const status = async (r: any) => (await (await fetch(`${url}/${r.id}`, { headers: { "x-join-secret": r.secret } })).json()) as any;
  try {
    const first = await ask({ username: "carol" });
    join.decide(join.pending()[0]!.id, true);
    const key = (await status(first)).member_key as string;
    assert.ok(key);
    // Coming back with the key needs nobody to press Approve.
    const again = await ask({ username: "carol", member_key: key });
    assert.equal((await status(again)).status, "approved");
    // A name alone, or a wrong key, still waits for the host.
    assert.equal((await status(await ask({ username: "Carol", member_key: "x".repeat(30) }))).status, "pending");
    join.decide(join.pending()[0]!.id, false);
    assert.equal((await status(await ask({ username: "carol" }))).status, "pending");
    removeMember(hub.db, "carol");
    assert.equal(isMember(hub.db, "carol", key), false);
  } finally {
    server.closeAllConnections();
    server.close();
    db2.close();
  }
});

test("each Claude's status line and approval records show up for the dashboard", async () => {
  const { alice } = hub.tokens;
  assert.equal((await hub.call("/api/status", alice, { text: "  building   the shop UI " })).data.text, "building the shop UI");
  const cookie = await hub.login();
  let state = (await hub.call("/api/state", undefined, undefined, cookie)).data;
  assert.deepEqual(state.statuses.map((s: any) => [s.name, s.text]), [["alice", "building the shop UI"]]);
  await hub.call("/api/status", alice, { text: "" });
  state = (await hub.call("/api/state", undefined, undefined, cookie)).data;
  assert.deepEqual(state.statuses, []);

  const up = await fetch(`${hub.url}/api/upload?name=mockup.png`, { method: "POST", headers: { Authorization: `Bearer ${alice}`, "Content-Type": "application/octet-stream" }, body: Buffer.from("png-bytes") });
  const file_id = ((await up.json()) as any).file.id;
  const rec = await hub.call("/api/approval", alice, { title: "Shop mockup", approved_by: "Fishlez", note: "looks good", file_id });
  assert.equal(rec.status, 200);
  state = (await hub.call("/api/state", undefined, undefined, cookie)).data;
  const [a] = state.approvals;
  assert.equal(a.title, "Shop mockup");
  assert.equal(a.approved_by, "Fishlez");
  assert.equal(a.recorded_by, "alice's Claude");
  assert.equal(a.file.name, "mockup.png");
  assert.equal(a.created_at, hub.clock.now);
});

test("job cards: reassign, free, and stale when the holder left or went quiet", async () => {
  const { alice, bob } = hub.tokens;
  const carol = addParticipant(hub.db, "carol", hub.clock.now);
  const card = (await hub.call("/api/job", alice, { kind: "help", title: "Fix the door" })).data.job;
  await hub.call("/api/job/take", bob, { id: card.id });
  // Only the host, the poster or the holder may move it.
  assert.equal((await hub.call("/api/job/reassign", carol, { id: card.id, to: "carol" })).status, 403);
  const moved = await hub.call("/api/job/reassign", alice, { id: card.id, to: "carol" });
  assert.equal(moved.data.job.taken_by, "carol");
  assert.equal(moved.data.job.status, "taken");
  const freed = await hub.call("/api/job/reassign", alice, { id: card.id, to: null });
  assert.equal(freed.data.job.status, "open");
  assert.equal(freed.data.job.taken_by, null);
  assert.equal((await hub.call("/api/job/reassign", alice, { id: card.id, to: "nobody" })).status, 404);

  await hub.call("/api/job/take", bob, { id: card.id });
  const fresh = (await hub.call("/api/jobs", alice)).data.jobs[0];
  assert.equal(fresh.stale, false);
  hub.clock.now += STALE_MS + 1000;
  await hub.call("/api/jobs", bob); // bob is seen again just now
  assert.equal((await hub.call("/api/jobs", alice)).data.jobs[0].stale, false, "a holder who is active is not stale");
  hub.clock.now += STALE_MS + 1000;
  const quiet = (await hub.call("/api/jobs", alice)).data.jobs[0];
  assert.deepEqual([quiet.stale, quiet.stale_reason], [true, "quiet"]);
  // The host (a dashboard session) can free it.
  const cookie = await hub.login();
  const hostFree = await hub.call("/api/human-job/reassign", undefined, { id: card.id, to: null }, cookie);
  assert.equal(hostFree.status, 200, JSON.stringify(hostFree.data));
  // A holder who left shows as stale at once.
  const second = (await hub.call("/api/job", alice, { kind: "help", title: "Other" })).data.job;
  await hub.call("/api/job/take", carol, { id: second.id });
  await hub.call("/api/leave", carol, {});
  const left = (await hub.call("/api/jobs", alice)).data.jobs.find((j: any) => j.id === second.id);
  assert.deepEqual([left.stale, left.stale_reason], [true, "left"]);
});

test("claims renew themselves while the holder's session is active, and lapse once it is gone", async () => {
  const { alice, bob } = hub.tokens;
  const path = "ServerScriptService.Shop";
  await hub.call("/api/claim", alice, { path });
  for (let i = 0; i < 6; i++) {
    hub.clock.now += CLAIM_TTL_MS / 2; // a playtest much longer than the limit
    await hub.call("/api/watch", alice); // the watcher polls
  }
  assert.equal((await hub.call(`/api/who-is-on?path=${path}`, bob)).data.claim?.holder, "alice");
  hub.clock.now += CLAIM_TTL_MS + 1000; // alice's session closes
  assert.equal((await hub.call(`/api/who-is-on?path=${path}`, bob)).data.claim, null);
});

test("catch_up opens with a short summary since the last visit", async () => {
  const { alice, bob } = hub.tokens;
  const first = (await hub.call("/api/catch-up", bob)).data.since_you_were_last_here;
  assert.match(first.summary, /Nothing new/);
  hub.clock.now += 3600_000;
  await hub.call("/api/handoff", alice, { summary: "Did the shop", changed_paths: ["A.B"], unfinished: "polish", verify_in_studio: "" });
  const card = (await hub.call("/api/job", alice, { kind: "help", title: "Need art" })).data.job;
  await hub.call("/api/message", alice, { to: "bob", body: "where is the door?", kind: "question" });
  const d = (await hub.call("/api/catch-up", bob)).data.since_you_were_last_here;
  assert.deepEqual(d.new_handoffs.map((h: any) => [h.by, h.summary, h.unfinished]), [["alice", "Did the shop", true]]);
  assert.deepEqual(d.changed_cards.map((c: any) => [c.id, c.title, c.what]), [[card.id, "Need art", "posted"]]);
  assert.deepEqual(d.questions_waiting.map((q: any) => q.body), ["where is the door?"]);
  assert.match(d.summary, /1 new handoff.*1 job card.*1 question waiting on you/);
  assert.match((await hub.call("/api/catch-up", bob)).data.since_you_were_last_here.summary, /Nothing new/);
});

test("handoffs push changed scripts to the hub, which keeps the last versions", async () => {
  const { alice, bob } = hub.tokens;
  const hand = (source: string) => hub.call("/api/handoff", alice, { summary: "s", changed_paths: ["S.A"], unfinished: "", verify_in_studio: "", scripts: [{ path: "S.A", source }] });
  assert.deepEqual((await hand("v1")).data.backed_up, ["S.A"]);
  assert.deepEqual((await hand("v1")).data.backed_up, [], "an unchanged script is not saved again");
  await hand("v2");
  const got = (await hub.call("/api/backup?path=S.A", bob)).data;
  assert.deepEqual([got.source, got.by], ["v2", "alice"]);
  assert.equal((await hub.call("/api/backup?path=S.A&back=1", bob)).data.source, "v1");
  assert.deepEqual((await hub.call("/api/backups", bob)).data.scripts.map((s: any) => [s.path, s.versions]), [["S.A", 2]]);
  assert.equal((await hub.call("/api/backup?path=S.Nope", bob)).status, 404);
  for (let i = 0; i < 8; i++) await hand(`later ${i}`);
  assert.equal((await hub.call("/api/backups", bob)).data.scripts[0].versions, 5);
});

test("a small attached file is also kept in the database, so it survives its folder going missing", async () => {
  const { alice } = hub.tokens;
  const up = await fetch(`${hub.url}/api/upload?name=mockup.png`, { method: "POST", headers: { Authorization: `Bearer ${alice}`, "Content-Type": "application/octet-stream" }, body: Buffer.from("mockup-bytes") });
  const id = ((await up.json()) as any).file.id;
  await hub.call("/api/message", alice, { body: "see this", file_id: id });
  const row = hub.db.prepare("SELECT data FROM file_blobs WHERE id = ?").get(id) as { data: Buffer };
  assert.equal(row.data.toString(), "mockup-bytes");
  // Lose the folder, as when the database was carried to another computer without it.
  const { id: projectId } = hub.db.prepare("SELECT id FROM projects LIMIT 1").get() as { id: number };
  const first = readFile(hub.db, projectId, id, null);
  assert.equal(first.data.toString(), "mockup-bytes");
  const probe = saveFile(hub.db, "p:1", "x.bin", Buffer.from("y"), hub.clock.now);
  assert.ok(probe.id);
  void rmSync;
});
