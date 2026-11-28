/**
 * Two safety nets for writes. Neither ever sends a write a second time.
 *
 *  - Create recovery: a page create (POST /v1/pages) with an unknown outcome (timeout, network
 *    failure, 502/503/504) is looked up under its parent by title, creating bot and creation time,
 *    so the caller doesn't have to hunt for it.
 *  - Edit guard: `expect_last_edited_time` reads the page just before a PATCH and refuses to send
 *    it if the page has changed. A check, not a lock.
 */
import { type Env, logCall, type NotionRequest, notionRequest, unknownOutcome } from "./notion.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Notion rounds created_time and last_edited_time down to the minute. */
const MINUTE_MS = 60_000;
const floorMinute = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
const pathOf = (path: string) => path.split("?")[0];
/** Ids that are safe to put into a path. */
const ID = /^[A-Za-z0-9-]+$/;

// ---------------------------------------------------------------------------
// Create recovery
// ---------------------------------------------------------------------------
export const MAX_TITLE = 200;
const QUERY_PAGE_SIZE = 10;
/** Pages of 100 child blocks read under a page parent: the first, plus at most 2 more. */
const MAX_CHILD_PAGES = 3;

export interface CreateTarget {
  kind: "data_source_id" | "database_id" | "page_id";
  id: string;
  /** Name (or id) of the title property, as the create's body gave it. */
  property: string;
  title: string;
}

/** The plain text of a title array in a request body, or null if a part has none (such as a mention). */
function joinTitle(items: unknown[]): string | null {
  let out = "";
  for (const item of items) {
    if (!isObj(item)) return null;
    const part = (isObj(item.text) ? item.text.content : undefined) ?? item.plain_text;
    if (typeof part !== "string") return null;
    out += part;
  }
  return out;
}

/** Where to look for the page a create body describes, or null when it can't be searched for. */
export function createTarget(body: unknown): CreateTarget | null {
  if (!isObj(body) || !isObj(body.parent) || !isObj(body.properties)) return null;
  const { parent, properties } = body;
  const kind = (["data_source_id", "database_id", "page_id"] as const).find((k) => typeof parent[k] === "string");
  if (!kind) return null;
  const id = parent[kind] as string;
  const candidates = kind === "page_id" ? [["title", properties.title] as const] : Object.entries(properties);
  for (const [property, value] of candidates) {
    if (!isObj(value) || !Array.isArray(value.title)) continue;
    const title = joinTitle(value.title);
    if (!ID.test(id) || !title?.trim() || title.length > MAX_TITLE) return null;
    return { kind, id, property, title };
  }
  return null;
}

/** The integration's bot user id, kept for the life of the isolate once read. */
let botId: string | undefined;

/** FOR TESTS ONLY. */
export function resetRecoveryStateForTests(): void {
  botId = undefined;
}

async function botUserId(env: Env): Promise<string> {
  if (botId) return botId;
  const me = (await notionRequest(env, { method: "GET", path: "/v1/users/me" })) as { id?: unknown } | null;
  if (typeof me?.id !== "string") throw new Error("GET /v1/users/me returned no id");
  return (botId = me.id);
}

type List = { results?: unknown[]; has_more?: boolean; next_cursor?: string | null };

/**
 * Pages (or child_page blocks) under the parent with this title, created no earlier than `since`.
 * `incomplete` means Notion had more to give than was read.
 */
async function search(env: Env, t: CreateTarget, since: number): Promise<{ found: Obj[]; incomplete: boolean }> {
  if (t.kind !== "page_id") {
    const collection = t.kind === "data_source_id" ? "data_sources" : "databases";
    const list = (await notionRequest(env, {
      method: "POST",
      path: `/v1/${collection}/${t.id}/query`,
      body: {
        filter: {
          and: [
            { property: t.property, title: { equals: t.title } },
            { timestamp: "created_time", created_time: { on_or_after: new Date(since).toISOString() } },
          ],
        },
        page_size: QUERY_PAGE_SIZE,
      },
    })) as List;
    if (!Array.isArray(list?.results)) throw new Error("the query returned no results list");
    const found = list.results.filter((r): r is Obj => isObj(r) && r.object === "page");
    return { found, incomplete: list.has_more === true };
  }
  const found: Obj[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_CHILD_PAGES; page++) {
    const list = (await notionRequest(env, {
      method: "GET",
      path: `/v1/blocks/${t.id}/children`,
      query: { page_size: 100, start_cursor: cursor },
    })) as List;
    if (!Array.isArray(list?.results)) throw new Error("the block list returned no results");
    for (const block of list.results) {
      if (!isObj(block) || block.type !== "child_page" || !isObj(block.child_page)) continue;
      if (block.child_page.title === t.title && Date.parse(String(block.created_time)) >= since) found.push(block);
    }
    cursor = list.has_more && list.next_cursor ? list.next_cursor : undefined;
    if (!cursor) break;
  }
  return { found, incomplete: cursor !== undefined };
}

type Outcome =
  | { outcome: "found"; page: Obj; note: string }
  | { outcome: "none" | "many" | "failed"; suffix: string };

/** A read error without its [class=…] tag, so the create's own class stays the only one. */
const shortReason = (e: unknown) => message(e).replace(/\s*\[class=[^\]]*\]/g, "").slice(0, 160);

async function lookup(env: Env, target: CreateTarget, sentAt: number): Promise<Outcome> {
  try {
    // One minute of slack before the minute the create was sent in, for rounding and clock drift.
    let { found, incomplete } = await search(env, target, floorMinute(sentAt) - MINUTE_MS);
    let unfiltered = "";
    if (found.length) {
      try {
        const bot = await botUserId(env);
        found = found.filter((p) => (p.created_by as { id?: unknown } | undefined)?.id === bot);
      } catch {
        unfiltered = " The integration's user couldn't be read, so pages created by others weren't ruled out.";
      }
    }
    if (found.length > 1) {
      const ids = found.map((p) => String(p.id)).join(", ");
      return { outcome: "many", suffix: ` Several matching pages: ${ids}. Keep one, trash the rest.${unfiltered}` };
    }
    // With results left unread, neither "none" nor "exactly one" can be claimed.
    if (incomplete) {
      const seen = found.length ? ` (one match so far: ${String(found[0].id)})` : "";
      throw new Error(`too many entries under the parent to check them all${seen}`);
    }
    if (!found.length) {
      return {
        outcome: "none",
        suffix: ` Checked the parent at ${new Date(Date.now()).toISOString()}: no matching page yet. It may still land; check again before resending.`,
      };
    }
    let page = found[0];
    if (target.kind === "page_id") {
      const id = String(page.id);
      try {
        page = (await notionRequest(env, { method: "GET", path: `/v1/pages/${id}` })) as Obj;
      } catch (e) {
        throw new Error(`found page ${id} but couldn't read it: ${shortReason(e)}`);
      }
    }
    return {
      outcome: "found",
      page,
      note:
        "The create got no usable reply. This page, with the same title and a matching creation time, was found under the parent; " +
        `the create was not re-sent.${unfiltered}`,
    };
  } catch (e) {
    return { outcome: "failed", suffix: ` (lookup failed: ${shortReason(e)})` };
  }
}

/**
 * Send a non-read request and shape its reply. For a page create with an unknown outcome, look for
 * the page: return it (with `recovered_after` and `note`) if exactly one matches, else throw the
 * original error, its class intact, with what the lookup saw appended.
 */
export async function requestWithRecovery(env: Env, req: NotionRequest, shape: (data: unknown) => unknown): Promise<unknown> {
  const sentAt = Date.now();
  let data: unknown;
  try {
    data = await notionRequest(env, req);
  } catch (e) {
    const isCreate = req.method === "POST" && /^\/v1\/pages\/?$/.test(pathOf(req.path));
    const after = isCreate ? unknownOutcome(e) : undefined;
    if (!after) throw e;
    const started = Date.now();
    const target = createTarget(req.body);
    const result = target ? await lookup(env, target, sentAt) : null;
    logCall({ event: "create_recovery", outcome: result?.outcome ?? "skipped", ms: Date.now() - started });
    if (!result) throw e;
    if (result.outcome !== "found") {
      (e as Error).message += result.suffix;
      throw e;
    }
    // First, so they survive if a long page is cut to fit the reply.
    return { recovered_after: after, note: result.note, ...(shape(result.page) as Obj) };
  }
  return shape(data);
}

// ---------------------------------------------------------------------------
// Edit guard
// ---------------------------------------------------------------------------
const GUARDED_PATH = /^\/v1\/pages\/([A-Za-z0-9-]+)(\/markdown)?\/?$/;
/** A date and time with a zone, so the comparison can't depend on the server's own. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * Throws unless `req` may go ahead: with `expected` set, only a page PATCH whose page was last
 * edited in that same minute. A failed read of the page throws its own error, so nothing is sent.
 */
export async function checkEditGuard(env: Env, req: { method: string; path: string }, expected?: string): Promise<void> {
  if (expected === undefined) return;
  const id = req.method === "PATCH" ? GUARDED_PATH.exec(pathOf(req.path))?.[1] : undefined;
  if (!id) {
    throw new Error(
      `expect_last_edited_time only works on PATCH /v1/pages/{id} and PATCH /v1/pages/{id}/markdown, not ${req.method} ${req.path}. Nothing was sent. [class=invalid_request; not retryable]`,
    );
  }
  const want = ISO_TIME.test(expected) ? Date.parse(expected) : NaN;
  if (!Number.isFinite(want)) {
    throw new Error(
      `expect_last_edited_time must be an ISO 8601 time with a zone, such as "2026-01-31T12:00:00.000Z" (got "${expected}"). Nothing was sent. [class=invalid_request; not retryable]`,
    );
  }
  const page = (await notionRequest(env, { method: "GET", path: `/v1/pages/${id}` })) as { last_edited_time?: unknown } | null;
  const current = page?.last_edited_time;
  if (typeof current === "string" && floorMinute(Date.parse(current)) === floorMinute(want)) return;
  throw new Error(
    `Edit guard: the page's last_edited_time is ${typeof current === "string" ? current : "missing"}, not ${expected}. Nothing was sent; read the page again before editing. [class=conflict; not sent]`,
  );
}
