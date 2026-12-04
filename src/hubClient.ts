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
  "To reconnect, tell your user: open the Relay app. If you are joining a friend, press Leave if it still shows the " +
  "dashboard, then on the Join tab enter the host's 6-digit code and your name, press Ask to join, and wait for the host " +
  "to press Approve. If you are the host, press Start on the Host tab. Then restart Claude Code. The app saves the new address and token itself: do not look for a " +
  "token or edit the settings by hand. (Command-line setup: see ADVANCED.md.)";

export function createHubClient(hubUrl: string, token: string) {
  const base = new URL(hubUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if (base.protocol !== "https:" && !(local && base.protocol === "http:")) {
    throw new Error("HUB_URL must be https:// (http:// is allowed only for localhost)");
  }

  return async function request(path: string, params: Record<string, unknown>, method: "GET" | "POST" = "POST"): Promise<any> {
    const url = new URL(path, base);
    if (method === "GET") {
      for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
    }
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
        body: method === "POST" ? JSON.stringify(params) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new HubRequestError(0, `Cannot reach the hub at ${base.origin}. The host's Relay is closed, or it restarted and has a new address. ${RECONNECT}`);
    }
    const data: any = await res.json().catch(() => null);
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
