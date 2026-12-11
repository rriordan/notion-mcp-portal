/**
 * Agents often paste a Notion link where an id goes, and Notion answers 400 or 404. This turns
 * such a link into the dashed id: in the path, the query argument, the body's id keys, relation
 * values and filters, and mentions. It runs before the request is classified, cached or sent,
 * since a link's slashes would hide e.g. a /query path.
 */
import { type Env, notionRequest } from "./notion.ts";
import { matchTemplates } from "./ops.ts";

const ID_KEYS = new Set(["page_id", "database_id", "data_source_id", "block_id"]);
const NOTION_HOST = /^((www\.)?notion\.so|app\.notion\.com|([^.]+\.)*notion\.site)$/;
const ID = "[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** A whole id, 32-hex or dashed. */
const ANY_ID = new RegExp(`^(?:${ID})$`, "i");
/** The path segment that ends a page link: an id, alone or after the title slug's last dash. */
const ID_SEGMENT = new RegExp(`(?:^|-)(${ID})$`, "i");

function notionUrl(link: string): URL | undefined {
  if (!/^https?:\/\//i.test(link)) return undefined;
  try {
    const url = new URL(link);
    return NOTION_HOST.test(url.hostname) ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The dashed id a Notion link points to. For a block, a #fragment id wins. Then comes `p` (the
 * page open in a peek view), then the last path segment. `v` (the database view) is ignored.
 */
function idFromLink(link: string, url: URL, block: boolean): string {
  const fragment = url.hash.slice(1);
  const peek = url.searchParams.get("p");
  let id: string | undefined;
  if (block && fragment) {
    // A block link's #fragment that isn't an id is an error: falling back would act on the page.
    if (!ANY_ID.test(fragment)) throw new Error(`"${link}": the #fragment isn't a block id; pass the block's id`);
    id = fragment;
  }
  // A `p` that isn't an id is an error: falling back would act on the page behind the peek.
  else if (peek !== null) id = ANY_ID.test(peek) ? peek : undefined;
  else id = ID_SEGMENT.exec(url.pathname.replace(/\/+$/, "").split("/").pop() ?? "")?.[1];
  if (!id) {
    throw new Error(
      `"${link}" looks like a Notion link but has no page id (expected a 32-character or dashed id at the end of the link, or ?p=<id>)`,
    );
  }
  return id.replace(/-/g, "").toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

/** An API parameter in a link's own query: it would be dropped with the link's query, so it is refused. */
const API_PARAM = /[?&](filter_properties|page_size|start_cursor)=/;

/** How many characters of `text`, which starts with a URL, belong to the link itself. */
function linkLength(text: string): number {
  let end = /^https?:\/\/[^/?#]*/i.exec(text)![0].length;
  // Path segments up to the one holding the id; what follows it (/children, /query) is API path.
  for (let m; (m = /^\/([^/?#]*)/.exec(text.slice(end))); ) {
    end += m[0].length;
    // A workspace slug can end in hex too (notion.so/team-<id>/<page>): the id is the last such segment.
    const next = /^\/([^/?#]*)/.exec(text.slice(end));
    if (ID_SEGMENT.test(m[1]) && !(next && ID_SEGMENT.test(next[1]))) break;
  }
  // The link's own query string and fragment, possibly after a trailing slash.
  const tail = /^(?:\/(?=[?#]))?(\?[^/#]*)?(?:#[^/?]*)?/.exec(text.slice(end))!;
  // A query value may hold a "/" (utm_campaign=team/children), so where a link's query ends in a
  // path can't be known: "/children" may be API path or part of the query. A query runs to the
  // next "#" or the end, so if it holds a "/" anywhere, refuse rather than guess.
  if (tail[1] && /^\?[^#]*\//.test(text.slice(end + tail[0].indexOf("?")))) {
    throw new Error(
      `"${text.slice(0, end + tail[0].length)}…": this Notion link's query makes the path ambiguous; pass the bare id, or drop the link's ?query`,
    );
  }
  const len = end + tail[0].length;
  const ambiguous = (why: string) =>
    new Error(`"${text.slice(0, len)}…": ${why}; pass the bare id, and API parameters in the query argument`);
  // A "?" right after the #fragment belongs to the fragment; it isn't a block id, so don't guess.
  if (tail[0].includes("#") && text[len] === "?") throw ambiguous("this Notion link's #fragment runs into a ?query");
  // An API parameter in the link's query (pasting a link over an id in /v1/pages/<id>?filter_properties=…)
  // would be dropped with the link's own query.
  if (tail[1] && API_PARAM.test(tail[1])) {
    throw ambiguous("this Notion link's query holds an API parameter");
  }
  return len;
}

/** A link pasted percent-encoded, as some clients do with a URL inside a URL path. */
const ENCODED_SCHEME = /^https?%3A%2F%2F/i;

/** An encoded link decoded once (never twice); a malformed encoding is left as it is. */
function decodedOnce(value: string): string {
  if (!ENCODED_SCHEME.test(value)) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The dashed id a value names when it is a Notion link, raw or percent-encoded; else undefined. */
export function linkId(value: string, block: boolean): string | undefined {
  const link = decodedOnce(value.trim());
  const url = notionUrl(link);
  return url ? idFromLink(link, url, block) : undefined;
}

/**
 * When the whole path is a Notion link (raw or percent-encoded), the refusal that names the read to
 * make instead; undefined for anything else, so other URLs keep the usual "must start with /v1/".
 * Nothing is guessed or run: the caller decides between the page's Markdown and its properties.
 */
export function linkPathRefusal(path: string): string | undefined {
  const link = decodedOnce(path.trim());
  const url = notionUrl(link);
  if (!url) return undefined;
  const fragment = url.hash.slice(1);
  if (fragment && ANY_ID.test(fragment)) {
    const block = idFromLink(link, url, true);
    return `That is a Notion link, not an API path. Read the block with GET /v1/blocks/${block}/children (or GET /v1/blocks/${block} for the block itself). Nothing was sent.`;
  }
  const id = idFromLink(link, url, false);
  return `That is a Notion link, not an API path. Read the page with GET /v1/pages/${id}/markdown, or GET /v1/pages/${id} for its properties. Nothing was sent.`;
}

/** Converts raw links, then percent-encoded ones; `converted` gets the index of each segment that changed. */
function normalisePath(path: string, converted: number[]): string {
  const block = path.startsWith("/v1/blocks/");
  let out = path;
  for (;;) {
    // Only links in the path itself: one after the request's own "?" is a query value.
    const found = /^[^?#]*?\/(?=https?:\/\/)/i.exec(out);
    if (!found) break;
    const start = found[0].length;
    // Notion's rules for where a link ends apply only to Notion links; others pass through.
    if (!notionUrl(/^https?:\/\/[^/?#]*/i.exec(out.slice(start))![0])) break;
    const link = out.slice(start, start + linkLength(out.slice(start)));
    const url = notionUrl(link);
    if (!url) break;
    converted.push(out.slice(0, start).split("/").length - 1);
    out = out.slice(0, start) + idFromLink(link, url, block) + out.slice(start + link.length);
  }
  return normaliseEncodedPath(out, block, converted);
}

/** An encoded link has no real "/" or "?", so it is one whole segment: no guessing where it ends. */
function normaliseEncodedPath(path: string, block: boolean, converted: number[]): string {
  const end = path.search(/[?#]/);
  const segments = (end < 0 ? path : path.slice(0, end)).split("/");
  let changed = false;
  for (let i = 0; i < segments.length; i++) {
    // A raw link left in the path isn't a Notion one; what follows it is part of that link.
    if (/^https?:$/i.test(segments[i])) break;
    if (!ENCODED_SCHEME.test(segments[i])) continue;
    // Same rule as a raw link: an API parameter in the link's own query would be dropped silently.
    const url = notionUrl(decodedOnce(segments[i]));
    if (url && API_PARAM.test(url.search)) {
      throw new Error(`"${decodedOnce(segments[i])}": this Notion link's query holds an API parameter; pass the bare id, and API parameters in the query argument`);
    }
    const id = linkId(segments[i], block);
    if (id === undefined) continue;
    segments[i] = id;
    converted.push(i);
    changed = true;
  }
  return changed ? segments.join("/") + (end < 0 ? "" : path.slice(end)) : path;
}

type Key = string | number;

/**
 * Where a converted value came from a link and sits where a data source id goes. A database
 * link there is resolved to the database's data source by resolveDataSourceLinks.
 */
export type DataSourceSlot =
  | { in: "path"; index: number; id: string }
  | { in: "body"; at: Key[]; id: string }
  | { in: "query"; key: string; index?: number; id: string };

/**
 * Whether a body string at this key path holds an id, and whether the block rule (the #fragment
 * wins) applies. Besides the id keys, `extra` allows the relation and mention ids, and only those:
 * a bare `id` key anywhere else is never touched.
 */
function idSlot(at: Key[], extra: boolean): { block: boolean } | undefined {
  const [k1, k2, k3] = [at.at(-1), at.at(-2), at.at(-3)];
  if (typeof k1 === "string" && ID_KEYS.has(k1)) return { block: k1 === "block_id" };
  if (!extra) return undefined;
  // A relation property value: relation: [{ id }].
  if (k1 === "id" && typeof k2 === "number" && k3 === "relation") return { block: false };
  // A relation filter: { property, relation: { contains } }, nested in and/or at any depth, or a
  // view's quick filter: quick_filters: { Project: { relation: { contains } } }.
  if ((k1 === "contains" || k1 === "does_not_contain") && k2 === "relation" && (at.includes("filter") || at.includes("quick_filters"))) {
    return { block: false };
  }
  // A mention in rich text: mention: { page: { id } }.
  if (k1 === "id" && (k2 === "page" || k2 === "database" || k2 === "data_source") && k3 === "mention") return { block: false };
  return undefined;
}

/** Replaces links in id places at any depth. Returns the same value when nothing changed. */
function normaliseBody(value: unknown, at: Key[], extra: boolean, slots: DataSourceSlot[]): unknown {
  if (typeof value === "string") {
    const slot = idSlot(at, extra);
    if (!slot) return value;
    const id = linkId(value, slot.block);
    if (id === undefined) return value;
    if (at.at(-1) === "data_source_id") slots.push({ in: "body", at, id });
    return id;
  }
  if (!value || typeof value !== "object") return value;
  const array = Array.isArray(value);
  let changed = false;
  const entries = Object.entries(value).map(([k, v]) => {
    // The body's own metadata is a free-form map (POST /v1/sessions): its values are the caller's,
    // not ids. Deeper down, "metadata" may be a property's name (properties.metadata.relation).
    const next = k === "metadata" && at.length === 0 ? v : normaliseBody(v, [...at, array ? Number(k) : k], extra, slots);
    if (next !== v) changed = true;
    return [k, next] as const;
  });
  if (!changed) return value;
  return array ? entries.map(([, v]) => v) : Object.fromEntries(entries);
}

type Query = Record<string, unknown>;

/** Values under the id keys of the query argument; an array is mapped item by item. */
function normaliseQuery(query: Query | undefined, slots: DataSourceSlot[]): Query | undefined {
  if (!query) return query;
  let changed = false;
  const out: Query = { ...query };
  for (const [key, v] of Object.entries(query)) {
    if (!ID_KEYS.has(key)) continue;
    const one = (x: unknown, index?: number) => {
      if (typeof x !== "string") return x;
      const id = linkId(x, key === "block_id");
      if (id === undefined) return x;
      changed = true;
      if (key === "data_source_id") slots.push({ in: "query", key, ...(index === undefined ? {} : { index }), id });
      return id;
    };
    out[key] = Array.isArray(v) ? v.map((x, i) => one(x, i)) : one(v);
  }
  return changed ? out : query;
}

type IdRequest = { method?: string; path: string; body?: unknown; query?: Query };

/**
 * Turns Notion links into ids in the path, the query argument and the body's id places. When
 * `slots` is given, it receives each converted value that sits where a data source id goes.
 */
export function normaliseIds<R extends IdRequest>(req: R, slots: DataSourceSlot[] = []): R {
  const converted: number[] = [];
  const path = normalisePath(req.path, converted);
  if (converted.length) {
    const segments = path.split(/[?#]/)[0].split("/");
    const templates = matchTemplates(req.method, path).map((t) => t.split("/"));
    for (const index of converted) {
      if (templates.some((t) => t[index] === "{data_source_id}")) slots.push({ in: "path", index, id: segments[index] });
    }
  }
  const query = normaliseQuery(req.query, slots);
  // The markdown endpoints take Markdown text; only their id keys are looked at.
  const extra = !/\/markdown$/.test(path.split(/[?#]/)[0]);
  const body = normaliseBody(req.body, [], extra, slots);
  if (path === req.path && body === req.body && query === req.query) return req;
  return { ...req, path, body, ...(query === req.query ? {} : { query }) };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * The data source a database id stands for: its one data source, or undefined to keep the id as
 * given (it isn't a database, or Notion doesn't know it). Several is an error naming each.
 */
async function dataSourceOf(env: Env, id: string): Promise<string | undefined> {
  let db: unknown;
  try {
    db = await notionRequest(env, { method: "GET", path: `/v1/databases/${id}` });
  } catch (e) {
    const status = (e as { status?: unknown } | null)?.status;
    // 403: the integration may write without being allowed to read the database (insert-only);
    // the id is kept and the endpoint itself decides.
    if (status === 404 || status === 400 || status === 403) return undefined;
    throw e;
  }
  if (!isObj(db) || db.object !== "database" || !Array.isArray(db.data_sources)) return undefined;
  const sources = db.data_sources.filter(isObj);
  if (sources.length === 1 && typeof sources[0].id === "string") return sources[0].id;
  if (sources.length > 1) {
    const names = sources.map((s) => `"${typeof s.name === "string" ? s.name : "(untitled)"}" (${String(s.id)})`).join(", ");
    throw new Error(`the database link ${id} has ${sources.length} data sources: ${names}. Pass the data source id you mean`);
  }
  return undefined;
}

function setAt(value: unknown, at: Key[], to: unknown): unknown {
  if (!at.length) return to;
  const [head, ...rest] = at;
  if (Array.isArray(value)) return value.map((v, i) => (i === head ? setAt(v, rest, to) : v));
  const obj = value as Record<string, unknown>;
  return { ...obj, [head]: setAt(obj[head], rest, to) };
}

/** Most database links looked up in one call (each is a subrequest). */
export const MAX_LINK_LOOKUPS = 10;

/**
 * A database link where a data source id goes becomes the database's data source. Only values
 * that came from a link are looked up (a cached schema read), so a bare id costs nothing.
 */
export async function resolveDataSourceLinks<R extends IdRequest>(env: Env, req: R, slots: DataSourceSlot[]): Promise<R> {
  if (!slots.length) return req;
  const ids = new Set(slots.map((s) => s.id));
  // Each lookup is a subrequest (50 per call on Workers Free): refuse before any is spent.
  if (ids.size > MAX_LINK_LOOKUPS) {
    throw new Error(
      `${ids.size} Notion links sit where a data source id goes; at most ${MAX_LINK_LOOKUPS} are looked up per call. Nothing was sent; pass data source ids (GET /v1/databases/{id} → data_sources[])`,
    );
  }
  const found = new Map<string, string>();
  for (const id of ids) {
    const ds = await dataSourceOf(env, id);
    if (ds) found.set(id, ds);
  }
  if (!found.size) return req;
  let { path, body, query } = req;
  for (const slot of slots) {
    const ds = found.get(slot.id);
    if (!ds) continue;
    if (slot.in === "path") {
      const end = path.search(/[?#]/);
      const segments = (end < 0 ? path : path.slice(0, end)).split("/");
      segments[slot.index] = ds;
      path = segments.join("/") + (end < 0 ? "" : path.slice(end));
    } else if (slot.in === "body") {
      body = setAt(body, slot.at, ds);
    } else if (query) {
      const v = query[slot.key];
      query = { ...query, [slot.key]: slot.index === undefined ? ds : (v as unknown[]).map((x, i) => (i === slot.index ? ds : x)) };
    }
  }
  return { ...req, path, body, ...(query === req.query ? {} : { query }) };
}
