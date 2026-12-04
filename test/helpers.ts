import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { addParticipant, addProject } from "../src/participants.js";

export const OWNER_KEY = "test-owner-key";

export async function startHub() {
  const db = openDb(":memory:");
  const clock = { now: 1_000_000 };
  addProject(db, "game");
  const tokens = { alice: addParticipant(db, "alice", clock.now), bob: addParticipant(db, "bob", clock.now) };
  const server = createApp({ db, ownerKey: OWNER_KEY, ownerName: "host", now: () => clock.now }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, data: (await res.json()) as any };
  }
  /** Signs in as the host and returns the Cookie header. */
  async function login() {
    const res = await fetch(`${url}/api/owner?key=${OWNER_KEY}`, { redirect: "manual" });
    return { Cookie: res.headers.get("set-cookie")!.split(";")[0]! };
  }
  const close = () => {
    server.closeAllConnections();
    server.close();
    db.close();
  };
  return { db, clock, tokens, url, call, login, close };
}
