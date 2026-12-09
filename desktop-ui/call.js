"use strict";
// The call: people's voices go app to app (WebRTC), this app turns this person's speech into text for the Claudes,
// and reads each Claude's reply aloud. $ and el() come from ../public/render.js; say() and hosting from ui.js.
// Everything is kept to itself but showCall, which ui.js calls (so this file loads before it).
const showCall = (() => {

const ICE = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }, { urls: "stun:stun.l.google.com:19302" }] };
const POLL_MS = 700;
const LOUD = 0.015; // microphone level that counts as speech
const END_QUIET_MS = 900;

let live = null; // the call this app is on
let seen = null; // the call going on in the server, on it or not
let rang = null; // the call already rung for
let myName = "";
let entering = false;

async function hubCall(what, body = {}) {
  const result = await window.hub.call("call", { what, body });
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/** Called by ui.js with each new dashboard state, or null when there is no server to show. */
function showCall(state) {
  if (!state) {
    if (live) exit(false);
    seen = null;
  } else {
    myName = state.you;
    seen = state.call ?? null;
  }
  const declined = !!seen?.declined.includes(myName);
  $("call-button").hidden = !!live || state?.call === undefined; // a host on an older version has no calls
  $("call-button").textContent = seen ? "Join call" : "📞 Start call";
  const ringing = !!seen && !live && !entering && !declined && !seen.humans.some((h) => h.name === myName);
  $("ringing").hidden = !ringing;
  if (!ringing) return;
  $("ringing-text").textContent = `${seen.started_by} is calling`;
  if (rang !== seen.id) {
    rang = seen.id;
    window.hub.call("ring");
  }
}

function callNote(text) {
  $("call-note").textContent = text;
}

/** Starts a call, or joins the one going. */
async function enter(how) {
  if (live || entering) return;
  entering = true;
  $("ringing").hidden = true;
  try {
    await hubCall(how);
    const me = { id: null, name: myName, line: 0, signal: 0, joined: 0, peers: new Map(), mic: null, muted: false,
      talking: false, writing: 0, others: false, played: 0, speech: Promise.resolve(), voices: [], playing: null, spoken: [] };
    live = me;
    $("call").hidden = false;
    $("call-button").hidden = true;
    $("call-lines").replaceChildren();
    $("call-who").replaceChildren();
    $("call-mute").textContent = "Mute";
    callNote("Getting the voice models ready (the first time downloads about 170 MB)...");
    window.hub.call("prepareSpeech").then((r) => {
      if (live === me) callNote(r.ok ? "" : `The voice models did not load: ${r.error} You can still talk to people and type to the Claudes.`);
    });
    await openMic(me);
    poll(me);
  } catch (e) {
    say(e.message, true);
  } finally {
    entering = false;
  }
}

function exit(tell = true) {
  const me = live;
  if (!me) return;
  live = null;
  $("call").hidden = true;
  for (const peer of me.peers.values()) drop(peer);
  me.mic?.getTracks().forEach((t) => t.stop());
  me.context?.close();
  stopVoice(me);
  me.speaker?.close();
  window.hub.call("endSpeech");
  if (tell) hubCall("leave").catch(() => {});
}

async function openMic(me) {
  try {
    me.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch {
    callNote("No microphone, so you can listen and type. Check Windows Settings > Privacy > Microphone.");
    return;
  }
  if (live !== me) return me.mic.getTracks().forEach((t) => t.stop());
  listen(me);
}

/** Cuts the microphone into sentences by its silences, and sends each to be written down. */
function listen(me) {
  me.context = new AudioContext({ sampleRate: 16000 });
  const source = me.context.createMediaStreamSource(me.mic);
  const tap = me.context.createScriptProcessor(2048, 1, 1);
  const silent = me.context.createGain();
  silent.gain.value = 0;
  source.connect(tap).connect(silent).connect(me.context.destination);
  let before = []; // the moment before speech starts, so first syllables are not cut off
  let said = [];
  let loud = 0;
  let quietSince = 0;
  tap.onaudioprocess = (e) => {
    const frame = e.inputBuffer.getChannelData(0).slice();
    const level = Math.sqrt(frame.reduce((sum, v) => sum + v * v, 0) / frame.length);
    // While a Claude is talking, the microphone would hear it through the speakers and write it down as this person.
    if (me.muted || me.playing) {
      said = [];
      before = [];
      me.talking = false;
      return;
    }
    const now = performance.now();
    if (level > LOUD) {
      if (!said.length) [said, before, loud] = [before, [], 0];
      loud++;
      quietSince = 0;
    } else if (said.length) quietSince ||= now;
    if (!said.length) {
      before.push(frame);
      if (before.length > 3) before.shift();
      return;
    }
    said.push(frame);
    me.talking = loud >= 2;
    if ((quietSince && now - quietSince > END_QUIET_MS) || said.length * 2048 > 16000 * 25) {
      if (loud >= 3) write(me, said); // anything shorter is a click or a cough
      said = [];
      me.talking = false;
    }
  };
}

let writing = Promise.resolve(); // keeps sentences in the order they were said
function write(me, frames) {
  const audio = new Float32Array(frames.length * 2048);
  frames.forEach((f, i) => audio.set(f, i * 2048));
  const text = window.hub.call("transcribe", audio);
  me.writing++; // still this person's turn until their words are on the call
  writing = writing.then(async () => {
    const result = await text;
    if (live !== me) return;
    if (!result.ok) return callNote(`What you said was not written down: ${result.error}`);
    if (result.value) await hubCall("say", { text: result.value.slice(0, 2000) });
  }).catch(() => {}).finally(() => me.writing--);
}

async function poll(me) {
  while (live === me) {
    try {
      const news = await hubCall("poll", { after_line: me.line, after_signal: me.signal, talking: me.talking || me.writing > 0,
        played: me.played });
      if (live !== me) return;
      if (!news.on_call || (me.id && news.call.id !== me.id)) {
        say("The call ended.");
        return exit(false);
      }
      me.id = news.call.id;
      me.joined = news.call.humans.find((h) => h.name === me.name)?.joined ?? me.joined;
      me.others = news.call.humans.some((h) => h.name !== me.name && h.talking);
      for (const line of news.lines) {
        me.line = line.n;
        addLine(me, line);
      }
      connectPeople(me, news.call.humans);
      for (const signal of news.signals) {
        me.signal = signal.n;
        await receive(me, signal).catch(() => {});
      }
      showPeople(me, news.call);
    } catch { /* the server is away for a moment */ }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

function showPeople(me, call) {
  const chip = (text, busy) => el("li", busy ? "busy" : "", text);
  $("call-who").replaceChildren(
    ...call.humans.map((h) => {
      const peer = me.peers.get(h.name);
      const trouble = peer?.connection.connectionState === "failed" ? " (no audio: network blocked it)" : "";
      return chip(`${h.name === me.name ? "You" : h.name}${trouble}`, h.talking);
    }),
    ...call.claudes.map((c) => {
      const speaking = me.playing?.from === c.name;
      const label = c.label === c.name ? `${c.name}'s Claude` : `${c.label} · ${c.name}'s Claude`;
      return chip(c.thinking ? `${label} is thinking...` : label, speaking || c.thinking);
    }),
  );
  const floor = call.floor;
  const holder = !floor ? "" : floor.claude ? `${floor.who}'s Claude` : floor.who === me.name ? "You" : floor.who;
  $("call-floor").textContent = !floor ? "Floor is open" : floor.doing === "thinking" ? `${holder} has the floor (thinking)`
    : `${holder} ${holder === "You" ? "have" : "has"} the floor`;
  $("call-end").hidden = !(call.started_by === me.name || hosting);
  $("call-skip").hidden = !me.playing;
}

function addLine(me, line) {
  const feed = $("call-lines");
  const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
  const li = el("li");
  li.append(el("strong", "", line.claude ? `${line.from}'s Claude` : line.from), ` ${line.text}`);
  feed.append(li);
  if (atBottom) feed.scrollTop = feed.scrollHeight;
  // What was said before this person joined is shown, not read out.
  if (line.claude && line.n > me.joined) speak(me, line);
}

/** Each Claude keeps one voice for the whole call. */
function voiceOf(me, name) {
  if (!me.voices.includes(name)) me.voices.push(name);
  return [...name.toLowerCase()].reduce((sum, c) => sum + c.charCodeAt(0), 0);
}

/** A sentence at a time, so the voice starts while the rest is still being made. */
function speak(me, line) {
  const voice = voiceOf(me, line.from);
  for (const text of line.text.slice(0, 600).match(/.+?(?:[.!?]+(?=\s|$)|$)/g) ?? []) {
    if (text.trim()) say1(me, line, text.trim(), voice);
  }
  // Tells the hub the whole reply has been heard, which frees the floor for the next speaker.
  me.speech = me.speech.then(() => { me.played = line.n; });
}

/** Waits until no person is talking: a Claude never starts over anyone. */
async function quiet(me) {
  while (live === me && (me.talking || me.writing > 0 || me.others)) await new Promise((r) => setTimeout(r, 150));
}

function say1(me, line, text, voice) {
  const made = window.hub.call("synthesize", { text, voice });
  me.speech = me.speech.then(async () => {
    const result = await made;
    await quiet(me);
    // Skip drops the rest of that reply.
    if (live !== me || me.skipped === line.n) return;
    await new Promise((done) => {
      if (!result.ok) {
        // Windows' own voice, if the model is not available.
        const words = new SpeechSynthesisUtterance(text);
        words.onend = words.onerror = finish;
        me.playing = { from: line.from, n: line.n, stop: () => speechSynthesis.cancel() };
        speechSynthesis.speak(words);
      } else {
        me.speaker ??= new AudioContext();
        const { audio, rate } = result.value;
        const buffer = me.speaker.createBuffer(1, audio.length, rate);
        buffer.copyToChannel(audio, 0);
        const source = me.speaker.createBufferSource();
        source.buffer = buffer;
        source.connect(me.speaker.destination);
        source.onended = finish;
        me.playing = { from: line.from, n: line.n, stop: () => source.stop() };
        source.start();
      }
      $("call-skip").hidden = false;
      function finish() {
        me.playing = null;
        $("call-skip").hidden = true;
        done();
      }
    });
  }).catch(() => { me.playing = null; });
}

function stopVoice(me) {
  me.playing?.stop();
}

// Whoever joined later calls the ones already there.
function connectPeople(me, humans) {
  for (const [name, peer] of me.peers) {
    if (!humans.some((h) => h.name === name && h.joined === peer.joined)) {
      drop(peer);
      me.peers.delete(name);
    }
  }
  for (const h of humans) {
    if (h.name !== me.name && h.joined < me.joined && !me.peers.has(h.name)) offer(me, h).catch(() => {});
  }
}

function newPeer(me, name, joined) {
  const connection = new RTCPeerConnection(ICE);
  const audio = new Audio();
  audio.autoplay = true;
  connection.ontrack = (e) => {
    audio.srcObject = e.streams[0] ?? new MediaStream([e.track]);
    audio.play().catch(() => {});
  };
  const peer = { connection, audio, joined };
  me.peers.set(name, peer);
  return peer;
}

function drop(peer) {
  peer.connection.close();
  peer.audio.srcObject = null;
}

/** Sends this side's description once it has found its addresses, so one message each way is enough. */
async function send(me, to, connection) {
  if (connection.iceGatheringState !== "complete") {
    await new Promise((done) => {
      const timer = setTimeout(done, 3000);
      connection.addEventListener("icegatheringstatechange", () => {
        if (connection.iceGatheringState === "complete") (clearTimeout(timer), done());
      });
    });
  }
  await hubCall("signal", { to, data: JSON.stringify({ joined: me.joined, description: connection.localDescription }) });
}

async function offer(me, them) {
  const { connection } = newPeer(me, them.name, them.joined);
  if (me.mic) for (const track of me.mic.getTracks()) connection.addTrack(track, me.mic);
  else connection.addTransceiver("audio", { direction: "recvonly" });
  await connection.setLocalDescription(await connection.createOffer());
  await send(me, them.name, connection);
}

async function receive(me, { from, data }) {
  const { joined, description } = JSON.parse(data);
  if (description.type === "answer") {
    await me.peers.get(from)?.connection.setRemoteDescription(description);
    return;
  }
  const old = me.peers.get(from);
  if (old) drop(old);
  const { connection } = newPeer(me, from, joined);
  await connection.setRemoteDescription(description);
  if (me.mic) for (const track of me.mic.getTracks()) connection.addTrack(track, me.mic);
  await connection.setLocalDescription(await connection.createAnswer());
  await send(me, from, connection);
}

$("call-button").onclick = () => enter(seen ? "join" : "start");
$("ringing-accept").onclick = () => enter("join");
$("ringing-decline").onclick = () => {
  $("ringing").hidden = true;
  if (seen) seen.declined.push(myName);
  hubCall("decline").catch(() => {});
};
$("call-leave").onclick = () => exit();
$("call-end").onclick = () => hubCall("end").then(() => exit(false)).catch((e) => say(e.message, true));
$("call-skip").onclick = () => {
  if (!live?.playing) return;
  live.skipped = live.playing.n;
  stopVoice(live);
};
$("call-mute").onclick = () => {
  if (!live) return;
  live.muted = !live.muted;
  live.mic?.getTracks().forEach((t) => (t.enabled = !live.muted));
  $("call-mute").textContent = live.muted ? "Unmute" : "Mute";
};
$("call-type").onsubmit = (e) => {
  e.preventDefault();
  const text = $("call-text").value.trim();
  if (!text || !live) return;
  $("call-text").value = "";
  hubCall("say", { text }).catch((err) => callNote(err.message));
};

return showCall;
})();
