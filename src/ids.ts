/**
 * Agents often paste a Notion link where an id goes, and Notion answers 400 or 404. This turns
 * such a link into the dashed id, both in the path and in the body's id keys. It runs before the
 * request is classified, cached or sent, since a link's slashes would hide e.g. a /query path.
 */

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
  if (tail[1] && /[?&](filter_properties|page_size|start_cursor)=/.test(tail[1])) {
    throw ambiguous("this Notion link's query holds an API parameter");
  }
  return len;
}

function normalisePath(path: string): string {
  const block = path.startsWith("/v1/blocks/");
  let out = path;
  for (;;) {
    // Only links in the path itself: one after the request's own "?" is a query value.
    const found = /^[^?#]*?\/(?=https?:\/\/)/i.exec(out);
    if (!found) return out;
    const start = found[0].length;
    // Notion's rules for where a link ends apply only to Notion links; others pass through.
    if (!notionUrl(/^https?:\/\/[^/?#]*/i.exec(out.slice(start))![0])) return out;
    const link = out.slice(start, start + linkLength(out.slice(start)));
    const url = notionUrl(link);
    if (!url) return out;
    out = out.slice(0, start) + idFromLink(link, url, block) + out.slice(start + link.length);
  }
}

/** Replaces links under id keys at any depth. Returns the same value when nothing changed. */
function normaliseBody(value: unknown, key = ""): unknown {
  if (typeof value === "string") {
    if (!ID_KEYS.has(key)) return value;
    const link = value.trim();
    const url = notionUrl(link);
    return url ? idFromLink(link, url, key === "block_id") : value;
  }
  if (!value || typeof value !== "object") return value;
  let changed = false;
  const entries = Object.entries(value).map(([k, v]) => {
    // metadata is a free-form map (POST /v1/sessions): its values are the caller's, not ids.
    const next = k === "metadata" ? v : normaliseBody(v, k);
    if (next !== v) changed = true;
    return [k, next] as const;
  });
  if (!changed) return value;
  return Array.isArray(value) ? entries.map(([, v]) => v) : Object.fromEntries(entries);
}

export function normaliseIds<R extends { path: string; body?: unknown }>(req: R): R {
  const path = normalisePath(req.path);
  const body = normaliseBody(req.body);
  return path === req.path && body === req.body ? req : { ...req, path, body };
}
