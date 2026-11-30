/**
 * notion_request preparation, and its dry run.
 *
 * `prepareRequest` turns the tool's arguments into the request that is sent. Real calls and dry
 * runs both use it, so a preview is exactly what would go out.
 *
 * `dryRun` previews a prepared request without sending it: the endpoint it matches, warnings
 * from a light check against the bundled spec, and, for an edit or delete, one GET of the target.
 * A dry run never sends anything but that GET (and, in preparation, the read that turns a database
 * link into its data source; and, for a query, page create or page update that names properties, the cached
 * schema read of its data source, for unknown-name warnings): no write, no requestWithRecovery, no retry of a
 * write, and so no schema-cache clear or schemaGen bump (only a non-GET does those).
 */
import { hoistFilterProperties, parseBody } from "./body.ts";
import { type DataSourceSlot, linkPathRefusal, normaliseIds, resolveDataSourceLinks } from "./ids.ts";
import { applyQuery, dataSourceOfCall, type Env, type NotionRequest, notionRequest, PAGE_UPDATE, readDataSourceSchema, requestUrl, spec } from "./notion.ts";
import { closestText, isKnown, listNames, type PropertySet, propertySet } from "./props.ts";
import { findOperation, type Op, OPS } from "./ops.ts";
import { guardedPageId, guardMatches } from "./recover.ts";
import { isReplayable } from "./shape.ts";
import { MAX_TEXT } from "./text.ts";

type Obj = Record<string, unknown>;
type Scalar = string | number | boolean;
type Query = Record<string, Scalar | Scalar[] | undefined>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface ToolRequest {
  method: NotionRequest["method"];
  path: string;
  query?: Query;
  body?: unknown;
  betas?: string[];
}

/**
 * The request as it will be sent: a JSON-string body unwrapped, filter_properties moved to the query,
 * Notion links turned into ids, and a database link where a data source id goes resolved to its
 * data source (one GET /v1/databases/{id} per such link; bare ids are never looked up).
 */
export async function prepareRequest(env: Env, args: ToolRequest): Promise<ToolRequest> {
  const { method, path, query, body, betas } = args;
  // A Notion link as the whole path is refused before anything (an encoded one would become a bare id).
  refuseLinkPath(path);
  // Pasted Notion links become ids first: the path is classified and cached by what is sent.
  const slots: DataSourceSlot[] = [];
  const linked = normaliseIds(hoistFilterProperties({ method, path, query, body: parseBody(body), ...(betas?.length ? { betas } : {}) }), slots);
  return resolveDataSourceLinks(env, linked, slots);
}

/** Throws notionRequest's refusal when the whole path is a Notion link. */
function refuseLinkPath(path: string): void {
  if (path.startsWith("/v1/")) return;
  const refusal = linkPathRefusal(path);
  if (refusal) throw new Error(refusal);
}

// ---------------------------------------------------------------------------
// Property names (warnings only; one cached schema read, only when the data source is known, and
// only after the path has passed the sender's checks)
// ---------------------------------------------------------------------------
/** Every `property` in a filter, through and/or at any depth, with where it sits. */
function filterProperties(filter: unknown, at: string, out: [string, string][], depth = 0): void {
  if (!isObj(filter) || depth > 20) return;
  if (typeof filter.property === "string") out.push([at, filter.property]);
  for (const key of ["and", "or"]) {
    list(filter[key]).forEach((f, i) => filterProperties(f, `${at}.${key}[${i}]`, out, depth + 1));
  }
}

/**
 * The property names a query, a page create or a page update names: [where, name]. filter_properties
 * is read from the query as it is sent: the path's own query string with `query` merged in (as
 * notionRequest does).
 */
function namedProperties(req: ToolRequest, url: URL): [string, string][] {
  const out: [string, string][] = [];
  const body = isObj(req.body) ? req.body : {};
  if (isPageWrite(req.method, url.pathname)) {
    if (isObj(body.properties)) for (const k of Object.keys(body.properties)) out.push(["body.properties", k]);
    return out;
  }
  filterProperties(body.filter, "filter", out);
  list(body.sorts).forEach((s, i) => {
    if (isObj(s) && typeof s.property === "string") out.push([`sorts[${i}]`, s.property]);
  });
  const sent = new URL(url);
  applyQuery(sent, req.query);
  for (const v of sent.searchParams.getAll("filter_properties")) out.push(["query filter_properties", v]);
  return out;
}

/** A page create (POST /v1/pages) or a page update (PATCH /v1/pages/{id}). */
function isPageWrite(method: string, path: string): boolean {
  return (method === "POST" && path === "/v1/pages") || (method === "PATCH" && PAGE_UPDATE.test(path));
}

/**
 * Unknown-name warnings, led by the data source's property list; past `budget` of them no "Closest"
 * is worked out (they'd be cut anyway), except for the first, which a cut always keeps. A page update is checked
 * against `page`, the page dry_run has already read; without it (the read failed) it isn't checked.
 */
async function propertyWarnings(env: Env, req: ToolRequest, url: URL, budget: number, page?: Obj): Promise<string[]> {
  const path = url.pathname;
  const isQuery = req.method === "POST" && /^\/v1\/(data_sources|databases)\/[^/]+\/query$/.test(path);
  if (!isQuery && !isPageWrite(req.method, path)) return [];
  if (req.method === "PATCH" && !page) return [];
  const named = namedProperties(req, url);
  if (!named.length) return [];
  let set: PropertySet | undefined;
  try {
    const ds = await dataSourceOfCall(env, req.method, path, req.body, page);
    if (!ds) return [];
    set = propertySet(await readDataSourceSchema(env, ds));
  } catch (e) {
    return [`property names not checked: the data source schema couldn't be read: ${message(e).slice(0, 200)}`];
  }
  if (!set) return [];
  const warnings: string[] = [];
  for (const [where, name] of named) {
    if (isKnown(set, name)) continue;
    // The first unknown name always gets its "Closest", even past the budget (it is kept when cut).
    const near = warnings.length < Math.max(1, budget - 1) ? closestText(set.names, name) : "";
    warnings.push(`${where}: "${name}" is not a property in this data source.${near}`);
  }
  if (warnings.length) warnings.unshift(`Properties in this data source: ${listNames(set.names)}.`);
  return warnings;
}

// ---------------------------------------------------------------------------
// Light spec check (warnings only; no validator, since Workers forbid `new Function`)
// ---------------------------------------------------------------------------
const MAX_REF_HOPS = 10;
const MAX_SCHEMA_DEPTH = 8;

/** A local $ref followed to what it names (a few hops at most). */
function deref(node: unknown): unknown {
  for (let i = 0; i < MAX_REF_HOPS && isObj(node) && typeof node.$ref === "string" && node.$ref.startsWith("#/"); i++) {
    node = node.$ref
      .slice(2)
      .split("/")
      .reduce<unknown>((acc, key) => (isObj(acc) ? acc[key] : undefined), spec);
  }
  return node;
}

type BodyShape = { keys: Set<string>; required: Set<string> };

/**
 * The top-level keys a request schema names: its own properties plus those of every oneOf, anyOf
 * and allOf branch. Required: its own and every allOf branch's, plus those every oneOf/anyOf
 * branch requires.
 */
function bodyShape(node: unknown, depth = 0): BodyShape {
  const out: BodyShape = { keys: new Set(), required: new Set() };
  const s = deref(node);
  if (!isObj(s) || depth > MAX_SCHEMA_DEPTH) return out;
  if (isObj(s.properties)) for (const k of Object.keys(s.properties)) out.keys.add(k);
  for (const k of list(s.required)) if (typeof k === "string") out.required.add(k);
  for (const part of list(s.allOf).map((p) => bodyShape(p, depth + 1))) {
    part.keys.forEach((k) => out.keys.add(k));
    part.required.forEach((k) => out.required.add(k));
  }
  for (const group of [s.oneOf, s.anyOf]) {
    const parts = list(group).map((p) => bodyShape(p, depth + 1));
    if (!parts.length) continue;
    parts.forEach((p) => p.keys.forEach((k) => out.keys.add(k)));
    for (const k of parts[0].required) if (parts.every((p) => p.required.has(k))) out.required.add(k);
  }
  return out;
}

/** The query parameter names an operation lists. */
function queryNames(op: Op): Set<string> {
  const names = new Set<string>();
  for (const p of list(op.raw.parameters)) {
    const r = deref(p);
    if (isObj(r) && r.in === "query" && typeof r.name === "string") names.add(r.name);
  }
  return names;
}

/**
 * update-a-block's spec names the block's fields with a placeholder `type` key, so a real block
 * edit ({ paragraph: … }, { to_do: … }) would always look unknown: its body keys aren't checked.
 */
const UNLISTED_BODY_KEYS = new Set(["update-a-block"]);

function specWarnings(op: Op, req: ToolRequest, pathParams: string[] = []): string[] {
  const warnings: string[] = [];
  const id = op.operationId ?? `${op.method} ${op.path}`;
  const known = queryNames(op);
  for (const name of new Set([...Object.keys(req.query ?? {}).filter((n) => req.query?.[n] !== undefined), ...pathParams])) {
    if (!known.has(name)) warnings.push(`query parameter "${name}" is not listed for ${id}`);
  }
  // An endpoint that takes only multipart data (file uploads) can't be called with a JSON body.
  if (multipartOnly(op)) {
    warnings.push(`${id} takes a multipart/form-data body, which notion_request can't send`);
    return warnings;
  }
  const body = req.body;
  if (body === undefined) {
    if (req.method !== "GET") {
      const missing = [...bodyShape(requestSchema(op)).required];
      if (missing.length) warnings.push(`no body, but ${id} requires ${missing.map((k) => `"${k}"`).join(", ")}`);
    }
    return warnings;
  }
  if (req.method === "GET") {
    warnings.push("a GET sends no body; it would be left out");
    return warnings;
  }
  if (!isObj(body)) {
    warnings.push("body should be a JSON object");
    return warnings;
  }
  const schema = requestSchema(op);
  if (schema === undefined) {
    if (Object.keys(body).length) warnings.push(`${id} takes no request body in the spec`);
    return warnings;
  }
  const shape = bodyShape(schema);
  // A schema that names no keys at all ({ type: "object" }) leaves every key open.
  if (shape.keys.size && !UNLISTED_BODY_KEYS.has(id)) {
    for (const k of Object.keys(body)) if (!shape.keys.has(k)) warnings.push(`body key "${k}" is not in the spec for ${id}`);
  }
  for (const k of shape.required) if (!(k in body)) warnings.push(`required body key "${k}" is missing`);
  return warnings;
}

function multipartOnly(op: Op): boolean {
  const rb = deref(op.raw.requestBody);
  const content = isObj(rb) && isObj(rb.content) ? rb.content : undefined;
  return !!content && "multipart/form-data" in content && !("application/json" in content);
}

function requestSchema(op: Op): unknown {
  const rb = deref(op.raw.requestBody);
  const content = isObj(rb) && isObj(rb.content) ? rb.content["application/json"] : undefined;
  return isObj(content) ? content.schema : undefined;
}

// ---------------------------------------------------------------------------
// Destructive shapes
// ---------------------------------------------------------------------------
function destructiveWarnings(req: ToolRequest, path: string): string[] {
  const warnings: string[] = [];
  const body = isObj(req.body) ? req.body : {};
  if (req.method === "DELETE" && /^\/v1\/blocks\/[^/]+\/?$/.test(path)) {
    warnings.push("DELETE /v1/blocks/{id} moves the block, and everything under it, to the trash; a child page block takes its page with it");
  }
  if (req.method === "PATCH") {
    if (body.in_trash === true) warnings.push("in_trash: true moves the target to the trash");
    if (body.archived === true) warnings.push("archived: true moves the target to the trash");
    if (/^\/v1\/data_sources\/[^/]+\/?$/.test(path) && isObj(body.properties)) {
      for (const [name, value] of Object.entries(body.properties)) {
        if (value === null) warnings.push(`properties["${name}"]: null removes the property "${name}" and its values from every row`);
      }
    }
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// Target
// ---------------------------------------------------------------------------
/** What a PATCH or DELETE changes: the page, block, database or data source its path names. */
const TARGET = /^\/v1\/(pages|blocks|databases|data_sources)\/([A-Za-z0-9-]+)(?:\/.*)?$/;

export interface Target {
  object: unknown;
  id: unknown;
  title?: string;
  type?: unknown;
  in_trash: unknown;
  last_edited_time: unknown;
}

const plain = (rich: unknown): string | undefined =>
  Array.isArray(rich)
    ? rich
        .map((t) => (isObj(t) ? (typeof t.plain_text === "string" ? t.plain_text : isObj(t.text) && typeof t.text.content === "string" ? t.text.content : "") : ""))
        .join("")
    : undefined;

function describeTarget(data: Obj): Target {
  let title: string | undefined;
  let type: unknown;
  if (data.object === "block") {
    type = data.type;
    const inner = typeof type === "string" ? data[type] : undefined;
    if (isObj(inner) && typeof inner.title === "string") title = inner.title;
  } else if (data.object === "page") {
    const prop = isObj(data.properties) ? Object.values(data.properties).find((p) => isObj(p) && p.type === "title") : undefined;
    title = isObj(prop) ? plain(prop.title) : undefined;
  } else {
    title = plain(data.title);
  }
  return {
    object: data.object,
    id: data.id,
    ...(title !== undefined ? { title } : {}),
    ...(type !== undefined ? { type } : {}),
    in_trash: data.in_trash ?? data.archived ?? null,
    last_edited_time: data.last_edited_time ?? null,
  };
}

// ---------------------------------------------------------------------------
// The dry run
// ---------------------------------------------------------------------------
export interface DryRunReply {
  dry_run: true;
  sent: false;
  request: { method: string; path: string; query?: Query; body?: unknown; betas?: string[] };
  operation_id: string | null;
  target: Target | null;
  checks: { endpoint: string; spec: string; target?: string; edit_guard?: string };
  warnings: string[];
  note?: string;
}

/** Most warnings listed; the rest are counted. */
const MAX_WARNINGS = 40;

/**
 * Preview `req` (already prepared) without sending it. Only a PATCH or DELETE reads anything:
 * one GET of its target. `expected` is the call's expect_last_edited_time, reported, never enforced.
 */
export async function dryRun(env: Env, req: ToolRequest, expected?: string, cap = MAX_TEXT): Promise<DryRunReply> {
  // The URL as the sender builds it, refused as the sender refuses it (before any read): "..",
  // "%2F" and a "?" in the path are read the same way here.
  const url = requestUrl(req.path);
  const path = url.pathname;
  const pathParams = [...new Set(url.searchParams.keys())];
  const opId = findOperation(req.method, path);
  const op = opId ? OPS.find((o) => o.operationId === opId && o.method === req.method) : undefined;
  const warnings: string[] = [];
  const checks: DryRunReply["checks"] = { endpoint: op ? "found" : "no such endpoint", spec: "not checked" };
  if (op) {
    const found = specWarnings(op, req, pathParams);
    checks.spec = found.length ? `${found.length} warning(s)` : "clean";
    warnings.push(...found);
  }

  let target: Target | null = null;
  let current: Obj | undefined;
  const read = isReplayable(req.method, path);
  const m = read ? null : TARGET.exec(path);
  if (!read) warnings.push(...destructiveWarnings(req, path));
  // The target is read first so a page update's property check reuses it; its warning still comes
  // after the property warnings.
  let unreadable: string | undefined;
  if (m && (req.method === "PATCH" || req.method === "DELETE")) {
    try {
      // Live for databases and data sources too: their cached schema may be minutes old.
      const data = await notionRequest(env, { method: "GET", path: `/v1/${m[1]}/${m[2]}`, noCache: true });
      if (!isObj(data)) throw new Error("the read returned no object");
      current = data;
      target = describeTarget(data);
      checks.target = "read";
    } catch (e) {
      checks.target = "unreadable";
      unreadable = `the target couldn't be read: ${message(e).slice(0, 200)}`;
    }
  }
  const propStart = warnings.length;
  const propWarnings = await propertyWarnings(env, req, url, MAX_WARNINGS - warnings.length, current);
  warnings.push(...propWarnings);
  if (unreadable) warnings.push(unreadable);

  if (expected !== undefined) {
    try {
      guardedPageId({ method: req.method, path }, expected);
      if (!current) checks.edit_guard = "unknown: the page couldn't be read";
      else if (guardMatches(current.last_edited_time, expected)) checks.edit_guard = "would pass";
      else {
        const at = typeof current.last_edited_time === "string" ? current.last_edited_time : "missing";
        checks.edit_guard = `would refuse: the page's last_edited_time is ${at}, not ${expected}`;
      }
    } catch (e) {
      checks.edit_guard = `would refuse: ${message(e)}`;
    }
  }

  // Past MAX_WARNINGS, the property list and the first unknown name are kept whatever comes before
  // them, so a dry run that found a misspelt property always says so; the rest keep their order.
  let shown = warnings;
  if (warnings.length > MAX_WARNINGS) {
    const keep = new Set<number>();
    for (let i = propStart; i < propStart + Math.min(2, propWarnings.length); i++) keep.add(i);
    let room = MAX_WARNINGS - keep.size;
    shown = warnings.filter((_, i) => keep.has(i) || room-- > 0);
    shown.push(`…and ${warnings.length - shown.length} more`);
  }
  const reply: DryRunReply = {
    dry_run: true,
    sent: false,
    request: {
      method: req.method,
      path: path + url.search,
      ...(req.query !== undefined ? { query: req.query } : {}),
      // A GET is sent without its body (the warning above says so).
      ...(req.body !== undefined && req.method !== "GET" ? { body: req.body } : {}),
      ...(req.betas?.length ? { betas: req.betas } : {}),
    },
    operation_id: opId ?? null,
    target,
    checks,
    warnings: shown,
  };
  return fitReply(reply, cap);
}

/**
 * The reply bounded to `cap` characters as whole JSON (a dry run has no offset to continue from):
 * the body, then the query, then the target title are summarised, then warnings are dropped from
 * the end, each step noted. target, checks and the request line always stay.
 */
function fitReply(reply: DryRunReply, cap: number): DryRunReply {
  const fits = () => JSON.stringify(reply).length <= cap;
  const notes: string[] = [];
  if (!fits() && reply.request.body !== undefined) {
    reply.request.body = summariseBody(reply.request.body);
    notes.push("request.body is summarised");
  }
  if (!fits() && reply.request.query !== undefined) {
    reply.request.query = { summarised: true, keys: Object.keys(reply.request.query).join(", ").slice(0, 500) };
    notes.push("request.query is summarised");
  }
  if (!fits() && reply.target?.title && reply.target.title.length > 200) {
    reply.target.title = `${reply.target.title.slice(0, 200)}…`;
    notes.push("target.title is shortened");
  }
  if (!fits()) {
    reply.warnings = reply.warnings.map((w) => (w.length > 300 ? `${w.slice(0, 300)}…` : w));
    const total = reply.warnings.length;
    while (!fits() && reply.warnings.length > 1) reply.warnings = reply.warnings.slice(0, Math.floor(reply.warnings.length / 2));
    if (reply.warnings.length < total) notes.push(`${total - reply.warnings.length} of ${total} warnings are left out`);
  }
  if (!fits()) reply.request.path = `${reply.request.path.slice(0, 500)}…`;
  if (notes.length) reply.note = `${notes.join("; ")} to fit the reply; everything else is as it would be sent`;
  return reply;
}

/** A body too long to show: its top-level keys, how many child blocks it adds, and its length. */
function summariseBody(body: unknown): Obj {
  const chars = JSON.stringify(body).length;
  return {
    summarised: true,
    ...(isObj(body) ? { keys: Object.keys(body) } : {}),
    ...(isObj(body) && Array.isArray(body.children) ? { children: body.children.length } : {}),
    chars,
  };
}
