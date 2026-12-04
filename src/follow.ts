import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sha256 } from "./participants.js";

/**
 * Following a server when its host changes. A server keeps its 6-digit code while it moves from one computer to
 * another, and the directory says where the code is now. The directory is public, so before a token is sent to a new
 * address, that address must prove it already knows the token (only the same server, carried over, does).
 */

/** Addresses the directory may point to: quick tunnels, and this computer for tests. */
const ADDRESS = /^(https:\/\/[a-z0-9-]+\.trycloudflare\.com|http:\/\/127\.0\.0\.1:\d+)$/;
const post = (url: string, body: object) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "error",
    signal: AbortSignal.timeout(8000) });

/** Names a token in a proof request without giving away the token or its hash. */
export const proofId = (tokenHash: string) => sha256(tokenHash);
export const proof = (tokenHash: string, nonce: string) => createHmac("sha256", tokenHash).update(nonce).digest("hex");

/** True if the hub at this address already knows this token. */
export async function knowsToken(url: string, token: string): Promise<boolean> {
  const nonce = randomBytes(24).toString("base64url");
  const hash = sha256(token);
  try {
    const res = await post(`${url}/api/prove`, { who: proofId(hash), nonce });
    const got = Buffer.from(String(((await res.json()) as { proof?: unknown }).proof ?? ""));
    const want = Buffer.from(proof(hash, nonce));
    return res.ok && got.length === want.length && timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

/** The address the directory gives for a code: null if no server has it, undefined if the directory did not answer. */
export async function lookUp(directory: string, code: string): Promise<string | null | undefined> {
  try {
    const res = await fetch(`${directory}/lookup?code=${encodeURIComponent(code)}`, { redirect: "error", signal: AbortSignal.timeout(8000) });
    if (res.status === 404) return null;
    const url = ((await res.json()) as { url?: unknown }).url;
    return res.ok && typeof url === "string" && ADDRESS.test(url) ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Where the server with this code is now, if it is still the same server. */
export async function locate(directory: string, code: string, token: string): Promise<string | undefined> {
  const url = await lookUp(directory, code);
  return url && (await knowsToken(url, token)) ? url : undefined;
}
