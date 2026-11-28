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
  if (block && ANY_ID.test(fragment)) id = fragment;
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
    if (ID_SEGMENT.test(m[1])) break;
  }
  // The link's own query string and fragment, possibly after a trailing slash.
  const tail = /^(?:\/(?=[?#]))?(\?[^/#]*)?(?:#[^/?]*)?/.exec(text.slice(end))!;
  end += tail[0].length;
  // A query value may hold a "/" (utm_campaign=team/docs), so the query may not end where it
  // seems to. If what follows still reads as query (an "=" or "&" before the next "?" or "#"),
  // refuse rather than guess: the rest of the query, a peek's p included, would become API path.
  if (tail[1] && /^\/[^?#]*[=&]/.test(text.slice(end))) {
    throw new Error(
      `"${text.slice(0, end)}…": this Notion link's query contains '/', so where it ends is ambiguous; pass the bare id instead`,
    );
  }
  return end;
}

function normalisePath(path: string): string {
  const block = path.startsWith("/v1/blocks/");
  let out = path;
  for (;;) {
    // Only links in the path itself: one after the request's own "?" is a query value.
    const found = /^[^?#]*?\/(?=https?:\/\/)/i.exec(out);
    if (!found) return out;
    const start = found[0].length;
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
    const next = normaliseBody(v, k);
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
