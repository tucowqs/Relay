import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ROOT } from "../db.js";
import { sessionFrom } from "./viewer.js";

/** The server directory (directory/worker.js). Set "directoryUrl" in package.json before building. */
export const directoryUrl = (): string =>
  String(process.env.HUB_DIRECTORY ?? JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).directoryUrl ?? "")
    .replace(/\/+$/, "");

// Anyone can publish to the list, so only quick-tunnel links are ever contacted.
export const tunnelUrl = z.string().regex(/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/);
export const joinCode = z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code");
const entry = z.object({ name: z.string().min(1).max(40), url: tunnelUrl, code: joinCode });
export type Server = z.infer<typeof entry>;

async function send(url: string, init: RequestInit = {}): Promise<{ res: Response; data: any }> {
  const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data.error === "string" ? data.error.slice(0, 200) : `Request failed (${res.status})`);
  return { res, data };
}
const request = async (url: string, init?: RequestInit): Promise<any> => (await send(url, init)).data;
const post = (url: string, body: object) =>
  request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const NO_DIRECTORY = "This build has no server directory set up.";

export async function findServer(code: string): Promise<Server> {
  const base = directoryUrl();
  if (!base) throw new Error(NO_DIRECTORY);
  return entry.parse(await request(`${base}/lookup?code=${joinCode.parse(code)}`));
}

export async function listServers(): Promise<Server[]> {
  const base = directoryUrl();
  if (!base) throw new Error(NO_DIRECTORY);
  const { servers } = await request(`${base}/servers`);
  return z.array(z.unknown()).max(200).parse(servers).flatMap((s) => entry.safeParse(s).data ?? []);
}

/** Registers or refreshes a hub and returns its join code. */
export async function announce(server: { id: string; secret: string; name: string; url: string; public: boolean; code?: string }) {
  const reply = await post(`${directoryUrl()}/announce`, server);
  return z.object({ code: joinCode }, "The server directory is out of date").parse(reply).code;
}
export const unannounce = (id: string, secret: string) => post(`${directoryUrl()}/remove`, { id, secret });

// A new tunnel's address takes a while to work everywhere. These errors mean nothing was sent, so asking again is safe.
const NOT_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);
const notReady = (e: unknown) => NOT_SENT.has((e as { cause?: { code?: string } }).cause?.code ?? "");

export async function whenReachable<T>(work: () => Promise<T>, tries = 20, waitMs = 3000): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await work();
    } catch (e) {
      if (!notReady(e)) throw e;
      if (i >= tries) throw new Error("Could not reach the host. Wait a minute and try again.");
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

export const requestJoin = async (url: string, username: string) =>
  z.object({ id: z.string().regex(/^[\w-]{1,40}$/), secret: z.string().regex(/^[\w-]{20,100}$/) })
    .parse(await whenReachable(() => post(`${tunnelUrl.parse(url)}/api/join`, { username })));

/** The host's answer. Once approved it carries the Claude token and the dashboard session for this app. */
export async function joinStatus(url: string, id: string, secret: string) {
  const { res, data } = await send(`${tunnelUrl.parse(url)}/api/join/${id}`, { headers: { "x-join-secret": secret } });
  return { ...data, session: sessionFrom(res) };
}
