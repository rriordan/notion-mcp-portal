/**
 * notion-hooks: the public receiver for Notion integration webhooks (phase 2 of the Workspace
 * watcher). Not behind Cloudflare Access, because Notion can't log in, so it trusts nothing it
 * can't verify:
 *  - POST /notion only; anything else is 404. Bodies over 64 KB are refused.
 *  - The one unsigned request it accepts is Notion's setup call, a body holding only
 *    `verification_token`. It is kept as a candidate (at most 5) for Robert to read from D1, paste
 *    into Notion and confirm with one SQL line (README); once one is confirmed, no more are accepted.
 *  - Every other request needs `X-Notion-Signature: sha256=<HMAC-SHA256 of the raw body>` keyed
 *    with the confirmed token, checked in constant time. A candidate never signs: anyone can post one.
 *  - Each event keeps only its id, type, entity id and type, and time, for 30 days.
 */
import { type ChangeStore, d1Store } from "./changes-store.ts";

export interface HooksEnv {
  CHANGES: D1Database;
}

export const MAX_BODY = 65_536;
export const MAX_CANDIDATES = 5;
export const RETENTION_DAYS = 30;
const PATH = "/notion";

const reply = (status: number, message: string) => new Response(message, { status, headers: { "content-type": "text/plain" } });

function hexBytes(hex: string): Uint8Array | null {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return null;
  return new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
}

/** Does `header` hold a valid sha256 HMAC of `raw` keyed with `token`? crypto.subtle.verify compares in constant time. */
export async function signatureMatches(raw: string, header: string | null, token: string): Promise<boolean> {
  const m = /^sha256=([0-9a-f]+)$/i.exec(header?.trim() ?? "");
  const sig = m ? hexBytes(m[1]) : null;
  if (!sig || sig.length !== 32) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, sig, new TextEncoder().encode(raw));
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const shortText = (v: unknown, max = 200): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

export async function handleHook(request: Request, store: ChangeStore, now = Date.now()): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== PATH || request.method !== "POST") return reply(404, "not found");
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY) return reply(413, "too large");
  const raw = await request.text();
  if (raw.length > MAX_BODY) return reply(413, "too large");
  const header = request.headers.get("x-notion-signature");

  if (!header) {
    // Notion's one-time setup call: only a verification_token, unsigned.
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return reply(401, "unsigned");
    }
    if (!isObj(body) || Object.keys(body).length !== 1 || !shortText(body.verification_token)) return reply(401, "unsigned");
    const tokens = await store.tokens();
    if (tokens.some((t) => t.confirmed)) return reply(401, "already verified");
    if (tokens.length >= MAX_CANDIDATES && !tokens.some((t) => t.token === body.verification_token)) return reply(409, "too many candidates");
    await store.addCandidate(body.verification_token, new Date(now).toISOString());
    return reply(200, "ok");
  }

  // Signed: only a token Robert confirmed counts. Anyone can post a candidate, so a candidate that
  // signed its own events would let them take the receiver over.
  const token = (await store.tokens()).find((t) => t.confirmed)?.token;
  if (!token) return reply(401, "no confirmed token yet");
  if (!(await signatureMatches(raw, header, token))) return reply(401, "bad signature");

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return reply(400, "bad json");
  }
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
  fetch: (request: Request, env: HooksEnv) => handleHook(request, d1Store(env.CHANGES)),
  scheduled: (_event: ScheduledController, env: HooksEnv, ctx: ExecutionContext) => {
    ctx.waitUntil(purgeOld(d1Store(env.CHANGES)));
  },
} satisfies ExportedHandler<HooksEnv>;
