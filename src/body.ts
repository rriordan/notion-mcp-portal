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
  return unwrapNested(value, 0);
}

/**
 * Some clients also stringify parts of the body, e.g. { "filter": "{\"property\":...}" } or
 * { "children": "[...]" }, and Notion answers "400 validation_error: body.filter should be an
 * object". Only keys where Notion never accepts a string are parsed, so page text (content),
 * url, name, markdown and filter values like equals: "{x}" stay strings even when they look
 * like JSON. description is left out: Notion takes it as plain text on a data source property
 * and on select, multi-select and status options, so a stringified database description
 * (a rich-text array) is not unwrapped.
 */
const JSON_ONLY_KEYS = new Set([
  "filter", "sorts", "and", "or", "properties", "children", "parent",
  "icon", "cover", "title", "rich_text", "caption",
]);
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
  return value !== null && typeof value === "object" ? value : undefined;
}

/** Returns value itself when nothing inside changed, else a copy; never mutates the input. */
function unwrapNested(value: unknown, depth: number): unknown {
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let out: unknown[] | undefined;
    value.forEach((item, i) => {
      const next = unwrapNested(item, depth + 1);
      if (next !== item) (out ??= value.slice())[i] = next;
    });
    return out ?? value;
  }
  let out: Record<string, unknown> | undefined;
  for (const [key, item] of Object.entries(value)) {
    let next: unknown = item;
    if (typeof item === "string" && JSON_ONLY_KEYS.has(key)) next = parseNested(item) ?? item;
    next = unwrapNested(next, depth + 1);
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
