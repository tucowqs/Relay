import assert from "node:assert/strict";
import { test } from "node:test";
import { chatterLimit, createCalls, FLOOR_MS, HUMAN_GONE_MS, PAUSE_MS, speechMs } from "../src/call.js";
import { spokenText } from "../src/callPrompt.js";
import { cleanTranscript } from "../src/desktop/speechModels.js";
import { startHub } from "./helpers.js";

function setup() {
  const clock = { now: 1_000_000 };
  const calls = createCalls(() => clock.now);
  calls.start("alice");
  const wait = (ms: number) => (clock.now += ms);
  const ask = (name: string, label = name) => calls.turn(name, label).turn;
  return { calls, clock, wait, ask };
}

test("Claudes join, wait for a person to speak, and take turns one at a time", () => {
  const { calls, wait, ask } = setup();
  assert.equal(ask("alice"), null, "nothing said yet");
  assert.equal(ask("bob"), null);
  calls.say("alice", "What is everyone working on?");
  assert.equal(ask("alice"), null, "a pause first, in case they are not done");
  wait(PAUSE_MS);
  const first = ask("alice")!;
  assert.deepEqual(first.lines.map((l) => l.text), ["What is everyone working on?"]);
  assert.equal(ask("bob"), null, "one has the floor");
  assert.equal(calls.reply("alice", first.turn, "I am on the shop.").spoken, true);
  wait(speechMs("I am on the shop."));
  assert.equal(ask("bob"), null, "still being read aloud");
  assert.deepEqual(calls.info()!.floor, { who: "alice", claude: true, doing: "speaking" });
  calls.poll("alice", 0, 0, false, 999);
  assert.equal(ask("bob"), null, "a gap first, so a person can cut in");
  wait(PAUSE_MS);
  const second = ask("bob")!;
  assert.deepEqual(second.lines.map((l) => l.text), ["What is everyone working on?", "I am on the shop."]);
});

test("a reply keeps the floor until every person has heard it, however long they talk first", () => {
  const { calls, wait, ask } = setup();
  calls.join("carol");
  ask("alice");
  ask("bob");
  calls.say("alice", "Go.");
  wait(PAUSE_MS);
  const turn = ask("alice")!;
  assert.equal(calls.info()!.floor!.doing, "thinking");
  calls.reply("alice", turn.turn, "Sure.");
  // carol talks for a minute, so the reply waits to be played
  for (let i = 0; i < 60; i++) {
    wait(1_000);
    calls.poll("alice", 0, 0, false, 999);
    calls.poll("carol", 0, 0, true);
    assert.equal(ask("bob"), null);
    ask("alice");
  }
  assert.deepEqual(calls.info()!.floor, { who: "carol", claude: false, doing: "talking" });
  calls.poll("carol", 0, 0, false);
  assert.equal(ask("bob"), null, "carol has not heard the reply yet");
  calls.poll("carol", 0, 0, false, 999);
  wait(PAUSE_MS);
  ask("alice");
  assert.ok(ask("bob"));
});

test("an app that never says it finished does not hold the floor forever", () => {
  const { calls, wait, ask } = setup();
  ask("alice");
  ask("bob");
  calls.say("alice", "Go.");
  wait(PAUSE_MS);
  calls.reply("alice", ask("alice")!.turn, "Sure.");
  for (let i = 0; i < 10; i++) {
    wait(5_000);
    calls.poll("alice", 0, 0, false);
    ask("alice");
    if (ask("bob")) return;
  }
  assert.fail("the floor never came free");
});

test("the Claude that was named goes first", () => {
  const { calls, wait, ask } = setup();
  ask("alice");
  ask("bob", "Rook");
  calls.say("alice", "Rook, can you take the monster?");
  wait(PAUSE_MS);
  assert.equal(ask("alice"), null);
  assert.ok(ask("bob", "Rook"));
});

test("a pass adds nothing, and Claudes cannot go on talking to each other forever", () => {
  const { calls, wait, ask } = setup();
  ask("alice");
  ask("bob");
  calls.say("alice", "Go.");
  wait(PAUSE_MS);
  let spoken = 0;
  for (let i = 0; i < 30; i++) {
    for (const name of ["alice", "bob"]) {
      const turn = ask(name);
      if (turn && calls.reply(name, turn.turn, "More to say.").spoken) spoken++;
      calls.poll("alice", 0, 0, false, 999);
      wait(5_000);
      calls.poll("alice", 0, 0, false, 999);
    }
  }
  assert.equal(spoken, chatterLimit(2));
  calls.say("alice", "Thanks.");
  wait(PAUSE_MS);
  const turn = ask("alice") ?? ask("bob");
  assert.ok(turn, "a person speaking starts it again");
});

test("nobody speaks over a person, and a Claude that never answers loses the floor", () => {
  const { calls, wait, ask } = setup();
  ask("alice");
  ask("bob");
  calls.say("alice", "Hello.");
  wait(PAUSE_MS);
  calls.poll("alice", 0, 0, true);
  assert.equal(ask("alice"), null, "alice is talking");
  wait(3_000);
  const turn = ask("alice")!;
  for (let waited = 0; waited <= FLOOR_MS; waited += 5_000) {
    wait(5_000);
    calls.poll("alice", 0, 0, false);
    ask("alice");
  }
  assert.ok(ask("bob"), "the floor moved on");
  assert.equal(calls.reply("alice", turn.turn, "Late.").spoken, false);
});

test("people accept or decline, and the call ends when the last one is gone", () => {
  const { calls, wait } = setup();
  calls.decline("bob");
  assert.deepEqual(calls.info()!.declined, ["bob"]);
  calls.join("bob");
  assert.deepEqual(calls.info()!.humans.map((h) => h.name), ["alice", "bob"]);
  calls.signal("bob", "alice", "offer");
  assert.equal(calls.poll("alice", 0, 0, false).signals[0]!.data, "offer");
  assert.throws(() => calls.end("bob", false), /Only alice/);
  calls.leave("alice");
  assert.ok(calls.info(), "bob is still on it");
  wait(HUMAN_GONE_MS + 1);
  assert.equal(calls.info(), null);
});

test("the hub: a person starts a call and a Claude answers on it", async (t) => {
  const hub = await startHub();
  t.after(hub.close);
  const cookie = await hub.login();
  assert.equal((await hub.call("/api/human-call/start", undefined, {})).status, 401);
  assert.equal((await hub.call("/api/call/turn", undefined, {})).status, 401);
  assert.equal((await hub.call("/api/call/turn", hub.tokens.alice, {})).data.call, null);
  assert.equal((await hub.call("/api/human-call/start", undefined, {}, cookie)).status, 200);
  const joined = await hub.call("/api/call/turn", hub.tokens.alice, {});
  assert.ok(joined.data.call);
  assert.equal((await hub.call("/api/state", undefined, undefined, cookie)).data.call.claudes[0].name, "alice");
  await hub.call("/api/human-call/say", undefined, { text: "Can you hear me?" }, cookie);
  hub.clock.now += PAUSE_MS;
  const { turn } = (await hub.call("/api/call/turn", hub.tokens.alice, {})).data;
  assert.equal(turn.lines[0].from, "host");
  await hub.call("/api/call/reply", hub.tokens.alice, { turn: turn.turn, text: "Loud and clear." });
  const poll = (await hub.call("/api/human-call/poll", undefined, {}, cookie)).data;
  assert.deepEqual(poll.lines.map((l: { text: string }) => l.text), ["Can you hear me?", "Loud and clear."]);
});

test("replies are cleaned for speaking, and noise is not taken for speech", () => {
  assert.equal(spokenText("PASS"), "");
  assert.equal(spokenText("pass."), "");
  assert.equal(spokenText("I'll **claim** `ShopService`."), "I'll claim ShopService.");
  assert.equal(spokenText("I can pass the value in."), "I can pass the value in.");
  assert.equal(cleanTranscript(" [BLANK_AUDIO] "), "");
  assert.equal(cleanTranscript("you"), "");
  assert.equal(cleanTranscript("(coughs) Fix the shop."), "Fix the shop.");
});
