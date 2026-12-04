import { renameSync, writeFileSync } from "node:fs";
import { knowsToken, lookUp } from "../follow.js";
import { fetchReplica, HubAway, standBy, type Hub, type StandbyReply } from "./viewer.js";

const TIMING = {
  check: 5_000,
  away: 10_000, // shorter gaps are hiccups
  look: 10_000, // the directory limits lookups per address
  turn: 20_000, // each app further down the line waits this much longer
};

/**
 * Keeps a joined server alive when its host leaves. While the host is up, this app checks in and keeps a copy of the
 * server's data. When the host is gone and its join code is free, the first app in line starts hosting from its copy
 * under the same code; the others find the code's new address and carry on there.
 */
export function createTakeover(opts: {
  directory: () => string;
  replicaFile: string;
  /** The server joined, or undefined when hosting or not joined. */
  joined: () => (Hub & { code: string }) | undefined;
  canHost: () => boolean;
  /** The server is at this address now. */
  moved: (url: string) => Promise<void>;
  /** Start hosting from the copy in replicaFile. */
  takeOver: (server: { code: string; project: string; public: boolean; host: string | null }) => Promise<void>;
  onChange: () => void;
  timing?: typeof TIMING; // tests run faster
}) {
  const ms = opts.timing ?? TIMING;
  let last: (StandbyReply & { code: string }) | undefined; // the host's latest answer
  let copy: { code: string; version: string } | undefined; // what replicaFile holds
  let awaySince: number | undefined;
  let freeSince: number | undefined;
  let looked = -Infinity;
  let busy = false;

  async function check(): Promise<void> {
    const at = opts.joined();
    if (!at) return void (last = awaySince = freeSince = undefined);
    try {
      const reply = await standBy(at, opts.canHost());
      const changed = JSON.stringify(reply.successors) !== JSON.stringify(last?.successors);
      last = { ...reply, code: at.code };
      awaySince = freeSince = undefined;
      if (copy?.code !== at.code || copy.version !== reply.version) {
        const { version, image } = await fetchReplica(at);
        writeFileSync(opts.replicaFile + ".new", image);
        renameSync(opts.replicaFile + ".new", opts.replicaFile); // never a half-written copy
        copy = { code: at.code, version };
      }
      if (changed) opts.onChange();
    } catch (e) {
      if (!(e instanceof HubAway)) return; // removed by the host, or an older host: nothing to follow
      const now = Date.now();
      awaySince ??= now;
      if (now - awaySince < ms.away || now - looked < ms.look) return;
      looked = now;
      const url = await lookUp(opts.directory(), at.code);
      if (url === undefined) return; // no internet here either
      if (url && url !== at.url) {
        if (await knowsToken(url, at.token)) await opts.moved(url);
        return;
      }
      if (url) return void (freeSince = undefined); // still listed: the host may be back in a moment
      freeSince ??= now;
      const place = last?.code === at.code ? last.successors.indexOf(last.you) : -1;
      if (place < 0 || copy?.code !== at.code || !last?.project || !opts.canHost()) return;
      if (now - freeSince >= place * ms.turn) await opts.takeOver({ code: at.code, project: last.project, public: last.public, host: last.host });
    }
  }

  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    await check().catch(() => {});
    busy = false;
  }, ms.check);
  timer.unref();

  /** Who hosts next if the host leaves, as far as this app knows; "you" is this app's own name. */
  const line = () => (last && opts.joined()?.code === last.code ? { successors: last.successors, you: last.you } : undefined);
  return { line, stop: () => clearInterval(timer) };
}
