/**
 * notion-hooks: the public receiver for Notion integration webhooks (phase 2 of the Workspace
 * watcher). Not behind Cloudflare Access, because Notion can't log in, so it trusts nothing it
 * can't verify:
 *  - It answers POST /notion/<HOOK_PATH_SECRET> only (a Worker secret, part of the URL given to
 *    Notion); anything else is 404, and with no secret set everything is. The secret path keeps
 *    scanners from planting tokens or spending D1 calls.
 *  - Bodies are read as a byte stream and refused past 64 KB, chunked or not.
 *  - The one request it accepts without checking a signature is Notion's setup call, a body holding only
 *    `verification_token` (Notion signs it too, with the token itself, which proves nothing) (printable ASCII, no spaces). It is kept as a candidate (at most 5) for
 *    Robert to read from D1, paste into Notion and confirm with one SQL line (README); once one is
 *    confirmed, no more are accepted.
 *  - Every other request needs `X-Notion-Signature: sha256=<HMAC-SHA256 of the raw body bytes>`
 *    keyed with the confirmed token, checked in constant time. A candidate never signs: anyone who
 *    knew the URL could post one. Every refusal gives the same 401 text.
 *  - Each event keeps only its id, type, entity id and type, and time, for 30 days.
 */
import { type ChangeStore, d1Store } from "./changes-store.ts";

export interface HooksEnv {
  CHANGES?: D1Database;
  /** Worker secret: the last path segment of the URL Notion posts to. */
  HOOK_PATH_SECRET?: string;
}

export const MAX_BODY = 65_536;
export const MAX_CANDIDATES = 5;
export const RETENTION_DAYS = 30;

const reply = (status: number, message: string) => new Response(message, { status, headers: { "content-type": "text/plain" } });
const NOT_FOUND = () => reply(404, "not found");
/** One text for every refused request, so a refusal says nothing about the receiver's state. */
const REFUSED = () => reply(401, "refused");
const SIGNATURE = /^sha256=([0-9a-f]{64})$/i;
const TOKEN_FORMAT = /^[\x21-\x7e]{1,200}$/;

function hexBytes(hex: string): Uint8Array {
  return new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
}

/** Does `header` hold a valid sha256 HMAC of `raw` keyed with `token`? crypto.subtle.verify compares in constant time. */
export async function signatureMatches(raw: Uint8Array, header: string | null, token: string): Promise<boolean> {
  const m = SIGNATURE.exec(header?.trim() ?? "");
  if (!m) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, hexBytes(m[1]), raw);
}

/** The body's bytes, or null once it passes `max`; the stream is cancelled rather than read to the end. */
async function readCapped(request: Request, max: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length") ?? 0) > max) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const shortText = (v: unknown, max = 200): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
const parse = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
};

export async function handleHook(env: HooksEnv, request: Request, store: ChangeStore, now = Date.now()): Promise<Response> {
  const secret = env.HOOK_PATH_SECRET?.trim();
  const url = new URL(request.url);
  if (!secret || url.pathname !== `/notion/${secret}` || request.method !== "POST") return NOT_FOUND();
  const raw = await readCapped(request, MAX_BODY);
  if (!raw) return reply(413, "too large");
  const header = request.headers.get("x-notion-signature");
  const body = parse(raw);
  // Notion's one-time setup call: a body of only a verification_token. Notion sends an
  // X-Notion-Signature on it too (seen live, 2026-12-11), so the body's shape decides, not the header.
  // An event always has more keys, so the two can't be mistaken for each other.
  const setupToken = isObj(body) && Object.keys(body).length === 1 && typeof body.verification_token === "string" && TOKEN_FORMAT.test(body.verification_token) ? body.verification_token : null;

  if (header === null || setupToken !== null) {
    if (setupToken === null) return REFUSED();
    if ((await store.tokens()).some((t) => t.confirmed)) return REFUSED();
    if (!(await store.addCandidate(setupToken, new Date(now).toISOString(), MAX_CANDIDATES))) return reply(409, "too many candidates");
    return reply(200, "ok");
  }

  // Signed: check the header's shape before any store call, then only the confirmed token counts.
  if (header === null || !SIGNATURE.test(header.trim())) return REFUSED();
  const token = (await store.tokens()).find((t) => t.confirmed)?.token;
  if (!token || !(await signatureMatches(raw, header, token))) return REFUSED();

  if (body === undefined) return reply(400, "bad json");
  const entity = isObj(body) ? body.entity : undefined;
  const ts = isObj(body) && typeof body.timestamp === "string" ? Date.parse(body.timestamp) : NaN;
  if (!isObj(body) || !shortText(body.id) || !shortText(body.type, 100) || !isObj(entity) || !shortText(entity.id) || !shortText(entity.type, 50) || !Number.isFinite(ts)) {
    return reply(400, "not a Notion event");
  }
  await store.insertEvent({ event_id: body.id, type: body.type, entity_id: entity.id, entity_type: entity.type, ts: new Date(ts).toISOString() });
  return reply(200, "ok");
}

/** Delete events older than the retention window. */
export function purgeOld(store: ChangeStore, now = Date.now()): Promise<number> {
  return store.purge(new Date(now - RETENTION_DAYS * 86_400_000).toISOString());
}

export default {
  fetch: (request: Request, env: HooksEnv) => (env.CHANGES ? handleHook(env, request, d1Store(env.CHANGES)) : Promise.resolve(NOT_FOUND())),
  scheduled: (_event: ScheduledController, env: HooksEnv, ctx: ExecutionContext) => {
    if (env.CHANGES) ctx.waitUntil(purgeOld(d1Store(env.CHANGES)));
  },
} satisfies ExportedHandler<HooksEnv>;
