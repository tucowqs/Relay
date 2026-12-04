import { locate } from "./follow.js";

export class HubRequestError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/**
 * Told to Claude whenever the hub cannot be used, so it can tell its user what to do. There is no token to look up:
 * the Relay app writes the address and token into Claude Code's settings when the user joins or hosts.
 */
export const RECONNECT =
  "If another person's Relay app is open it takes over within a couple of minutes: try again then. Otherwise, to " +
  "reconnect, tell your user: open the Relay app. If you are joining a friend, press Leave if it still shows the " +
  "dashboard, then on the Join tab enter the host's 6-digit code and your name, press Ask to join, and wait for the host " +
  "to press Approve. If you are the host, press Start on the Host tab. Then try again: this session picks up the new " +
  "connection by itself, so restart Claude Code only if it still fails. The app saves the new address and token itself: do not look for a " +
  "token or edit the settings by hand. (Command-line setup: see ADVANCED.md.)";

/** Where to ask for the server's new address when its host changes: the directory and the server's join code. */
export interface Follow { directory: string; code: string }
const LOOK_AGAIN_MS = 30_000; // the directory limits lookups per address

export interface Saved { url: string; token: string; follow?: Follow }
/** Reads the connection as it is saved now, and says when it replaced the one in use. */
export interface Reload { saved: () => Saved | undefined; changed?: () => void }

function hubBase(url: string): URL {
  const base = new URL(url);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (base.protocol !== "https:" && !(local && base.protocol === "http:")) {
    throw new Error("HUB_URL must be https:// (http:// is allowed only for localhost)");
  }
  return base;
}

export function createHubClient(hubUrl: string, token: string, follow?: Follow, reload?: Reload) {
  let base = hubBase(hubUrl);
  let using = `${hubUrl} ${token}`;

  /** True if the user has joined again since: the app saved a new address or token, used from now on. */
  function rejoined(): boolean {
    const next = reload?.saved();
    if (!next || `${next.url} ${next.token}` === using) return false;
    try {
      base = hubBase(next.url);
    } catch {
      return false;
    }
    using = `${next.url} ${next.token}`;
    token = next.token;
    follow = next.follow;
    looked = -Infinity;
    reload?.changed?.();
    return true;
  }

  let looked = -Infinity;
  /** True if the server was found at another address, which is used from now on. */
  async function moved(): Promise<boolean> {
    if (!follow || Date.now() - looked < LOOK_AGAIN_MS) return false;
    looked = Date.now();
    const next = await locate(follow.directory, follow.code, token);
    if (!next || next === base.origin) return false;
    base = new URL(next);
    return true;
  }

  /** One try. No reply at all gives undefined; a reply that is not the hub's JSON (or a file) has no data. */
  async function attempt(path: string, params: Record<string, unknown>, method: "GET" | "POST", upload?: Buffer) {
    const url = new URL(path, base);
    if (method === "GET" || upload) {
      for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
    }
    try {
      const res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`,
          ...(method === "POST" ? { "Content-Type": upload ? "application/octet-stream" : "application/json" } : {}) },
        body: upload ? new Uint8Array(upload) : method === "POST" ? JSON.stringify(params) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(upload || path.startsWith("/api/file/") ? 5 * 60_000 : 20_000),
      });
      const name = res.headers.get("x-relay-name");
      if (res.ok && name !== null) {
        return { res, data: { name: decodeURIComponent(name), data: Buffer.from(await res.arrayBuffer()) } as any };
      }
      return { res, data: (await res.json().catch(() => null)) as any };
    } catch {
      return undefined;
    }
  }

  return async function request(path: string, params: Record<string, unknown>, method: "GET" | "POST" = "POST",
    upload?: Buffer): Promise<any> {
    let reply = await attempt(path, params, method, upload);
    // The user left and joined again while this session was open.
    if ((!reply?.data || reply.res.status === 401) && rejoined()) reply = await attempt(path, params, method, upload);
    // The host left: if someone took over, carry on there.
    if (!reply?.data && (await moved())) reply = await attempt(path, params, method, upload);
    if (!reply) {
      throw new HubRequestError(0, `Cannot reach the hub at ${base.origin}. The host's Relay is closed and nobody has taken over yet, or it restarted and has a new address. ${RECONNECT}`);
    }
    const { res, data } = reply;
    if (res.status === 401) {
      throw new HubRequestError(401, `The hub no longer accepts this session's token: the host restarted, or removed you. ${RECONNECT}`);
    }
    // An answer that is not the hub's own JSON comes from the tunnel, which is still up while the hub behind it is gone.
    if (!data) {
      throw new HubRequestError(res.status, `The hub at ${base.origin} is not answering (HTTP ${res.status}). The host's Relay is closed, or it restarted and has a new address. ${RECONNECT}`);
    }
    if (!res.ok) {
      const details = data?.details ? ` ${JSON.stringify(data.details)}` : "";
      throw new HubRequestError(res.status, `${data?.error ?? `Hub returned HTTP ${res.status}`}${details}`);
    }
    return data;
  };
}
