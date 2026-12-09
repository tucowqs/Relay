import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { createJoin } from "../src/join.js";

test("join: approval, one-time token, dashboard session, rate limit", async () => {
  const db = openDb(":memory:");
  const join = createJoin({ project: "game", exists: () => false, issueToken: (n) => "token-for-" + n });
  const server = createApp({ db, join }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/join`;
  const ask = async (username: string, kind = "claude") => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, kind }) });
    return { status: res.status, data: (await res.json()) as any };
  };
  const check = async (r: any, secret = r.secret) => {
    const res = await fetch(`${url}/${r.id}`, { headers: { "x-join-secret": secret } });
    return { status: res.status, data: (await res.json()) as any };
  };
  try {
    const state = url.replace("/api/join", "/api/state");
    const a = (await ask("carol")).data;
    assert.equal((await ask("Carol")).status, 409);
    assert.deepEqual((await check(a)).data, { status: "pending" });
    assert.equal((await check(a, "wrong")).status, 404);
    join.decide(join.pending()[0]!.id, true);
    const { member_key, ...approved } = (await check(a)).data;
    assert.deepEqual(approved, { status: "approved", token: "token-for-carol", project: "game" });
    assert.match(member_key, /^[\w-]{20,100}$/, "the app is given a key to come back without asking");
    assert.equal((await check(a)).status, 404);

    const b = (await ask("dave")).data;
    join.decide(b.id, false);
    assert.deepEqual((await check(b)).data, { status: "denied" });

    const v = (await ask("erin", "dashboard")).data;
    const poll = () => fetch(`${url}/${v.id}`, { headers: { "x-join-secret": v.secret } });
    assert.equal((await poll()).headers.get("set-cookie"), null);
    join.decide(v.id, true);
    const cookie = (await poll()).headers.get("set-cookie")!.split(";")[0]!;
    assert.equal((await fetch(state, { headers: { Cookie: cookie } })).status, 200);
    assert.equal((await fetch(state)).status, 401);

    for (let i = 0; i < 6; i++) await ask("f" + i);
    assert.equal((await ask("late")).status, 429);
  } finally {
    server.closeAllConnections();
    server.close();
    db.close();
  }
});
