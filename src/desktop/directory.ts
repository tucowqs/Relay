import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ROOT } from "../db.js";

/** The public server list (directory/worker.js). Set "directoryUrl" in package.json before building. */
export const directoryUrl = (): string =>
  String(process.env.HUB_DIRECTORY ?? JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).directoryUrl ?? "")
    .replace(/\/+$/, "");

// Anyone can publish to the list, so only quick-tunnel links are ever contacted.
export const tunnelUrl = z.string().regex(/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/);
const entry = z.object({ name: z.string().min(1).max(40), url: tunnelUrl });
export type Server = z.infer<typeof entry>;

async function request(url: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data.error === "string" ? data.error.slice(0, 200) : `Request failed (${res.status})`);
  return data;
}
const post = (url: string, body: object) =>
  request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export async function listServers(): Promise<Server[]> {
  const base = directoryUrl();
  if (!base) throw new Error("This build has no server list set up yet.");
  const { servers } = await request(`${base}/servers`);
  return z.array(z.unknown()).max(200).parse(servers).flatMap((s) => entry.safeParse(s).data ?? []);
}

export const announce = (id: string, secret: string, name: string, url: string) =>
  post(`${directoryUrl()}/announce`, { id, secret, name, url });
export const unannounce = (id: string, secret: string) => post(`${directoryUrl()}/remove`, { id, secret });

export const requestJoin = async (url: string, username: string) =>
  z.object({ id: z.string().regex(/^[\w-]{1,40}$/), secret: z.string().regex(/^[\w-]{20,100}$/) })
    .parse(await post(`${tunnelUrl.parse(url)}/api/join`, { username }));

export const joinStatus = (url: string, id: string, secret: string) =>
  request(`${tunnelUrl.parse(url)}/api/join/${id}`, { headers: { "x-join-secret": secret } });
