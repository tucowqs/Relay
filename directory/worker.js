// Running Relay hubs, each with a 6-digit join code. Public ones are listed; private ones are found only by code.
// Entries vanish 90 s after their last announcement. Holds no passwords.
import { DurableObject } from "cloudflare:workers";

const TTL = 90_000;
const MAX = 1000;
const MAX_LISTED = 200;
const LOOKUPS = 20; // per address per minute, to slow down guessing codes
const reply = (body, status = 200) => Response.json(body, { status });

export class Directory extends DurableObject {
  servers = new Map(); // memory only: hubs re-announce every 30 s
  lookups = new Map();

  async fetch(request) {
    const now = Date.now();
    for (const [id, s] of this.servers) if (now - s.at > TTL) this.servers.delete(id);
    const { pathname, searchParams } = new URL(request.url);
    const ip = request.headers.get("cf-connecting-ip");
    if (request.method === "GET" && pathname === "/servers") {
      const shown = [...this.servers.values()].filter((s) => s.public).slice(0, MAX_LISTED);
      return reply({ servers: shown.map(({ name, url, code }) => ({ name, url, code })) });
    }
    if (request.method === "GET" && pathname === "/lookup") {
      for (const [key, l] of this.lookups) if (now - l.since > 60_000) this.lookups.delete(key);
      const l = this.lookups.get(ip) ?? { count: 0, since: now };
      this.lookups.set(ip, l);
      if (++l.count > LOOKUPS) return reply({ error: "Too many tries; wait a minute" }, 429);
      const found = [...this.servers.values()].find((s) => s.code === searchParams.get("code"));
      return found ? reply({ name: found.name, url: found.url, code: found.code })
        : reply({ error: "No server has that code. Check it, and that the host is running." }, 404);
    }
    if (request.method !== "POST") return reply({ error: "Not found" }, 404);
    const text = await request.text();
    let b;
    try { b = JSON.parse(text.length < 1000 ? text : ""); } catch { return reply({ error: "Bad request" }, 400); }
    if (typeof b?.id !== "string" || typeof b.secret !== "string" || !/^[\w-]{8,64}$/.test(b.id) || b.secret.length < 20) {
      return reply({ error: "Bad request" }, 400);
    }
    const old = this.servers.get(b.id);
    if (old && old.secret !== b.secret) return reply({ error: "Not yours" }, 403);
    if (pathname === "/remove") {
      this.servers.delete(b.id);
      return reply({ ok: true });
    }
    if (pathname !== "/announce" || !/^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/.test(b.name) ||
        !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(b.url)) return reply({ error: "Bad request" }, 400);
    const others = [...this.servers].filter(([id]) => id !== b.id).map(([, s]) => s);
    if (others.length >= MAX || others.filter((s) => s.ip === ip).length >= 3) return reply({ error: "List full" }, 429);
    if (others.some((s) => s.url === b.url)) return reply({ error: "Already listed" }, 409);
    // A hub keeps the code it asks for unless someone else is using it.
    const taken = (code) => others.some((s) => s.code === code);
    let code = old?.code ?? (/^\d{6}$/.test(b.code) ? b.code : undefined);
    while (!code || taken(code)) code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
    // Older apps only announced public servers and send no flag.
    this.servers.set(b.id, { secret: b.secret, name: b.name, url: b.url, public: b.public !== false, code, ip, at: now });
    return reply({ ok: true, code });
  }
}

export default {
  fetch: (request, env) => env.DIRECTORY.get(env.DIRECTORY.idFromName("list")).fetch(request),
};
