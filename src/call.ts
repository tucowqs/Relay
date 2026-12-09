import { HubError } from "./errors.js";

/**
 * The call: one per server, kept in memory (it ends if the hub restarts or changes host).
 *
 * People's voices go straight between their apps (WebRTC; the hub only passes the setup messages). What they say is
 * turned into text by their own app and posted here, which is how the Claudes hear it. A Claude's reply is posted as
 * text and every app reads it aloud.
 *
 * Possession: only one speaker has the floor at a time, and a Claude never interrupts. A Claude is given a turn only
 * when no person is talking and no other Claude is thinking or being heard. Its reply keeps the floor until every
 * person's app says it has finished playing it. (An app also holds a reply back while anyone is talking.)
 */
export interface Line { n: number; from: string; claude: boolean; text: string; at: number }
export interface Signal { n: number; from: string; data: string }
export interface Turn { turn: number; lines: Line[]; people: string[]; claudes: string[] }

/** Who has the floor right now: a person talking, or a Claude thinking about its reply or saying it. */
export interface Possession { who: string; claude: boolean; doing: "talking" | "thinking" | "speaking" }

interface Human { joined: number; seen: number; talkingUntil: number; played: number; signals: Signal[] }
interface Claude { label: string; seen: number; heard: number; spokeAt: number }
interface Call {
  id: number; startedBy: string; startedAt: number;
  humans: Map<string, Human>; declined: Set<string>; claudes: Map<string, Claude>;
  lines: Line[]; floor?: { who: string; turn: number; until: number; upTo: number };
  /** The reply being read aloud. `until` is the longest it is waited for, if an app never says it finished. */
  speaking?: { who: string; line: number; until: number };
  quietUntil: number; seq: number;
}

/** A person whose app has not asked for this long has left. */
export const HUMAN_GONE_MS = 15_000;
const CLAUDE_GONE_MS = 10_000;
/** How long a Claude may think before the floor passes on. */
export const FLOOR_MS = 60_000;
/** A pause after a person speaks, in case they are not done. */
export const PAUSE_MS = 1_200;
const TALKING_MS = 2_000;
const KEEP_LINES = 300;
const KEEP_SIGNALS = 200;
/** Added to the guess before a reply is given up on, for a slow computer making the voice. */
export const SPEAK_GRACE_MS = 15_000;

/** Roughly how long making this into speech and reading it aloud takes. */
export const speechMs = (text: string) => 2000 + text.split(/\s+/).length * 380;
/** Claudes may say this many things in a row before a person has to speak, so they cannot go on forever. */
export const chatterLimit = (claudes: number) => Math.min(8, Math.max(3, claudes * 2));

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const names = (text: string, name: string) => new RegExp(`(?<![\\w-])${escape(name)}(?![\\w-])`, "i").test(text);

export function createCalls(now: () => number) {
  let call: Call | undefined;
  let nextId = Math.floor(now() / 1000);

  /** The call, after dropping people who vanished. With nobody left on it, it is over. */
  function current(): Call | undefined {
    if (!call) return undefined;
    for (const [name, h] of call.humans) if (now() - h.seen > HUMAN_GONE_MS) call.humans.delete(name);
    for (const [name, c] of call.claudes) if (now() - c.seen > CLAUDE_GONE_MS && call.floor?.who !== name) call.claudes.delete(name);
    if (!call.humans.size) call = undefined;
    else settle(call);
    return call;
  }

  const talker = (c: Call) => [...c.humans].find(([, h]) => h.talkingUntil > now())?.[0];

  /** Frees the floor once everyone who was there for a reply has heard it all, leaving a gap for a person to cut in. */
  function settle(c: Call): void {
    const s = c.speaking;
    if (!s) return;
    const heard = [...c.humans.values()].every((h) => h.joined > s.line || h.played >= s.line);
    if (!heard && now() < s.until) return;
    c.speaking = undefined;
    c.quietUntil = Math.max(c.quietUntil, now() + PAUSE_MS);
  }

  function possession(c: Call): Possession | null {
    const person = talker(c);
    if (person) return { who: person, claude: false, doing: "talking" };
    if (c.speaking) return { who: c.speaking.who, claude: true, doing: "speaking" };
    if (c.floor && c.floor.until > now()) return { who: c.floor.who, claude: true, doing: "thinking" };
    return null;
  }

  const newHuman = (c: Call): Human => ({ joined: ++c.seq, seen: now(), talkingUntil: 0, played: 0, signals: [] });

  const live = () => {
    const c = current();
    if (!c) throw new HubError(404, "There is no call right now");
    return c;
  };

  const onCall = (who: string) => {
    const c = live();
    const human = c.humans.get(who);
    if (!human) throw new HubError(409, "You are not on the call");
    return { c, human };
  };

  function add(c: Call, from: string, claude: boolean, text: string): void {
    c.lines.push({ n: ++c.seq, from, claude, text, at: now() });
    if (c.lines.length > KEEP_LINES) c.lines.shift();
  }

  function join(who: string): void {
    const c = live();
    c.declined.delete(who);
    if (!c.humans.has(who)) c.humans.set(who, newHuman(c));
  }

  /** What everyone sees: who is on the call, whether or not they are on it themselves. */
  function info() {
    const c = current();
    if (!c) return null;
    return {
      id: c.id, started_by: c.startedBy, started_at: c.startedAt, floor: possession(c),
      humans: [...c.humans].map(([name, h]) => ({ name, joined: h.joined, talking: h.talkingUntil > now() })),
      declined: [...c.declined],
      claudes: [...c.claudes].map(([name, x]) => ({ name, label: x.label, thinking: c.floor?.who === name })),
    };
  }

  return {
    info,

    /** Starts a call, or joins the one already going. */
    start(who: string): void {
      if (!current()) {
        call = { id: ++nextId, startedBy: who, startedAt: now(), humans: new Map(), declined: new Set(), claudes: new Map(), lines: [], quietUntil: 0, seq: 0 };
        call.humans.set(who, newHuman(call));
      } else join(who);
    },
    join,
    decline(who: string): void {
      live().declined.add(who);
    },
    leave(who: string): void {
      call?.humans.delete(who);
      current();
    },
    end(who: string, isHost: boolean): void {
      const c = live();
      if (!isHost && c.startedBy !== who) throw new HubError(403, `Only ${c.startedBy} or the host can end the call for everyone`);
      call = undefined;
    },

    /** A person's app checks in: it gets new lines and the voice-setup messages sent to it. */
    poll(who: string, afterLine: number, afterSignal: number, talking: boolean, played = 0) {
      const c = current();
      const human = c?.humans.get(who);
      if (!c || !human) return { call: info(), on_call: false, lines: [], signals: [] };
      human.seen = now();
      human.talkingUntil = talking ? now() + TALKING_MS : 0;
      human.played = Math.max(human.played, played);
      // A reply held back while someone talks is still waiting to be heard.
      const s = c.speaking;
      if (talking && s) s.until = Math.max(s.until, now() + SPEAK_GRACE_MS);
      settle(c);
      human.signals = human.signals.filter((s) => s.n > afterSignal);
      return { call: info(), on_call: true, lines: c.lines.filter((l) => l.n > afterLine), signals: human.signals };
    },

    signal(who: string, to: string, data: string): void {
      const { c } = onCall(who);
      const other = c.humans.get(to);
      if (!other) return; // they just left
      other.signals.push({ n: ++c.seq, from: who, data });
      if (other.signals.length > KEEP_SIGNALS) other.signals.shift();
    },

    /** Something a person said (or typed). */
    say(who: string, text: string): void {
      const { c, human } = onCall(who);
      human.seen = now();
      human.talkingUntil = 0;
      add(c, who, false, text);
      c.quietUntil = Math.max(c.quietUntil, now() + PAUSE_MS);
    },

    /**
     * A Claude asks whether to speak. It is given a turn when there is something it has not heard, nobody else has
     * the floor, and it is next: one that was named goes first, otherwise whoever has been quiet longest.
     */
    turn(name: string, label: string): { call: number | null; turn: Turn | null } {
      const c = current();
      if (!c) return { call: null, turn: null };
      let me = c.claudes.get(name);
      if (!me) c.claudes.set(name, (me = { label, seen: now(), heard: 0, spokeAt: 0 }));
      me.seen = now();
      me.label = label;
      const none = { call: c.id, turn: null };
      if (c.floor && c.floor.until <= now()) {
        const holder = c.claudes.get(c.floor.who);
        if (holder) holder.heard = c.floor.upTo; // it never answered: do not offer it the same lines again
        c.floor = undefined;
      }
      if (c.floor || c.speaking || now() < c.quietUntil || talker(c)) return none;
      const lastPerson = c.lines.findLast((l) => !l.claude)?.n;
      if (lastPerson === undefined) return none;
      if (c.lines.filter((l) => l.claude && l.n > lastPerson).length >= chatterLimit(c.claudes.size)) return none;
      const waiting = [...c.claudes].filter(([who, x]) => c.lines.some((l) => l.n > x.heard && !(l.claude && l.from === who)));
      if (!waiting.length) return none;
      const latest = c.lines.at(-1)!.text;
      const named = ([who, x]: [string, Claude]) => Number(names(latest, who) || names(latest, x.label));
      waiting.sort((a, b) => named(b) - named(a) || a[1].spokeAt - b[1].spokeAt || a[0].localeCompare(b[0]));
      if (waiting[0]![0] !== name) return none;
      const turn = ++c.seq;
      c.floor = { who: name, turn, until: now() + FLOOR_MS, upTo: c.lines.at(-1)!.n };
      return { call: c.id, turn: { turn, lines: c.lines.filter((l) => l.n > me.heard), people: [...c.humans.keys()],
        claudes: [...c.claudes].map(([who, x]) => (x.label === who ? `${who}'s Claude` : `${x.label} (${who}'s Claude)`)) } };
    },

    /** The Claude with the floor answers; empty text means it has nothing to add. */
    reply(name: string, turn: number, text: string): { spoken: boolean } {
      const c = current();
      const me = c?.claudes.get(name);
      if (!c || !me || c.floor?.who !== name || c.floor.turn !== turn) return { spoken: false };
      me.heard = c.floor.upTo;
      me.seen = now();
      c.floor = undefined;
      if (!text) return { spoken: false };
      me.spokeAt = now();
      add(c, name, true, text);
      c.speaking = { who: name, line: c.seq, until: now() + speechMs(text) * 2 + SPEAK_GRACE_MS };
      return { spoken: true };
    },
  };
}
export type Calls = ReturnType<typeof createCalls>;
