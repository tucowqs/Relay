/**
 * How the app talks to the hub it hosts or joined. It signs in to the dashboard with the same token the person's
 * Claude uses, so nobody opens a browser or asks to join a second time, and it checks in as a standby that can take
 * over hosting.
 */
const SESSION = /^relay_session=[\w-]{20,100}$/;

/** The hub answered and no longer accepts this token or session. */
export class SessionEnded extends Error {}
/** Nothing answered, or something that is not the hub did (a tunnel whose hub is gone). */
export class HubAway extends Error {}
/** The hub is a version from before the app showed the dashboard. */
export class OldHub extends Error {}

export interface Hub { url: string; token: string }

async function call(url: string, headers: Record<string, string>, body?: object): Promise<Response> {
  try {
    return await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new HubAway();
  }
}

async function json(res: Response): Promise<any> {
  const data: any = await res.json().catch(() => null);
  if (!data) throw new HubAway();
  if (res.status === 401) throw new SessionEnded();
  if (!res.ok) throw new Error(typeof data.error === "string" ? data.error.slice(0, 200) : `Request failed (${res.status})`);
  return data;
}

const bearer = (hub: Hub) => ({ Authorization: `Bearer ${hub.token}` });

/** A dashboard session for the person behind this token, as a Cookie header value. */
export async function openSession(hub: Hub): Promise<string> {
  const res = await call(`${hub.url}/api/session`, bearer(hub), {});
  if (res.status === 404 && (await res.clone().json().catch(() => null))) throw new OldHub();
  await json(res);
  const session = res.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => SESSION.test(c));
  if (!session) throw new HubAway();
  return session;
}

/** Everything the dashboard shows: people, claims, messages and handoffs. */
export const readDashboard = async (url: string, session: string) => json(await call(`${url}/api/state`, { Cookie: session }));

/** A message typed by the person, sent under their own name. */
export const sendMessage = async (url: string, session: string, message: { to?: string | string[] | null; body: string; file_id?: string }) =>
  json(await call(`${url}/api/human-message`, { Cookie: session }, message));

/** What a person does on a call (callRoutes.ts). */
export const CALL_ACTS = ["start", "join", "decline", "leave", "end", "poll", "say", "signal"] as const;
export const callAct = async (url: string, session: string, what: (typeof CALL_ACTS)[number], body: object) =>
  json(await call(`${url}/api/human-call/${what}`, { Cookie: session }, body));

/** This person's Claude on a call: asks for a turn to speak, and answers one. */
export const callTurn = async (hub: Hub) => json(await call(`${hub.url}/api/call/turn`, bearer(hub), {}));
export const callReply = async (hub: Hub, turn: number, text: string) =>
  json(await call(`${hub.url}/api/call/reply`, bearer(hub), { turn, text }));

/** What a person can change on the job board, under their own name. */
export const BOARD_ACTS = ["job", "job/take", "job/close", "job/reassign", "approval"] as const;
export const boardAct = async (url: string, session: string, what: (typeof BOARD_ACTS)[number], body: object) =>
  json(await call(`${url}/api/human-${what}`, { Cookie: session }, body));

const TRANSFER_MS = 5 * 60_000;
const transfer = (url: string, init: RequestInit) =>
  fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TRANSFER_MS) }).catch(() => { throw new HubAway(); });

/** Uploads a file the person attached; returns the id to send it with. */
export async function uploadFile(url: string, session: string, name: string, data: Uint8Array): Promise<string> {
  const res = await transfer(`${url}/api/human-upload?name=${encodeURIComponent(name)}`,
    { method: "POST", headers: { Cookie: session, "Content-Type": "application/octet-stream" }, body: new Uint8Array(data) });
  return (await json(res)).file.id;
}

async function bytes(url: string, headers: Record<string, string>): Promise<Buffer> {
  const res = await transfer(url, { headers });
  if (!res.ok) await json(res); // throws with the hub's reason
  return Buffer.from(await res.arrayBuffer().catch(() => { throw new HubAway(); }));
}

export const fetchFile = (url: string, session: string, id: string) => bytes(`${url}/api/file/${id}`, { Cookie: session });

/** For a standby's copy of the server: the ids of all attached files, and each one's contents. */
export const replicaFiles = async (hub: Hub): Promise<string[]> =>
  (await json(await call(`${hub.url}/api/replica/files`, bearer(hub)))).files;
export const fetchReplicaFile = (hub: Hub, id: string) => bytes(`${hub.url}/api/replica/file/${id}`, bearer(hub));

/** Gives up this person's access. */
export const leaveServer = async (hub: Hub) => json(await call(`${hub.url}/api/leave`, bearer(hub), {}));

export interface StandbyReply { host: string | null; you: string; version: string; successors: string[]; project: string | null; public: boolean }

/** Checks in as ready (or not) to take over hosting. */
export const standBy = async (hub: Hub, canHost: boolean): Promise<StandbyReply> =>
  json(await call(`${hub.url}/api/standby`, bearer(hub), { can_host: canHost }));

/** The hub's database as a file image, with the version it is. */
export async function fetchReplica(hub: Hub): Promise<{ version: string; image: Buffer }> {
  const res = await call(`${hub.url}/api/replica`, bearer(hub));
  const version = res.headers.get("x-relay-version");
  if (!res.ok || !version) throw new HubAway();
  const image = Buffer.from(await res.arrayBuffer().catch(() => { throw new HubAway(); }));
  // Every SQLite file starts with this text; anything else is not a database.
  if (image.subarray(0, 15).toString() !== "SQLite format 3") throw new HubAway();
  return { version, image };
}
