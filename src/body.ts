/**
 * Some MCP clients (claude.ai among them) send notion_request's body as a JSON string,
 * sometimes encoded twice. Notion needs the object itself; sending the string makes it
 * reject the request with "invalid_json".
 */
export function parseBody(body: unknown): unknown {
  let value = body;
  // Unwrap up to three layers of JSON string encoding.
  for (let i = 0; i < 3 && typeof value === "string"; i++) {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error("body must be a JSON object (got a string that isn't valid JSON)");
    }
  }
  if (typeof value === "string") throw new Error("body must be a JSON object (got a string)");
  return unwrapNested(value);
}

/**
 * Some clients also stringify parts of the body, e.g. { "filter": "{\"property\":...}" } or
 * { "children": "[...]" }, and Notion answers "400 validation_error: body.filter should be an
 * object". A string is parsed in only two places:
 * - at the top level of the body, for the keys in TOP_LEVEL_KEYS;
 * - anywhere inside the filter subtree, for and, or and filter (compound filters).
 * A list is unwrapped only when every item is an object, and title only to a list.
 * Nothing else is unwrapped at depth. Matching key names at every depth kept hitting fields
 * Notion takes as plain text (property and option descriptions, a views API chart
 * configuration.caption), so rich_text, caption, description, nested children, property
 * values and filter values like equals: "[1,2]" all stay as sent.
 */
const TOP_LEVEL_KEYS = new Set(["filter", "sorts", "properties", "children", "parent", "icon", "cover", "title"]);
const FILTER_KEYS = new Set(["and", "or", "filter"]);
const MAX_DEPTH = 20;

/** Parses a JSON-looking string (up to three layers) to an object or array; otherwise undefined. */
function parseNested(s: string): object | undefined {
  let value: unknown = s;
  for (let i = 0; i < 3 && typeof value === "string"; i++) {
    const t = value.trim();
    // A leading quote is a further encoding layer; the end result must still be an object or array.
    if (!/^[{["]/.test(t)) return undefined;
    try {
      value = JSON.parse(t);
    } catch {
      // Left as the string: Notion's own error then names the field.
      return undefined;
    }
  }
  if (value === null || typeof value !== "object") return undefined;
  // Every list these keys take (sorts, children, title, and/or) holds objects, so a list of
  // anything else (a meeting note's plain-text title "[2025, 2026]") stays the string it was.
  if (Array.isArray(value) && !value.every(isObject)) return undefined;
  return value;
}

const isObject = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Top level only. Returns value itself when nothing changed, else a copy; never mutates the input. */
function unwrapNested(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  let out: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value)) {
    let next: unknown = item;
    if (typeof item === "string" && TOP_LEVEL_KEYS.has(key)) {
      const parsed = parseNested(item);
      // title is rich text, a list; a plain-text title (meeting notes) that looks like an object stays.
      if (parsed && (key !== "title" || (Array.isArray(parsed) && parsed.length > 0))) next = parsed;
    }
    if (key === "filter") next = unwrapFilter(next, 0);
    if (next !== item) (out ??= { ...value })[key] = next;
  }
  return out ?? value;
}

/** Inside a filter: parses string and, or and filter at any depth; same copy rules. */
function unwrapFilter(value: unknown, depth: number): unknown {
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    value.forEach((item, i) => {
      const next = unwrapFilter(item, depth + 1);
      if (next !== item) (out ??= value.slice())[i] = next;
    });
    return out ?? value;
  }
  let out: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value)) {
    let next: unknown = item;
    if (typeof item === "string" && FILTER_KEYS.has(key)) next = parseNested(item) ?? item;
    next = unwrapFilter(next, depth + 1);
    if (next !== item) (out ??= { ...value })[key] = next;
  }
  return out ?? value;
}

type Scalar = string | number | boolean;
type Query = Record<string, Scalar | Scalar[] | undefined>;

/**
 * Notion takes filter_properties only in the query string; in a body it answers
 * "400 validation_error: body.filter_properties should be not present". Agents put it in the
 * body often enough (a data source *query* reads like it wants the body) that the server moves
 * it to the query string, joined with any filter_properties already there.
 */
export function hoistFilterProperties<R extends { query?: Query; body?: unknown }>(req: R): R {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body) || !("filter_properties" in body)) return req;
  const { filter_properties: moved, ...rest } = body as Record<string, unknown>;
  const list = (v: unknown): Scalar[] => (v === undefined ? [] : Array.isArray(v) ? (v as Scalar[]) : [v as Scalar]);
  const merged = [...new Set([...list(req.query?.filter_properties), ...list(moved)])];
  return { ...req, query: { ...req.query, filter_properties: merged }, body: rest };
}
