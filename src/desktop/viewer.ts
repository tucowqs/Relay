/**
 * The dashboard inside the app. The app holds a dashboard session (the host's own, or the one a friend got when the
 * host approved them) and reads the hub with it, so nobody opens a browser or asks to join a second time.
 */
const SESSION = /^relay_session=[\w-]{20,100}$/;

/** The session a hub reply started, as a Cookie header value. */
export const sessionFrom = (res: Response): string | undefined =>
  res.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => SESSION.test(c));

/** The hub answered, and no longer knows this session. */
export class SessionEnded extends Error {}
/** Nothing answered, or something that is not the hub did (a tunnel whose hub is gone). */
export class HubAway extends Error {}

async function call(base: string, session: string, path: string, body?: object): Promise<any> {
  if (!SESSION.test(session)) throw new SessionEnded();
  let res: Response;
  try {
    res = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { Cookie: session, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new HubAway();
  }
  const data: any = await res.json().catch(() => null);
  if (!data) throw new HubAway();
  if (res.status === 401) throw new SessionEnded();
  if (!res.ok) throw new Error(typeof data.error === "string" ? data.error.slice(0, 200) : `Request failed (${res.status})`);
  return data;
}

/** Everything the dashboard shows: people, claims, messages and handoffs. */
export const readDashboard = (base: string, session: string) => call(base, session, "/api/state");

/** A message typed by the person, sent under the name they were let in as. */
export const sendMessage = (base: string, session: string, message: { to?: string | null; body: string }) =>
  call(base, session, "/api/human-message", message);

/** The host's own session, from the owner link that only works on the host's computer. */
export async function ownerSession(ownerUrl: string): Promise<string | undefined> {
  return sessionFrom(await fetch(ownerUrl, { redirect: "manual", signal: AbortSignal.timeout(8000) }));
}
