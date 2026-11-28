/**
 * governance_bundle: everything an agent reads from Notion governance at session start, in one
 * call. The README, guides and Preferences rows are read live; store schemas may come from the
 * 5-minute schema cache (notion.ts) unless `fresh` is set. Stores and guides are resolved through the README's own tables (readme-tables.ts),
 * so no workspace IDs live in code. Names below are generic store and property roles; rename
 * them here if your workspace uses different ones.
 */
import type { NotionRequest } from "./notion.ts";
import { resolveGuide, resolveStore, type Resolved } from "./readme-tables.ts";
import { compactFields, type Field } from "./shape.ts";
import { MAX_TEXT } from "./text.ts";
import { propertyValue } from "./values.ts";

export const ACTIVITY_LOG = "Activity Log";
export const PREFERENCES = "Preferences";
export const STATUS = "Status";
export const ADOPTED = "Adopted";
export const SCOPE = "Scope";
export const WHOLE_WORKSPACE = "Whole workspace";
export const PREFERENCE_FIELDS = ["Preference", "Strength", "Scope"];

type Props = Record<string, { type?: string; multi_select?: { options?: unknown[] } }>;

/** The Scope property's option names, or null when the data source has no multi_select Scope. */
export function scopeOptions(dataSource: unknown): string[] | null {
  const p = ((dataSource as { properties?: Props })?.properties ?? {})[SCOPE];
  if (p?.type !== "multi_select" || !Array.isArray(p.multi_select?.options)) return null;
  return p.multi_select.options.map((o) => (typeof o === "string" ? o : String((o as { name?: unknown })?.name ?? "")));
}

/** One page of Adopted Preferences for `scope` plus Whole workspace (only Whole workspace when scope is null). */
export function preferencesRequest(dataSourceId: string, scope: string | null, cursor?: string): NotionRequest {
  const contains = (v: string) => ({ property: SCOPE, multi_select: { contains: v } });
  const scopePart = scope === null ? contains(WHOLE_WORKSPACE) : { or: [contains(scope), contains(WHOLE_WORKSPACE)] };
  return {
    method: "POST",
    path: `/v1/data_sources/${dataSourceId}/query`,
    query: { filter_properties: PREFERENCE_FIELDS },
    noCache: true,
    body: {
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
      filter: { and: [{ property: STATUS, select: { equals: ADOPTED } }, scopePart] },
    },
  };
}

/** The core sections, in output order. A call returns all of them unless `sections` says otherwise. */
export const SECTIONS = ["readme", "activity_log_fields", "preferences"] as const;
export type Section = (typeof SECTIONS)[number];

export interface BundleInput {
  scope?: string;
  guides?: string[];
  schemas?: string[];
  /** Core sections to return; omitted = all. [] returns only the named guides and schemas. */
  sections?: readonly Section[];
  /** Read store schemas live instead of from the 5-minute schema cache. */
  fresh?: boolean;
}

type Fields = { data_source_id: string; fields: Field[] };
type PreferenceRow = { Preference?: string; Strength?: string; Scope?: string[] };

export interface Bundle {
  errors: { section: string; message: string }[];
  readme?: { id: string; markdown: string | null };
  activity_log_fields?: Fields | null;
  preferences?: { scope: string | null; rows: PreferenceRow[] } | null;
  schemas?: Record<string, Fields | null>;
  guides?: Record<string, { id: string; markdown: string } | null>;
  /** What didn't fit in this reply, as the arguments of the call that returns it. */
  pending?: BundleInput;
}

export const README_TRUNCATED = "Notion marked the README truncated; tables past the cut can't be read";

type Markdown = { markdown?: unknown; truncated?: unknown; unknown_block_ids?: unknown[] };
type Query = { results?: { properties?: Record<string, unknown> }[]; has_more?: boolean; next_cursor?: string | null };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const unrendered = (d: Markdown): string[] =>
  Array.isArray(d?.unknown_block_ids) ? d.unknown_block_ids.map(String) : [];
/** Notion's note for blocks it couldn't render (often a child page or block not shared with the integration). */
const unrenderedNote = (what: string, ids: string[]) =>
  `Notion didn't render ${ids.length} block(s) of ${what} (not shared with the integration?): ${ids.join(", ")}`;

/**
 * Notion calls one bundle may have in flight. Tail protection: a bundle with every schema and guide
 * asked for would otherwise start about 9 at once, against Notion's per-integration rate limit.
 */
export const MAX_IN_FLIGHT = 4;
/**
 * Preferences pages (100 rows each) one bundle reads. Tail protection: with a cursor bug the walk
 * would loop forever, spending the rate limit.
 */
export const MAX_PREFERENCE_PAGES = 20;

/** Why a Preferences walk stopped early and how many rows it had read. */
type PagingStop = { stopped: string; read: number };
/** What fitBundle did with the preferences section the rows belong to. */
type RowsFate = "returned" | "dropped" | "pending";
/**
 * The paging `errors` entry, keyed to why it stopped, so fitBundle can reword it once it knows
 * whether the rows made it into the reply. Kept off the entry itself so the output is unchanged.
 */
const pagingStops = new WeakMap<object, PagingStop>();
const pagingMessage = ({ stopped, read }: PagingStop, fate: RowsFate) => {
  const n = read.toLocaleString("en-US");
  const what =
    fate === "returned"
      ? `returned the ${n} rows read`
      : fate === "dropped"
        ? "the rows were left out because the reply was over its size cap"
        : "the rows were left out of this reply to keep it under its size cap (the call in pending returns them)";
  return `Preferences paging stopped: ${stopped} after reading ${n} rows; ${what}`;
};

/**
 * `fn` with at most `max` calls running; the rest start in the order they were made. A slot is held
 * only while `fn` itself runs, so a follow-up call chained on a result can't deadlock.
 */
function limit<A, R>(fn: (arg: A) => Promise<R>, max: number): (arg: A) => Promise<R> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (arg) => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await fn(arg);
    } finally {
      // Hand the slot straight to the next in line, so a new call can't take it first.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/**
 * Fetch the README, then everything it points at in parallel (at most MAX_IN_FLIGHT calls at a
 * time). Throws only when the README can't be read; every other failure is a null section plus an
 * entry in `errors` (always the first key).
 */
export async function buildBundle(
  readmeId: string,
  input: BundleInput,
  send: (r: NotionRequest) => Promise<unknown>,
): Promise<Bundle> {
  const request = limit(send, MAX_IN_FLIGHT);
  // Rules (README, guides) are always read live. Store schemas may come from the schema cache
  // unless `fresh`; duplicate schema reads within this call share one request (single-flight,
  // scoped to the call so no promise outlives the request that started it).
  const live = (path: string) => request({ method: "GET", path, noCache: true });

  let md: Markdown;
  try {
    md = (await live(`/v1/pages/${readmeId}/markdown`)) as Markdown;
  } catch (e) {
    throw new Error(`Couldn't read the governance README ${readmeId}: ${message(e)}`);
  }
  if (typeof md?.markdown !== "string") throw new Error(`Governance README ${readmeId} returned no markdown`);
  const markdown = md.markdown;
  const truncated = Boolean(md.truncated);

  const errors: Bundle["errors"] = [];
  const want = new Set<Section>(input.sections ?? SECTIONS);
  // The README is always read (its tables resolve everything else) but returned only when asked for.
  const bundle: Bundle = { errors, ...(want.has("readme") ? { readme: { id: readmeId, markdown } } : {}) };
  if (truncated) errors.push({ section: "readme", message: README_TRUNCATED });
  const skipped = unrendered(md);
  if (skipped.length) errors.push({ section: "readme", message: unrenderedNote("the README", skipped) });

  // One resolution per schema path per call. For the Preferences store (when the preferences
  // section is wanted), that resolution includes the stale-cache retry: a cached copy that fails
  // checkPreferences is replaced by a live read before anyone sees it, so the preferences section
  // and a named Preferences schema always get the same copy. The live read is a noCache GET,
  // which still stores its result in the schema cache, so the next call gets the refreshed copy.
  const prefsStore = want.has("preferences") ? resolveStore(markdown, PREFERENCES) : null;
  const prefsPath = prefsStore?.ok ? `/v1/data_sources/${prefsStore.value}` : null;
  const scope = input.scope ?? null;
  const passes = (ds: unknown) => {
    try {
      checkPreferences(ds, scope);
      return true;
    } catch {
      return false;
    }
  };
  const inflight = new Map<string, Promise<unknown>>();
  const schema = (path: string) => {
    let p = inflight.get(path);
    if (!p) {
      p = request({ method: "GET", path, noCache: input.fresh === true });
      // A cached schema may predate a new Scope option or Status edit: re-read it live once.
      if (path === prefsPath && input.fresh !== true) p = p.then((ds) => (passes(ds) ? ds : live(path)));
      inflight.set(path, p);
    }
    return p;
  };

  /** Run one section; a resolve or Notion failure becomes an `errors` entry and null. */
  async function section<T>(name: string, work: () => Promise<T>): Promise<T | null> {
    try {
      return await work();
    } catch (e) {
      errors.push({ section: name, message: message(e) });
      return null;
    }
  }
  const must = <T>(r: Resolved<T>): T => {
    if (r.ok) return r.value;
    throw new Error(truncated ? `${r.error} (the README was truncated, so the table may be past the cut)` : r.error);
  };
  const fieldsOf = async (store: string) => compactFields(await schema(`/v1/data_sources/${must(resolveStore(markdown, store))}`));

  async function preferences(): Promise<NonNullable<Bundle["preferences"]>> {
    const id = must(resolveStore(markdown, PREFERENCES));
    const queryAll = async () => {
      const rows: PreferenceRow[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      let stopped: string | null = null;
      let pages = 0;
      do {
        const page = (await request(preferencesRequest(id, scope, cursor))) as Query;
        for (const r of page?.results ?? []) {
          const row: Record<string, unknown> = {};
          for (const f of PREFERENCE_FIELDS) {
            const v = propertyValue(r.properties?.[f]);
            if (v !== null && v !== "" && !(Array.isArray(v) && v.length === 0)) row[f] = v;
          }
          rows.push(row as PreferenceRow);
        }
        cursor = page?.has_more && page.next_cursor ? page.next_cursor : undefined;
        pages++;
        // Tail protection: stop, keeping what was read, rather than loop or throw.
        if (cursor && seen.has(cursor)) stopped = "Notion repeated a cursor";
        else if (cursor && pages >= MAX_PREFERENCE_PAGES) stopped = `reached the ${MAX_PREFERENCE_PAGES}-page cap`;
        if (cursor) seen.add(cursor);
      } while (cursor && !stopped);
      return { rows, stopped };
    };
    // The schema read (for scope validation, with its stale-cache retry: see `schema`) and the
    // query run in parallel.
    const [ds, { rows, stopped }] = await Promise.all([schema(`/v1/data_sources/${id}`), queryAll()]);
    checkPreferences(ds, scope);
    // Reported only once the section is known to be returned: a failed one has no rows to speak of.
    if (stopped) {
      const paging = { stopped, read: rows.length };
      const entry = { section: "preferences", message: pagingMessage(paging, "returned") };
      pagingStops.set(entry, paging);
      errors.push(entry);
    }
    return { scope, rows };
  }

  const named = async <T>(kind: "guides" | "schemas", names: string[], work: (n: string) => Promise<T>) => {
    const out: Record<string, T | null> = {};
    const results = await Promise.all(names.map((n) => section(`${kind}.${n}`, () => work(n))));
    names.forEach((n, i) => (out[n] = results[i]));
    return out;
  };

  const [al, prefs, schemas, guides] = await Promise.all([
    want.has("activity_log_fields") ? section("activity_log_fields", () => fieldsOf(ACTIVITY_LOG)) : undefined,
    want.has("preferences") ? section("preferences", preferences) : undefined,
    input.schemas?.length ? named("schemas", input.schemas, fieldsOf) : undefined,
    input.guides?.length
      ? named("guides", input.guides, async (n) => {
          const id = must(resolveGuide(markdown, n));
          const g = (await live(`/v1/pages/${id}/markdown`)) as Markdown;
          if (typeof g?.markdown !== "string") throw new Error(`Guide "${n}" (${id}) returned no markdown`);
          if (g.truncated) errors.push({ section: `guides.${n}`, message: `Notion marked guide "${n}" truncated` });
          const gs = unrendered(g);
          if (gs.length) errors.push({ section: `guides.${n}`, message: unrenderedNote(`guide "${n}"`, gs) });
          return { id, markdown: g.markdown };
        })
      : undefined,
  ]);
  if (al !== undefined) bundle.activity_log_fields = al;
  if (prefs !== undefined) bundle.preferences = prefs;
  if (schemas) bundle.schemas = schemas;
  if (guides) bundle.guides = guides;
  return bundle;
}

/** Throws unless the Preferences schema has what the query relies on and knows `scope`. */
function checkPreferences(ds: unknown, scope: string | null): void {
  const options = scopeOptions(ds);
  if (!options) throw new Error(`${PREFERENCES} has no multi_select '${SCOPE}' property`);
  const props = (ds as { properties?: Record<string, { type?: string; select?: { options?: unknown[] } }> })?.properties ?? {};
  const missing = [STATUS, ...PREFERENCE_FIELDS].filter((p) => !(p in props));
  if (missing.length) throw new Error(`${PREFERENCES} is missing propert${missing.length > 1 ? "ies" : "y"}: ${missing.join(", ")}`);
  // A renamed option would otherwise match nothing and look like "no preferences apply".
  if (!options.includes(WHOLE_WORKSPACE)) {
    throw new Error(`${PREFERENCES} '${SCOPE}' has no '${WHOLE_WORKSPACE}' option. Options: ${options.join(", ")}`);
  }
  const status = props[STATUS];
  if (status?.type !== "select") {
    throw new Error(`${PREFERENCES} '${STATUS}' must be a select property (it is ${status?.type ?? "missing"})`);
  }
  const statusOptions = (status.select?.options ?? []).map((o) => (typeof o === "string" ? o : String((o as { name?: unknown })?.name ?? "")));
  if (!statusOptions.includes(ADOPTED)) {
    throw new Error(`${PREFERENCES} '${STATUS}' has no '${ADOPTED}' option. Options: ${statusOptions.join(", ")}`);
  }
  if (scope !== null && !options.includes(scope)) {
    throw new Error(`Unknown scope "${scope}". Valid: ${options.join(", ")}`);
  }
}

/** Room kept for `errors` and `pending` when judging whether one item could ever fit in a reply. */
const FIT_SLACK = 1_000;

/**
 * Make a bundle fit one reply by whole sections, so the JSON is always valid. Core sections go
 * in first, then schemas, then guides, each in the order asked for; an item that doesn't fit is
 * skipped (later, smaller ones still go in) and listed in `pending`, which is exactly the
 * arguments of the follow-up call. An item too long for any reply would stay pending forever,
 * so it becomes null plus an `errors` entry naming the notion_request call that reads it.
 * `fresh: true` carries into `pending`, so the follow-up reads schemas live too.
 */
export function fitBundle(bundle: Bundle, scope?: string, fresh?: boolean, budget = MAX_TEXT): Bundle {
  const size = (v: unknown) => JSON.stringify(v).length;
  if (size(bundle) <= budget) return bundle;

  const errors = [...bundle.errors];
  const tooLong = (v: unknown) => size(v) + FIT_SLACK > budget;
  const giveUp = (section: string, what: string, v: unknown, read: string) =>
    errors.push({ section, message: `${what} is ${size(v)} chars, too long for one reply. Read it with notion_request ${read}` });
  const pageRead = (id: string) => `GET /v1/pages/${id}/markdown and follow its offset marker.`;

  type Item = { kind: "sections" | "schemas" | "guides"; name: string; value: unknown };
  const items: Item[] = [];
  if (bundle.readme) {
    let readme = bundle.readme;
    if (tooLong(readme)) {
      giveUp("readme", "The README", readme, pageRead(readme.id));
      readme = { id: readme.id, markdown: null };
    }
    items.push({ kind: "sections", name: "readme", value: readme });
  }
  for (const name of ["activity_log_fields", "preferences"] as const) {
    if (!(name in bundle)) continue;
    let value = bundle[name] ?? null;
    if (value && tooLong(value)) {
      const read = "data_source_id" in value ? `GET /v1/data_sources/${value.data_source_id}` : `on the ${PREFERENCES} store (POST /v1/data_sources/{id}/query).`;
      giveUp(name, name, value, read);
      value = null;
    }
    items.push({ kind: "sections", name, value });
  }
  for (const [name, v] of Object.entries(bundle.schemas ?? {})) {
    const over = v && tooLong(v);
    if (over) giveUp(`schemas.${name}`, `Schema "${name}"`, v, `GET /v1/data_sources/${v.data_source_id}`);
    items.push({ kind: "schemas", name, value: over ? null : v });
  }
  for (const [name, v] of Object.entries(bundle.guides ?? {})) {
    const over = v && tooLong(v);
    if (over) giveUp(`guides.${name}`, `Guide "${name}"`, v, pageRead(v.id));
    items.push({ kind: "guides", name, value: over ? null : v });
  }

  // The paging entry must say where the rows went in this reply, so it is reworded per candidate.
  const prefs = items.find((it) => it.kind === "sections" && it.name === "preferences");
  const errorsFor = (keep: Set<Item>) => {
    const fate: RowsFate = !prefs || prefs.value === null ? "dropped" : keep.has(prefs) ? "returned" : "pending";
    return errors.map((e) => {
      const paging = pagingStops.get(e);
      return paging ? { section: e.section, message: pagingMessage(paging, fate) } : e;
    });
  };

  const build = (keep: Set<Item>): Bundle => {
    const out: Record<string, unknown> = { errors: errorsFor(keep) };
    const left: Item[] = [];
    for (const it of items) {
      if (!keep.has(it)) left.push(it);
      else if (it.kind === "sections") out[it.name] = it.value;
      else ((out[it.kind] ??= {}) as Record<string, unknown>)[it.name] = it.value;
    }
    if (left.length) {
      const names = (kind: Item["kind"]) => left.filter((it) => it.kind === kind).map((it) => it.name);
      const [schemas, guides] = [names("schemas"), names("guides")];
      out.pending = {
        sections: names("sections"),
        ...(schemas.length ? { schemas } : {}),
        ...(guides.length ? { guides } : {}),
        ...(scope !== undefined && names("sections").includes("preferences") ? { scope } : {}),
        ...(fresh === true ? { fresh: true } : {}),
      };
    }
    return out as unknown as Bundle;
  };

  // A null (failed or given-up) item is a few chars and says something the caller needs: always kept.
  const keep = new Set(items.filter((it) => it.value === null));
  for (const it of items) {
    if (keep.has(it)) continue;
    keep.add(it);
    if (size(build(keep)) > budget) keep.delete(it);
  }
  return build(keep);
}
