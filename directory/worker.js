// Public list of running Relay hubs. Entries vanish 90 s after their last announcement. Holds no passwords.
import { DurableObject } from "cloudflare:workers";

const TTL = 90_000;
const MAX = 200;
const reply = (body, status = 200) => Response.json(body, { status });

export class Directory extends DurableObject {
  servers = new Map(); // memory only: hubs re-announce every 30 s

  async fetch(request) {
    const now = Date.now();
    for (const [id, s] of this.servers) if (now - s.at > TTL) this.servers.delete(id);
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/servers") {
      return reply({ servers: [...this.servers.values()].map(({ name, url }) => ({ name, url })) });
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
    const ip = request.headers.get("cf-connecting-ip");
    const others = [...this.servers].filter(([id]) => id !== b.id).map(([, s]) => s);
    if (others.length >= MAX || others.filter((s) => s.ip === ip).length >= 3) return reply({ error: "List full" }, 429);
    if (others.some((s) => s.url === b.url)) return reply({ error: "Already listed" }, 409);
    this.servers.set(b.id, { secret: b.secret, name: b.name, url: b.url, ip, at: now });
    return reply({ ok: true });
  }
}

export default {
  fetch: (request, env) => env.DIRECTORY.get(env.DIRECTORY.idFromName("list")).fetch(request),
};
