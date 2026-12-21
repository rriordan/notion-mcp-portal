/**
 * Shared pieces:
 *  - Env bindings
 *  - Cloudflare Access JWT verification (fail closed)
 *  - Authenticated Notion API request (token never leaves this Worker)
 */
import { createRemoteJWKSet, jwtVerify } from "jose";
import spec from "./notion-openapi.json" with { type: "json" };
import { betaHeader, betaHint } from "./beta.ts";
import { linkPathRefusal } from "./ids.ts";
import { findOperation } from "./ops.ts";
import { isKnown, propertyHintText, propertySet, trimMessageDot, unknownPropertyIn } from "./props.ts";
import { bodyText, type DoFetch, errorTag, FetchFailure, fetchWithRetry, isUncertainStatus, retryAdvice } from "./retry.ts";
import { isReplayable } from "./shape.ts";

export { spec };

export interface Env {
  /** Notion internal integration token (secret: `wrangler secret put NOTION_TOKEN`). */
  NOTION_TOKEN: string;
  /** e.g. "your-team.cloudflareaccess.com" */
  ACCESS_TEAM_DOMAIN: string;
  /** Application Audience (AUD) tag of the Access app protecting this Worker. */
  ACCESS_AUD: string;
  /**
   * Optional: Notion page ID of the workspace's governance README. When set, the
   * governance_bundle tool is registered; it resolves stores and guides from that page's tables.
   */
  GOVERNANCE_README_ID?: string;
  /**
   * Optional: data source IDs of the Workspace Map and Responsibilities. When both are set, the
   * workspace_impact tool is registered. SCHEDULED_JOBS_DATA_SOURCE_ID adds job names and status.
   */
  WORKSPACE_MAP_DATA_SOURCE_ID?: string;
  RESPONSIBILITIES_DATA_SOURCE_ID?: string;
  SCHEDULED_JOBS_DATA_SOURCE_ID?: string;
  /** Optional: the D1 database the notion-hooks receiver writes. With the map id set, workspace_changes is registered. */
  CHANGES?: D1Database;
  /** Optional: the Activity Log data source map-sync writes its nightly row to; unset = Worker log only. */
  ACTIVITY_LOG_DATA_SOURCE_ID?: string;
  /** Optional: Notion calls per map-sync cron invocation (default 40). */
  MAP_SYNC_BUDGET?: string | number;
  /**
   * Optional: read timeout per Notion call in ms (default 10000). Writes get 3 times as long, as
   * with the defaults (30000). Unset or invalid uses the defaults. The mock e2e config sets 300.
   */
  NOTION_TIMEOUT_MS?: string | number;
}

/** No reply (headers and body) within this long fails the attempt; a read is tried once more. */
export const READ_TIMEOUT_MS = 10_000;
/** Longer, so fewer writes end in "may have landed"; a write that times out is never re-sent. */
export const WRITE_TIMEOUT_MS = 30_000;

/** Longest delay setTimeout honours; a longer one (or Infinity) fires at once or never as meant. */
const MAX_TIMER_MS = 2_147_483_647;

export function timeoutFor(env: Env, idempotent: boolean): number {
  const n = Number(env.NOTION_TIMEOUT_MS);
  const scale = WRITE_TIMEOUT_MS / READ_TIMEOUT_MS;
  // Validated after scaling: a read timeout whose write timeout (×3) overflows the timer is invalid.
  const read = Number.isFinite(n) && n > 0 && n * scale <= MAX_TIMER_MS ? n : READ_TIMEOUT_MS;
  return idempotent ? read : read * scale;
}

export interface NotionRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | (string | number | boolean)[] | undefined>;
  body?: unknown;
  contentType?: string;
  rawBody?: boolean;
  /** Skip the schema-cache read (the live result is still stored, generation guard permitting). For reads that must be live. */
  noCache?: boolean;
  /** Opt-in Notion API betas, sent as the Notion-Beta header. Allowlisted in beta.ts. */
  betas?: string[];
  /** Runs before a 429 re-sends this request; throwing stops the retry (the edit guard uses it). */
  beforeRetry?: () => Promise<void>;
}

const NOTION_ORIGIN = "https://api.notion.com";
const DEFAULT_NOTION_VERSION = "2025-09-03";

// ---------------------------------------------------------------------------
// Notion-Version per operation (some endpoints, e.g. /markdown, need a newer one)
// ---------------------------------------------------------------------------
export type Spec = {
  paths: Record<string, Record<string, Record<string, unknown> & { parameters?: unknown[] }>>;
  components?: {
    parameters?: Record<string, { name?: string; schema?: { default?: string } }>;
    schemas?: Record<string, unknown>;
  };
};

type VersionRoute = { method: string; re: RegExp; version: string };

/** One route per operation, in spec order, with the version its Notion-Version parameter defaults to. */
export function buildVersionRoutes(s: Spec): VersionRoute[] {
  const routes: VersionRoute[] = [];
  for (const [path, ops] of Object.entries(s.paths)) {
    const re = new RegExp("^" + path.replace(/\{[^}]+\}/g, "[^/]+") + "$");
    for (const [method, op] of Object.entries(ops)) {
      let version = DEFAULT_NOTION_VERSION;
      for (const p of op?.parameters ?? []) {
        const param = p as { $ref?: string; name?: string; schema?: { default?: string } };
        const resolved = param.$ref
          ? s.components?.parameters?.[param.$ref.split("/").pop() ?? ""]
          : param;
        if (resolved?.name === "Notion-Version" && resolved.schema?.default) {
          version = resolved.schema.default;
        }
      }
      routes.push({ method: method.toUpperCase(), re, version });
    }
  }
  return routes;
}

const versionRoutes = buildVersionRoutes(spec as unknown as Spec);

/** The first matching route's version, else the default. */
export function notionVersionFor(method: string, path: string, routes: VersionRoute[] = versionRoutes): string {
  return (
    routes.find((r) => r.method === method && r.re.test(path))?.version ??
    DEFAULT_NOTION_VERSION
  );
}

// ---------------------------------------------------------------------------
// Cloudflare Access JWT check
// ---------------------------------------------------------------------------
let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

/** Returns the caller's email/sub if the Access JWT is valid, otherwise null. */
export async function verifyAccess(request: Request, env: Env): Promise<string | null> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null; // fail closed
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return null;
  const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
  jwks ??= createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer, audience: env.ACCESS_AUD });
    return (payload.email as string | undefined) ?? (payload.sub as string | undefined) ?? "unknown";
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Schema cache: GET /v1/databases/{id} and /v1/data_sources/{id} (no query string)
// are kept for a few minutes per Worker isolate, so repeated schema reads don't spend
// Notion's rate limit. A schema write (any non-GET to a database or data source other than a
// query, or a page create or update that sets properties) clears the whole cache, since a database
// write can change its data sources and a page write can add a select option to its parent. In-memory
// only: it needs no binding and is lost when the isolate is recycled, which is harmless.
//
// Generation guard: a schema write bumps `schemaGen` and clears the cache both before it is sent
// and once it has finished. A cacheable GET stores its result only if the generation is
// unchanged since it started, so a read that overlaps a write can't leave pre-write data cached.
//
// Unknown outcome: a schema write that times out, fails on the network or gets a 500/502/503/504/529 may still land in Notion
// later, after a read-back has refilled the cache with the old schema. So such a write turns the
// cache off for SCHEMA_TTL_MS: schema GETs neither read nor fill it (logged `cache: "suspect"`, or
// `bypass` for a noCache read, which doesn't fill it either).
// A later successful schema write doesn't end the window, since the earlier one may land after it.
// ---------------------------------------------------------------------------
/** How long a cached schema is served. One constant so it can be tuned from the `cache` log field. */
export const SCHEMA_TTL_MS = 5 * 60_000;
const SCHEMA_PATH = /^\/v1\/(databases|data_sources)\/[^/]+$/;
export const schemaCache = new Map<string, { data: unknown; expires: number }>();
let schemaGen = 0;
/** Until this time (ms) the schema cache is off, after a schema write whose outcome is unknown. */
let schemaSuspectUntil = 0;

/**
 * FOR TESTS ONLY. Empties the schema cache and ends any suspect window, so a test that fakes the
 * clock can't leave later tests reading `suspect`. `schemaGen` is left alone: it is only compared
 * with itself within one request, so its absolute value can't leak between tests.
 */
export function resetSchemaStateForTests(hintBudget = HINT_BUDGET_MS): void {
  schemaCache.clear();
  schemaSuspectUntil = 0;
  hintBudgetMs = hintBudget;
}

/**
 * Most time a property hint may add to a 400 Notion has already returned (its page, database and
 * schema reads each have their own timeout and retries). Past it the error goes back as it was;
 * a read still running is ignored.
 */
export const HINT_BUDGET_MS = 5_000;
let hintBudgetMs = HINT_BUDGET_MS;

function schemaCacheKey(method: string, url: URL): string | null {
  return method === "GET" && !url.search && SCHEMA_PATH.test(url.pathname) ? url.pathname : null;
}

/**
 * A write that can change a cached schema: a non-GET under /v1/databases/ or /v1/data_sources/,
 * except queries; or a page create (POST /v1/pages) or update (PATCH /v1/pages/{id}) whose body
 * sets properties, since a select or multi_select value Notion doesn't know yet becomes a new
 * option on the parent data source. Page writes without properties (archive, icon, cover, move,
 * content) don't touch a schema.
 */
export function isSchemaWrite(method: string, path: string, body?: unknown): boolean {
  if (method === "GET") return false;
  if (/^\/v1\/(databases|data_sources)\//.test(path)) return !path.endsWith("/query");
  const pageWrite = (method === "POST" && path === "/v1/pages") || (method === "PATCH" && /^\/v1\/pages\/[^/]+$/.test(path));
  if (!pageWrite) return false;
  const props = (body as { properties?: unknown } | null | undefined)?.properties;
  return typeof props === "object" && props !== null && !Array.isArray(props) && Object.keys(props).length > 0;
}

/**
 * How a cacheable schema GET was answered, logged as `cache` on its notion_call line:
 * hit (served from the cache), miss (no entry), expired (an entry past its TTL),
 * bypass (noCache asked for a live read), suspect (cache off after a schema write that timed out,
 * failed on the network or got a 500/502/503/504/529: read live, not stored).
 */
type CacheStatus = "hit" | "miss" | "expired" | "bypass" | "suspect";

/**
 * One structured line per Notion call, for Workers Logs: where the time goes (Notion, retries,
 * cache). Path only (no query string, body or headers), so no token or content is logged.
 */
export function logCall(fields: Record<string, unknown>): void {
  console.log({ event: "notion_call", ...fields });
}

/**
 * Why a failed call's outcome is unknown (a write may still land), or undefined if it isn't: a
 * reply_lost write landed (Notion sent 2xx), and any other HTTP error is final.
 */
export function unknownOutcome(e: unknown): "timeout" | "network" | "5xx" | undefined {
  if (e instanceof FetchFailure) return e.cls === "reply_lost" ? undefined : e.cls;
  const status = (e as { status?: unknown } | null)?.status;
  return isUncertainStatus(status) ? "5xx" : undefined;
}

// ---------------------------------------------------------------------------
// Authenticated Notion request (runs on the host, never in a sandbox)
// ---------------------------------------------------------------------------
/**
 * The URL a path is sent to, or the refusal the sender gives: it must start with /v1/ (a Notion link
 * gets the reads to make instead) and stay on api.notion.com. Dry runs use it too.
 */
export function requestUrl(path: string): URL {
  if (!path.startsWith("/v1/")) {
    throw new Error(linkPathRefusal(path) ?? `Path must start with /v1/ (got "${path}")`);
  }
  const url = new URL(path, NOTION_ORIGIN);
  if (url.origin !== NOTION_ORIGIN) throw new Error("Requests may only go to api.notion.com");
  return url;
}

/** `query` merged into the path's own query string as it is sent: a scalar replaces, an array appends. */
export function applyQuery(url: URL, query: NotionRequest["query"]): void {
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined) continue;
    // Arrays repeat the key, which is how Notion takes several filter_properties.
    if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, String(item));
    else url.searchParams.set(k, String(v));
  }
}

export async function notionRequest(env: Env, opts: NotionRequest): Promise<unknown> {
  const url = requestUrl(opts.path);
  // Validated before anything is sent: a malformed or unlisted flag never reaches Notion.
  const beta = betaHeader(opts.betas);
  applyQuery(url, opts.query);

  // A beta can change a response's shape, so beta reads neither use nor fill the schema cache.
  let cacheKey = beta ? null : schemaCacheKey(opts.method, url);
  const schemaWrite = isSchemaWrite(opts.method, url.pathname, opts.rawBody ? undefined : opts.body);
  let cache: { cache?: CacheStatus } = {};
  if (schemaWrite) {
    schemaGen++;
    schemaCache.clear();
  } else if (cacheKey) {
    const suspect = Date.now() < schemaSuspectUntil;
    if (opts.noCache || suspect) {
      // Read live. In the suspect window nothing is stored either, noCache included: a noCache read
      // of the old schema would otherwise outlive the window. A noCache read keeps the `bypass` label.
      cache = { cache: opts.noCache ? "bypass" : "suspect" };
      if (suspect) cacheKey = null;
    } else {
      const entry = schemaCache.get(cacheKey);
      if (entry && entry.expires > Date.now()) {
        logCall({ method: opts.method, path: url.pathname, cached: true, cache: "hit", ms: 0 });
        return entry.data;
      }
      cache = { cache: entry ? "expired" : "miss" };
    }
  }
  const gen = schemaGen;
  try {
    return await send(env, opts, url, beta, cacheKey, gen, cache);
  } catch (e) {
    // Outcome unknown (see unknownOutcome): a timeout, a network failure, or a 500/502/503/504/529
    // (the statuses retry.ts retries for reads). A reply_lost write landed (Notion sent 2xx), so it
    // needs only the clear below, like any finished write.
    if (schemaWrite && unknownOutcome(e)) schemaSuspectUntil = Date.now() + SCHEMA_TTL_MS;
    throw e;
  } finally {
    // A GET that overlapped this write may hold pre-write data: the bump stops one still in
    // flight from storing it, and the clear drops one that already finished and stored it.
    if (schemaWrite) {
      schemaGen++;
      schemaCache.clear();
    }
  }
}

/** Longest wait for the body of a non-2xx reply (see timedFetch). */
export const ERROR_BODY_CAP_MS = 2_000;

/**
 * One attempt for fetchWithRetry. A 2xx body is read inside the timed attempt, so a reply that
 * stalls mid-body is a timeout like one that never starts (retried for a read, logged either way).
 * A non-2xx body gets its own cap (ERROR_BODY_CAP_MS, or half of what is left of the attempt, so it
 * always ends before the attempt does); if it stalls or fails mid-way, the reply goes on with an
 * empty body, so a 429 or 5xx is still retried or reported from its status and Retry-After, not
 * as a timeout or network error.
 */
export function timedFetch(url: URL, init: RequestInit, timeoutMs: number): DoFetch {
  return async (signal, onHead) => {
    const started = Date.now();
    const r = await fetch(url, { ...init, signal });
    // Headers only: the text travels in bodyText, so the body is decoded once (here), not again.
    const out = new Response(null, { status: r.status, statusText: r.statusText, headers: r.headers });
    if (r.ok) {
      // Reported so a write whose body is then lost is known to have landed (reply_lost in retry.ts).
      onHead?.(out);
      bodyText.set(out, await r.text());
      return out;
    }
    bodyText.set(out, "");
    onHead?.(out); // the attempt's outcome from here on, even if its deadline comes mid-body
    const cap = Math.max(0, Math.min(ERROR_BODY_CAP_MS, (timeoutMs - (Date.now() - started)) / 2));
    bodyText.set(out, await readErrorBody(r.body, cap));
    return out;
  };
}

/** A reply's text: carried from timedFetch if it made the Response, else read from the body. */
export async function responseText(res: Response): Promise<string> {
  return bodyText.get(res) ?? (await res.text());
}

/**
 * The text of a non-2xx body, or "" if it doesn't finish within `capMs` or fails mid-way. An
 * abandoned body is cancelled, so it stops consuming the upstream stream while retries go on.
 */
async function readErrorBody(body: ReadableStream<Uint8Array> | null, capMs: number): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let resolveCap: (v: "cap") => void = () => {};
  const expired = new Promise<"cap">((resolve) => (resolveCap = resolve));
  const timer = setTimeout(() => resolveCap("cap"), capMs);
  let text = "";
  try {
    for (;;) {
      const read = reader.read();
      read.catch(() => {}); // a read that fails after the cap won must not be an unhandled rejection
      const next = await Promise.race([read, expired]);
      if (next === "cap") break;
      if (next.done) return text + decoder.decode();
      text += decoder.decode(next.value, { stream: true });
    }
  } catch {
    /* the body failed mid-way: go on without it */
  } finally {
    clearTimeout(timer);
  }
  reader.cancel().catch(() => {});
  return "";
}

async function send(
  env: Env,
  opts: NotionRequest,
  url: URL,
  beta: string | undefined,
  cacheKey: string | null,
  gen: number,
  cache: { cache?: CacheStatus },
): Promise<unknown> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.NOTION_TOKEN}`,
    "Notion-Version": notionVersionFor(opts.method, url.pathname),
  };
  if (beta) headers["Notion-Beta"] = beta;
  let body: BodyInit | undefined;
  if (opts.body !== undefined && opts.method !== "GET") {
    headers["Content-Type"] = opts.contentType ?? "application/json";
    body = opts.rawBody ? (opts.body as BodyInit) : JSON.stringify(opts.body);
  }

  const idempotent = isReplayable(opts.method, url.pathname);
  const betas = beta ? { betas: beta.split(",") } : {};
  const started = Date.now();
  let res: Response;
  let retries: number;
  const timeoutMs = timeoutFor(env, idempotent);
  try {
    ({ res, retries } = await fetchWithRetry(timedFetch(url, { method: opts.method, headers, body }, timeoutMs), { idempotent, timeoutMs, beforeRetry: opts.beforeRetry }));
  } catch (e) {
    const f = e instanceof FetchFailure ? e : undefined;
    logCall({
      method: opts.method,
      path: url.pathname,
      ...betas,
      cached: false,
      ...cache,
      ms: Date.now() - started,
      status: f?.status ?? 0,
      retries: f?.retries ?? 0,
      error: f?.cls ?? "network",
    });
    throw e;
  }
  const text = await responseText(res);
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* non-JSON body */
  }
  const err = data as { code?: string; message?: string };
  logCall({
    method: opts.method,
    path: url.pathname,
    ...betas,
    cached: false,
    ...cache,
    ms: Date.now() - started,
    status: res.status,
    retries,
    ...(res.ok ? {} : { code: err?.code }),
  });
  if (!res.ok) {
    // Surface Notion's error (code + message) so the model can self-correct.
    const hint = res.status === 400 ? await databaseHint(env, err?.message) : "";
    const propHint =
      res.status === 400 && err?.code === "validation_error" && !opts.rawBody
        ? await propertyHint(env, opts.method, url.pathname, opts.body, err?.message)
        : "";
    // `status` lets notionRequest tell a 5xx schema write (outcome unknown) from a final error.
    throw Object.assign(
      new Error(
        `Notion API ${res.status} ${err?.code ?? ""}: ${err?.message ?? text}`.trim() +
          errorTag(res.status, err?.code, retryAdvice(res.headers.get("Retry-After"), text), idempotent) +
          hint +
          propHint +
          (res.status === 400 ? betaHint(err?.message, opts.betas) : "") +
          (res.status === 400 && err?.code === "validation_error" && !opts.rawBody && opts.method !== "GET" ? jsonStringHint(opts.body, err?.message) : "") +
          (res.status === 400 && err?.code === "validation_error" ? schemaHint(opts.method, url.pathname) : ""),
      ),
      { status: res.status },
    );
  }
  // Stored only if no schema write started or finished since this read began (generation guard).
  if (cacheKey && gen === schemaGen) schemaCache.set(cacheKey, { data, expires: Date.now() + SCHEMA_TTL_MS });
  return data;
}

/** Names the endpoint's schema lookup, when exactly one operation in the spec matches the call. */
function schemaHint(method: string, path: string): string {
  const id = findOperation(method, path);
  return id ? ` For this endpoint's parameters and body schema, call notion_find_endpoints with operation_id=${id}.` : "";
}

/** Keys whose string values are free text (markdown, rich-text content), never a stringified object. */
const FREE_TEXT_KEYS = new Set(["content", "markdown", "plain_text"]);
/** Filter operands: their strings are compared as they are, so a JSON-looking one is a valid value. */
const FILTER_OPERAND_KEYS = new Set(["equals", "does_not_equal", "contains", "does_not_contain", "starts_with", "ends_with"]);
const MAX_JSON_HINTS = 3;

/**
 * parseBody unwraps JSON strings only at a few known keys (src/body.ts), because Notion takes
 * JSON-looking plain strings elsewhere. When Notion then rejects the body, point out up to three
 * strings that parse to an object or list, so the caller can resend them as real JSON. The body
 * sent is never changed here. Skipped: strings under `metadata`, free-text values, filter operands,
 * and a `text` string unless it parses to a rich-text `{ content }` object. When Notion's message
 * names body paths, only strings at those paths (or under them) are pointed out.
 */
export function jsonStringHint(body: unknown, message?: string): string {
  const named = message?.match(/body(?:\.[A-Za-z0-9_$-]+|\[\d+\])+/g) ?? [];
  const found: string[] = [];
  const walk = (value: unknown, path: string, key: string | undefined): void => {
    if (found.length >= MAX_JSON_HINTS) return;
    if (typeof value === "string") {
      if (key !== undefined && (FREE_TEXT_KEYS.has(key) || FILTER_OPERAND_KEYS.has(key))) return;
      const t = value.trim();
      if (!t.startsWith("{") && !t.startsWith("[")) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(t);
      } catch {
        return;
      }
      if (parsed === null || typeof parsed !== "object") return;
      if (key === "text" && (Array.isArray(parsed) || !("content" in parsed))) return;
      if (named.length && !named.some((n) => path === n || path.startsWith(`${n}.`) || path.startsWith(`${n}[`))) return;
      found.push(`${path} is a JSON ${Array.isArray(parsed) ? "list" : "object"} written as a string; if Notion expects ${Array.isArray(parsed) ? "a list" : "an object"} there, pass it as one, not as a string.`);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${path}[${i}]`, key));
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        if (k === "metadata") continue;
        walk(v, `${path}.${k}`, k);
      }
    }
  };
  if (body !== null && typeof body === "object") walk(body, "body", undefined);
  return found.map((h) => ` ${h}`).join("");
}

/** A data source's schema, through the schema cache (one GET per TTL) unless `noCache`. Throws as notionRequest does. */
export function readDataSourceSchema(env: Env, id: string, noCache = false): Promise<unknown> {
  return notionRequest(env, { method: "GET", path: `/v1/data_sources/${encodeURIComponent(id)}`, ...(noCache ? { noCache } : {}) });
}

/** A database's one data source (a cached read), or undefined if it has none or several. */
export async function onlyDataSourceOf(env: Env, databaseId: string): Promise<string | undefined> {
  const db = (await notionRequest(env, { method: "GET", path: `/v1/databases/${encodeURIComponent(databaseId)}` })) as {
    data_sources?: { id?: unknown }[];
  } | null;
  const sources = Array.isArray(db?.data_sources) ? db.data_sources : [];
  return sources.length === 1 && typeof sources[0]?.id === "string" ? sources[0].id : undefined;
}

/**
 * The data source a page parent names: its data_source_id, or a database_id's one data source
 * (a cached read; undefined if the database has several). Any other parent names none.
 */
async function dataSourceOfParent(env: Env, parent: unknown): Promise<string | undefined> {
  const p = parent as { data_source_id?: unknown; database_id?: unknown } | null | undefined;
  if (typeof p?.data_source_id === "string" && p.data_source_id) return p.data_source_id;
  if (typeof p?.database_id === "string" && p.database_id) return onlyDataSourceOf(env, p.database_id);
  return undefined;
}

/**
 * The data source whose properties a call names, when the call says which: a data source query or
 * update, a database query (its data source, if only one), a page create under a data source or a
 * database, or a page update (the page's parent; `page` is the page when the caller has already
 * read it, otherwise it is read once, uncached).
 */
export async function dataSourceOfCall(env: Env, method: string, path: string, body: unknown, page?: unknown): Promise<string | undefined> {
  let m: RegExpExecArray | null;
  if (method === "POST" && (m = /^\/v1\/data_sources\/([^/]+)\/query$/.exec(path))) return decodeURIComponent(m[1]);
  if (method === "PATCH" && (m = /^\/v1\/data_sources\/([^/]+)$/.exec(path))) return decodeURIComponent(m[1]);
  if (method === "POST" && path === "/v1/pages") return dataSourceOfParent(env, (body as { parent?: unknown } | null | undefined)?.parent);
  if (method === "PATCH" && (m = PAGE_UPDATE.exec(path))) {
    const current = page ?? (await notionRequest(env, { method: "GET", path: `/v1/pages/${m[1]}` }));
    return dataSourceOfParent(env, (current as { parent?: unknown } | null | undefined)?.parent);
  }
  if (method === "POST" && (m = /^\/v1\/databases\/([^/]+)\/query$/.exec(path))) return onlyDataSourceOf(env, decodeURIComponent(m[1]));
  return undefined;
}

/** A page update's path: PATCH /v1/pages/{id} (not its /markdown or /properties sub-paths). */
export const PAGE_UPDATE = /^\/v1\/pages\/([^/]+)$/;

/**
 * A 400 that names a property the data source doesn't have ("Could not find property with name or
 * id: X" and the like) gets the data source's property names and the closest one. The schema comes
 * through the schema cache; a cached schema that still has the rejected name is stale, so it is read
 * once more live, and if that one has it too no hint is given (it would recommend the rejected name).
 * If the schema can't be read, or the reads take longer than HINT_BUDGET_MS, the error stays as it was.
 */
async function propertyHint(env: Env, method: string, path: string, body: unknown, message: string | undefined): Promise<string> {
  const x = unknownPropertyIn(message);
  if (!x) return "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(""), hintBudgetMs);
  });
  try {
    return await Promise.race([propertyHintFor(env, method, path, body, x), late]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function propertyHintFor(env: Env, method: string, path: string, body: unknown, x: string): Promise<string> {
  try {
    const ds = await dataSourceOfCall(env, method, path, body);
    if (!ds) return "";
    let set = propertySet(await readDataSourceSchema(env, ds));
    if (set && isKnown(set, trimMessageDot(set.names, x))) {
      set = propertySet(await readDataSourceSchema(env, ds, true));
      if (set && isKnown(set, trimMessageDot(set.names, x))) return "";
    }
    if (!set?.names.length) return "";
    return propertyHintText(set.names, trimMessageDot(set.names, x));
  } catch {
    return "";
  }
}

const DATABASE_NOT_PAGE =/Provided ID ([0-9a-f-]{32,36}) is a database, not a page/i;

/**
 * A database id sent to a page endpoint (GET /v1/pages/{id}/markdown is the usual one) fails
 * with "is a database, not a page". The rows live in the database's data source, whose id the
 * caller rarely has, so look it up once (a cached schema read) and name the call to make.
 */
async function databaseHint(env: Env, message: string | undefined): Promise<string> {
  const id = message?.match(DATABASE_NOT_PAGE)?.[1];
  if (!id) return "";
  try {
    const db = (await notionRequest(env, { method: "GET", path: `/v1/databases/${id}` })) as {
      data_sources?: { id: string; name?: string }[];
    };
    const sources = db.data_sources ?? [];
    if (sources.length) {
      const list = sources.map((s) => `POST /v1/data_sources/${s.id}/query${s.name ? ` ("${s.name}")` : ""}`).join("; ");
      return ` Its rows: ${list}. Its schema: GET /v1/data_sources/{id}.`;
    }
  } catch {
    /* fall through to the generic hint */
  }
  return ` Read it with GET /v1/databases/${id}; query rows with POST /v1/data_sources/{id}/query using an id from its data_sources[].`;
}

export const NOTION_NOTES = `
Notion API notes:
- Paths start with /v1/ (e.g. /v1/search, /v1/pages/{id}). The Notion-Version header is set automatically.
- Databases are containers for data sources. Query rows with POST /v1/data_sources/{data_source_id}/query
  (get data source ids from GET /v1/databases/{database_id} -> data_sources[]).
- For readable page content prefer GET /v1/pages/{id}/markdown; edit it with PATCH /v1/pages/{id}/markdown.
- List endpoints paginate: pass start_cursor from next_cursor while has_more is true (page_size max 100).
- Row queries return format "values" by default; pass format "compact" for the full page objects. Other
  endpoints default to compact, where a Notion-hosted file's signed link is replaced by a marker: use format
  "raw" when you need the link.
- Return only the properties you need: query { filter_properties: ["Name", "Status"] } (names or ids)
  on data source queries and page reads. With the default "values" this is the cheapest way to read rows.
- A list too long for one reply is fetched again with a smaller page_size, so you still get whole rows and a
  next_cursor that skips nothing (page_size_reduced_to says what was used). Keep following next_cursor while
  has_more is true. Use filter_properties to fit more rows per reply.
- Other long results (such as page Markdown) end with "…[truncated … offset=N]": call again with the same
  arguments plus offset=N.
- A page create with no usable reply is looked up for you, never re-sent: read recovered_after or the error before creating it again.
- Only pages/databases shared with the Notion integration are visible.`;

/** Request gate. Returns a Response to short-circuit, or null to continue. */
export async function gate(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === "/health") return new Response("ok");
  const user = await verifyAccess(request, env);
  if (!user) return new Response("Unauthorized", { status: 401 });
  if (!env.NOTION_TOKEN) return new Response("NOTION_TOKEN secret is not set", { status: 500 });
  return null;
}
