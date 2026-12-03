/** Best-effort removal of secret-looking strings before anything reaches a browser. */
const R = "[REDACTED]";

const WHOLE: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /_\|WARNING:-DO-NOT-SHARE[^\s"']*/g, // .ROBLOSECURITY cookie
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, // JWT
  /\b(rly_|rbh_|sk-|sk_live_|sk_test_|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abprs]-|AIza)[\w-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/[^\s"']+/g,
];

// name = value, "name": "value", Authorization: Bearer value
const ASSIGNED =
  /((?:api[_-]?key|x-api-key|token|secret|passw(?:or)?d|pwd|authorization|cookie)["']?\]?\s*[:=]\s*["'`]?(?:(?:bearer|basic)\s+)?)([^\s"'`,;)}]{6,})/gi;
const BEARER = /\b(bearer\s+)([\w.~+/=-]{12,})/gi;

// Long random-looking runs (e.g. Roblox Open Cloud keys). Dots are excluded so Studio paths survive.
const LONG = /[A-Za-z0-9+/_-]{32,}={0,2}/g;
const looksRandom = (s: string) => /^[0-9a-f]+$/i.test(s) || (/\d/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s));

export function redact(text: string): string {
  let out = text;
  for (const re of WHOLE) out = out.replace(re, R);
  out = out.replace(ASSIGNED, `$1${R}`).replace(BEARER, `$1${R}`);
  return out.replace(LONG, (m) => (looksRandom(m) ? R : m));
}

export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as T;
  }
  return value;
}
