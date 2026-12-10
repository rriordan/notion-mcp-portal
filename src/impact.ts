/**
 * workspace_impact: what a change to a Notion page, database, data source or view would touch,
 * read from the Workspace Map and Responsibilities (and Scheduled Jobs, when configured).
 * Read-only. About 6 Notion requests for a mapped target (up to 6 more when Notion cuts a relation
 * list or the target is matched through an alias), MAX_IN_FLIGHT at a time, each query capped at
 * MAX_QUERY_PAGES pages. The risk tier is computed from the rows, never judged. Field names are
 * the workspace's; data source ids come from Worker vars, never from code.
 */
import { MAX_IN_FLIGHT, limit } from "./governance.ts";
import { linkId } from "./ids.ts";
import type { NotionRequest } from "./notion.ts";
import { MAX_TEXT } from "./text.ts";
import { propertyValue } from "./values.ts";

export interface ImpactConfig {
  mapId: string;
  dutiesId: string;
  jobsId?: string;
}

/** Reply parts that can be asked for or left pending; risk and flags always come back. */
export const IMPACT_SECTIONS = ["map_rows", "duties", "owners", "neighbours"] as const;
export type ImpactSection = (typeof IMPACT_SECTIONS)[number];

export interface ImpactInput {
  target: string;
  include_retired?: boolean;
  sections?: readonly ImpactSection[];
}

/** Pages read per query before stopping. Tail protection against a runaway walk. */
export const MAX_QUERY_PAGES = 5;
/** Map rows one target may match; more means the target is too generic to be useful. */
export const MAX_TARGET_ROWS = 10;
/** Last verified older than this many days is flagged. */
export const STALE_DAYS = 30;
/** Flags listed per reply; more are counted in `errors`. */
export const MAX_FLAGS = 50;

// Workspace field names (verified against the live schemas 2026-12-10).
const MAP_FIELDS = ["Name", "ID", "Kind", "Status", "Link", "Notion ID", "Check", "Last verified", "Connects to", "Connected from"];
const NEIGHBOUR_FIELDS = ["ID", "Name", "Kind", "Status", "Link", "Connects to", "Connected from"];
const DUTY_FIELDS = ["Duty", "ID", "Native ID", "Status", "Owner job", "Owner guide", "Reads", "Writes", "Relies on", "Limits", "Job status"];
const JOB_FIELDS = ["Job", "ID", "Status", "Scheduler"];
/** Duty relation -> reply group. */
const DUTY_GROUPS = { Writes: "writes", Reads: "reads", "Relies on": "relies_on", "Owner guide": "defines" } as const;
type Group = (typeof DUTY_GROUPS)[keyof typeof DUTY_GROUPS];
const HIGH_KINDS = new Set(["Database", "Guide", "Scheduled job", "Skill"]);
const CHECK_EXEMPT = new Set(["Agent", "External"]);
/** Map Kinds with no Notion object of their own to check for trash. */
const NO_OBJECT_KINDS = new Set(["View", "Agent", "External"]);
const RETIRED = "Retired";
const ACTIVE = "Active";

const ID_RE = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/i;
const WHOLE_ID = new RegExp(`^${ID_RE.source}$`, "i");
const dashed = (id: string) =>
  id.replace(/-/g, "").toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");

export type Target = { kind: "id"; id: string; via?: "view" | "collection" } | { kind: "map"; n: number };

/** A Notion link, a 32-character or dashed id, a view:// or collection:// link, or MAP-n. A ?v= view is ignored: the path id is the target. */
export function parseTarget(input: string): Target {
  const t = input.trim();
  const map = /^MAP-(\d+)$/i.exec(t);
  if (map) return { kind: "map", n: Number(map[1]) };
  const scheme = /^(?:view|collection):\/\/(.*)$/i.exec(t);
  const raw = scheme ? scheme[1] : t;
  if (WHOLE_ID.test(raw)) {
    const via = scheme ? (t.toLowerCase().startsWith("view") ? "view" : "collection") : undefined;
    return via ? { kind: "id", id: dashed(raw), via } : { kind: "id", id: dashed(raw) };
  }
  const fail = (why = "") =>
    new Error(`target "${input}" isn't a Notion link, a 32-character or dashed id, a view:// or collection:// link, or MAP-n${why}`);
  if (!scheme) {
    let id: string | undefined;
    try {
      id = linkId(t, false);
    } catch (e) {
      throw fail(`: ${e instanceof Error ? e.message : e}`);
    }
    if (id) return { kind: "id", id };
  }
  throw fail();
}

/** An id's undashed and dashed forms; Notion ID and Link hold either. */
export const idForms = (id: string) => [id.replace(/-/g, ""), dashed(id)];

/** Map rows whose Notion ID or Link contains any of the ids, in either form. */
export function mapLookupFilter(ids: string[]) {
  return {
    or: ids.flatMap((id) => {
      const forms = idForms(id);
      return [
        ...forms.map((f) => ({ property: "Notion ID", rich_text: { contains: f } })),
        ...forms.map((f) => ({ property: "Link", url: { contains: f } })),
      ];
    }),
  };
}

const relationAny = (props: string[], pageIds: string[]) => ({
  or: pageIds.flatMap((id) => props.map((p) => ({ property: p, relation: { contains: id } }))),
});
const notRetired = (filter: object, includeRetired: boolean) =>
  includeRetired ? filter : { and: [filter, { property: "Status", select: { does_not_equal: RETIRED } }] };

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------
type Page = { id: string; in_trash?: boolean; properties?: Record<string, unknown> };
type Query = { results?: Page[]; has_more?: boolean; next_cursor?: string | null };
type Props = Record<string, unknown>;

/** A page's properties as plain values, empty ones left out. */
function values(p: Page): Props {
  const out: Props = {};
  for (const [name, prop] of Object.entries(p.properties ?? {})) {
    const v = propertyValue(prop);
    if (v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0)) out[name] = v;
  }
  return out;
}
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : v === undefined ? undefined : String(v));

interface MapRow {
  page_id: string;
  v: Props;
}
const mapOut = (r: MapRow) => pick(r.v, ["ID", "Name", "Kind", "Status", "Check", "Last verified", "Link"]);
const neighbourOut = (r: MapRow) => pick(r.v, ["ID", "Name", "Kind", "Status", "Link"]);
function pick(v: Props, keys: string[]): Props {
  const out: Props = {};
  for (const k of keys) if (v[k] !== undefined) out[k] = v[k];
  return out;
}

/** The Notion object a map row points at: an id in Notion ID, else in Link. */
function objectIdOf(v: Props): string | undefined {
  for (const field of ["Notion ID", "Link"]) {
    const m = ID_RE.exec(String(v[field] ?? ""));
    if (m) return dashed(m[0]);
  }
  return undefined;
}

export type Duty = Props & { matched: Group[] };
export interface Impact {
  errors: { section: string; message: string }[];
  target: { input: string; matched_by: "direct" | "parent" | "alias" | "MAP-n" | null; id?: string; parent?: string };
  risk: "unmapped" | "high" | "medium" | "low";
  flags: { flag: string; row?: string; duty?: string; detail: string }[];
  map_rows?: Props[];
  duties?: Record<Group, Duty[]>;
  owners?: { jobs: Props[]; guides: Props[] };
  connects_to?: Props[];
  connected_from?: Props[];
  /** What didn't fit in this reply, as the arguments of the call that returns it. */
  pending?: ImpactInput;
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------
const isMissing = (e: unknown) => {
  const s = (e as { status?: unknown })?.status;
  return s === 400 || s === 404;
};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Relation properties Notion cut short on this page (it sends at most 25 items per relation in a query). */
const cutRelations = (p: Page): Set<string> =>
  new Set(Object.entries(p.properties ?? {}).filter(([, prop]) => (prop as { has_more?: unknown })?.has_more === true).map(([name]) => name));

/** Counts for the usage log, kept off the reply itself. */
const usageCounts = new WeakMap<Impact, { map_rows: number; neighbours: number; duties: number; cut: boolean }>();

export async function buildImpact(
  cfg: ImpactConfig,
  input: ImpactInput,
  send: (r: NotionRequest) => Promise<unknown>,
  now = Date.now(),
): Promise<Impact> {
  const request = limit(send, MAX_IN_FLIGHT);
  const errors: Impact["errors"] = [];
  const includeRetired = input.include_retired === true;
  const want = new Set(input.sections ?? IMPACT_SECTIONS);
  let cut = false;

  /** Every row a query returns, up to MAX_QUERY_PAGES pages; past that, what was read plus an errors entry. */
  const queryAll = async (section: string, ds: string, filter: object | undefined, props: string[]): Promise<Page[]> => {
    const rows: Page[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let pages = 0; ; ) {
      const page = (await request({
        method: "POST",
        path: `/v1/data_sources/${ds}/query`,
        query: { filter_properties: props },
        noCache: true,
        body: { page_size: 100, ...(filter ? { filter } : {}), ...(cursor ? { start_cursor: cursor } : {}) },
      })) as Query;
      rows.push(...(page?.results ?? []));
      pages++;
      cursor = page?.has_more && page.next_cursor ? page.next_cursor : undefined;
      if (!cursor) return rows;
      const why = seen.has(cursor) ? "Notion repeated a cursor" : pages >= MAX_QUERY_PAGES ? `reached the ${MAX_QUERY_PAGES}-page cap` : "";
      if (why) {
        cut = true;
        errors.push({ section, message: `${section} paging stopped: ${why} after ${rows.length} rows; the rest are not in this reply` });
        return rows;
      }
      seen.add(cursor);
    }
  };
  const asMap = (p: Page): MapRow => ({ page_id: p.id, v: values(p) });
  const section = async <T>(name: string, fallback: T, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (e) {
      errors.push({ section: name, message: message(e) });
      return fallback;
    }
  };
  type NotionObject = { in_trash?: boolean; archived?: boolean; parent?: Record<string, unknown>; data_sources?: { id?: string }[] };
  /** The first of `kinds` that reads `id`; missing (400/404) moves on, any other failure stops with an errors entry. */
  const readObject = async (section: string, id: string, kinds: string[]): Promise<{ kind: string; o: NotionObject } | undefined> => {
    for (const kind of kinds) {
      try {
        const o = (await request({ method: "GET", path: `/v1/${kind}/${id}`, ...(kind === "pages" ? { query: { filter_properties: ["title"] } } : {}) })) as NotionObject;
        return { kind, o };
      } catch (e) {
        if (!isMissing(e)) {
          errors.push({ section, message: `Reading ${id} failed: ${message(e)}` });
          return undefined;
        }
      }
    }
    return undefined;
  };
  const trashed = (o: NotionObject) => o.in_trash === true || o.archived === true;

  // 1-2. The target and its map rows.
  const target: Impact["target"] = { input: input.target, matched_by: null };
  const parsed = parseTarget(input.target);
  let rows: MapRow[] = [];
  /** Trash state of the matched object, when resolving the target already read it. */
  let knownTrash: boolean | undefined;
  if (parsed.kind === "map") {
    rows = (await queryAll("map_rows", cfg.mapId, { property: "ID", unique_id: { equals: parsed.n } }, MAP_FIELDS)).map(asMap);
    if (rows.length) {
      target.matched_by = "MAP-n";
      const id = objectIdOf(rows[0].v);
      if (id) target.id = id;
    }
  } else {
    target.id = parsed.id;
    rows = (await queryAll("map_rows", cfg.mapId, mapLookupFilter([parsed.id]), MAP_FIELDS)).map(asMap);
    if (rows.length) target.matched_by = "direct";
    else if (parsed.via !== "view") {
      // Not on the map under this id. A row page may be, through its data source or database; a data
      // source or database may be, under its other id. Exact aliases only, never a guess.
      const order = parsed.via === "collection" ? ["data_sources", "databases", "pages"] : ["pages", "data_sources", "databases"];
      const found = await readObject("target", parsed.id, order);
      let aliases: string[] = [];
      if (found?.kind === "pages") aliases = [found.o.parent?.data_source_id, found.o.parent?.database_id].filter((x): x is string => typeof x === "string");
      else if (found?.kind === "data_sources") aliases = [found.o.parent?.database_id].filter((x): x is string => typeof x === "string");
      else if (found?.kind === "databases") aliases = (found.o.data_sources ?? []).map((d) => d.id).filter((x): x is string => typeof x === "string");
      if (aliases.length) {
        rows = (await queryAll("map_rows", cfg.mapId, mapLookupFilter(aliases), MAP_FIELDS)).map(asMap);
        if (rows.length) {
          target.matched_by = found!.kind === "pages" ? "parent" : "alias";
          target.parent = aliases[0];
          if (found!.kind !== "pages") knownTrash = trashed(found!.o);
        }
      }
    }
  }
  if (rows.length > MAX_TARGET_ROWS) {
    errors.push({ section: "map_rows", message: `The target matched ${rows.length} map rows; only the first ${MAX_TARGET_ROWS} are followed` });
    rows = rows.slice(0, MAX_TARGET_ROWS);
  }
  if (!rows.length) {
    const out: Impact = { errors, target, risk: "unmapped", flags: [] };
    if (want.has("map_rows")) out.map_rows = [];
    usageCounts.set(out, { map_rows: 0, neighbours: 0, duties: 0, cut });
    return out;
  }
  const rowIds = rows.map((r) => r.page_id);
  const ownIds = new Set(rowIds);

  // 3-5. Trash check, neighbours, duties and jobs, in parallel.
  const trashCheck = async (): Promise<boolean | undefined> => {
    if (knownTrash !== undefined) return knownTrash;
    const kind = str(rows[0].v.Kind) ?? "";
    if (parsed.kind === "id" && parsed.via === "view") return undefined;
    if (NO_OBJECT_KINDS.has(kind)) return undefined; // a view, an agent or an outside system has no page to trash
    const id = target.matched_by === "direct" ? target.id : objectIdOf(rows[0].v);
    if (!id) return undefined;
    const viaCollection = parsed.kind === "id" && parsed.via === "collection" && target.matched_by === "direct";
    const kinds = kind === "Database" || viaCollection ? ["data_sources", "databases"] : ["pages"];
    const found = await readObject("flags", id, kinds);
    return found ? trashed(found.o) : undefined;
  };
  const dutyFilter = (rels: string[]) => notRetired(relationAny(rels, rowIds), includeRetired);
  const neighbourFilter = (rels: string[]) => notRetired(relationAny(rels, rowIds), includeRetired);
  const [inTrash, neighbourPages, dutyPages, jobPages] = await Promise.all([
    trashCheck(),
    section("neighbours", [] as Page[], () => queryAll("neighbours", cfg.mapId, neighbourFilter(["Connects to", "Connected from"]), NEIGHBOUR_FIELDS)),
    section("duties", [] as Page[], () => queryAll("duties", cfg.dutiesId, dutyFilter(Object.keys(DUTY_GROUPS)), DUTY_FIELDS)),
    cfg.jobsId ? section("owners", [] as Page[], () => queryAll("owners", cfg.jobsId!, undefined, JOB_FIELDS)) : Promise.resolve([] as Page[]),
  ]);

  // Which target rows each page names, per relation, from the lists Notion sent. Where Notion cut a
  // list short, one query per cut relation says which pages name a target row through it.
  type Names = Map<string, Map<string, Set<string> | "some">>; // page -> relation -> target rows (or "some", row unknown)
  const namesOf = async (sectionName: string, ds: string, pages: Page[], rels: string[], props: string[]): Promise<Names> => {
    const names: Names = new Map();
    const cutRels = new Set<string>();
    for (const p of pages) {
      const byRel = new Map<string, Set<string> | "some">();
      const v = values(p);
      const cuts = cutRelations(p);
      for (const rel of rels) {
        const hit = new Set(list(v[rel]).filter((id) => ownIds.has(id)));
        if (hit.size) byRel.set(rel, hit);
        else if (cuts.has(rel)) cutRels.add(rel);
      }
      names.set(p.id, byRel);
    }
    if (cutRels.size) {
      const found = await Promise.all(
        [...cutRels].map((rel) => section(sectionName, [] as Page[], () => queryAll(sectionName, ds, notRetired(relationAny([rel], rowIds), includeRetired), props))),
      );
      [...cutRels].forEach((rel, i) => {
        for (const p of found[i]) {
          const byRel = names.get(p.id);
          if (byRel && !byRel.has(rel)) byRel.set(rel, rowIds.length === 1 ? new Set(rowIds) : "some");
        }
      });
    }
    return names;
  };
  const [neighbourNames, dutyNames] = await Promise.all([
    namesOf("neighbours", cfg.mapId, neighbourPages, ["Connects to", "Connected from"], ["ID"]),
    namesOf("duties", cfg.dutiesId, dutyPages, Object.keys(DUTY_GROUPS), ["ID"]),
  ]);

  // Neighbours, by direction: a row that lists the target in its Connects to is connected from it.
  const connectsTo: MapRow[] = [];
  const connectedFrom: MapRow[] = [];
  for (const p of neighbourPages) {
    if (ownIds.has(p.id)) continue;
    const n = asMap(p);
    const byRel = neighbourNames.get(p.id)!;
    if (byRel.has("Connected from")) connectsTo.push(n);
    if (byRel.has("Connects to")) connectedFrom.push(n);
  }

  // Duties, grouped by the relation that names a target row.
  const jobs = new Map(jobPages.map((p) => [p.id, values(p)]));
  const known = new Map<string, Props>([...rows, ...connectsTo, ...connectedFrom].map((r) => [r.page_id, r.v]));
  const duties = dutyPages.map((p) => ({ page_id: p.id, v: values(p), names: dutyNames.get(p.id)! }));
  const guideIds = [...new Set(duties.flatMap((d) => list(d.v["Owner guide"])))];
  if (guideIds.some((id) => !known.has(id))) {
    const guides = await section("owners", [] as Page[], () =>
      queryAll("owners", cfg.mapId, { property: "Kind", select: { equals: "Guide" } }, ["ID", "Name", "Kind", "Status"]),
    );
    for (const g of guides) if (!known.has(g.id)) known.set(g.id, values(g));
  }
  const jobStatus = (d: Props): string | undefined => {
    const owner = list(d["Owner job"])[0];
    if (owner && jobs.has(owner)) return str(jobs.get(owner)!.Status);
    return list(d["Job status"])[0];
  };
  const guideStatus = (d: Props) => list(d["Owner guide"]).map((id) => str(known.get(id)?.Status));

  const grouped: Record<Group, Duty[]> = { writes: [], reads: [], relies_on: [], defines: [] };
  for (const d of duties) {
    const matched = (Object.entries(DUTY_GROUPS) as [string, Group][]).filter(([rel]) => d.names.has(rel)).map(([, g]) => g);
    const out: Duty = { ...pick(d.v, ["ID", "Native ID", "Duty", "Status"]), matched } as Duty;
    const ownerJobs = list(d.v["Owner job"]).map((id) => str(jobs.get(id)?.ID) ?? id);
    if (ownerJobs.length) out["Owner job"] = ownerJobs;
    const js = jobStatus(d.v);
    if (js) out["Job status"] = js;
    const ownerGuides = list(d.v["Owner guide"]).map((id) => str(known.get(id)?.ID) ?? id);
    if (ownerGuides.length) out["Owner guide"] = ownerGuides;
    if (d.v.Limits !== undefined) out.Limits = d.v.Limits;
    for (const g of matched) grouped[g].push(out);
  }

  // Risk, computed.
  const active = (d: { v: Props }) => d.v.Status === ACTIVE;
  const live = (d: { v: Props }) => d.v.Status !== RETIRED;
  const named = (rel: string) => duties.filter((d) => d.names.has(rel));
  let risk: Impact["risk"] = "low";
  if (
    named("Writes").some(active) ||
    named("Relies on").some((d) => active(d) && (jobStatus(d.v) === ACTIVE || guideStatus(d.v).includes(ACTIVE))) ||
    (rows.some((r) => HIGH_KINDS.has(str(r.v.Kind) ?? "")) && duties.some(active))
  )
    risk = "high";
  else if (["Reads", "Writes", "Relies on"].some((rel) => named(rel).some(live)) || connectedFrom.length) risk = "medium";

  // Flags.
  let flags: Impact["flags"] = [];
  const cutoff = now - STALE_DAYS * 86_400_000;
  /** Does an Active duty name this row? "some" (a cut list, several target rows) can't say which row, so it doesn't count. */
  const namedByActive = (rowId: string) =>
    duties.some((d) => active(d) && [...d.names.values()].some((s) => s !== "some" && s.has(rowId)));
  for (const r of rows) {
    const row = str(r.v.ID);
    if (r.v.Check === undefined && !CHECK_EXEMPT.has(str(r.v.Kind) ?? "")) flags.push({ flag: "check_blank", row, detail: "Check is blank" });
    const verified = Date.parse(str(r.v["Last verified"]) ?? "");
    if (!(verified >= cutoff))
      flags.push({ flag: "not_verified_30d", row, detail: r.v["Last verified"] ? `Last verified ${r.v["Last verified"]}` : "Last verified is empty" });
    if (r.v.Status === RETIRED && namedByActive(r.page_id)) flags.push({ flag: "retired_row_in_use", row, detail: "Retired, but an Active duty still names it" });
  }
  for (const d of duties) {
    const js = jobStatus(d.v);
    if (live(d) && (js === "Paused" || js === RETIRED))
      flags.push({ flag: "owner_job_paused_or_retired", duty: str(d.v.ID), detail: `Owner job is ${js}` });
  }
  if (inTrash && rows[0].v.Status === ACTIVE)
    flags.push({ flag: "in_trash", row: str(rows[0].v.ID), detail: "The map row is Active but its Notion object is in the trash" });
  if (flags.length > MAX_FLAGS) {
    errors.push({ section: "flags", message: `${flags.length} flags; the first ${MAX_FLAGS} are listed` });
    flags = flags.slice(0, MAX_FLAGS);
  }

  const out: Impact = { errors, target, risk, flags };
  if (want.has("map_rows")) out.map_rows = rows.map(mapOut);
  if (want.has("duties")) out.duties = grouped;
  if (want.has("owners")) {
    const ownerJobIds = new Set(duties.flatMap((d) => list(d.v["Owner job"])));
    out.owners = {
      jobs: [...jobs].filter(([id]) => ownerJobIds.has(id)).map(([, j]) => pick(j, ["ID", "Job", "Status", "Scheduler"])),
      guides: guideIds.map((id) => (known.has(id) ? pick(known.get(id)!, ["ID", "Name", "Status"]) : { id })),
    };
  }
  if (want.has("neighbours")) {
    out.connects_to = connectsTo.map(neighbourOut);
    out.connected_from = connectedFrom.map(neighbourOut);
  }
  usageCounts.set(out, { map_rows: rows.length, neighbours: connectsTo.length + connectedFrom.length, duties: duties.length, cut });
  return out;
}

/**
 * The usage-log fields for one call: whether agents check before changing things, with no ids,
 * titles or page text. `fitted` is the reply as sent; `requests` the Notion requests the call made.
 */
export function impactUsage(impact: Impact, fitted: Impact, requests: number) {
  const c = usageCounts.get(impact) ?? { map_rows: 0, neighbours: 0, duties: 0, cut: false };
  return {
    risk: impact.risk,
    match: impact.target.matched_by ?? "none",
    map_rows: c.map_rows,
    neighbours: c.neighbours,
    duties: c.duties,
    notion_requests: requests,
    truncated: c.cut || fitted.pending !== undefined || fitted.errors.length > impact.errors.length,
  };
}

// ---------------------------------------------------------------------------
// Fitting
// ---------------------------------------------------------------------------
/** Kept for `errors` and `pending` when judging what fits. */
const FIT_SLACK = 1_000;
/** Most valuable first: neighbour detail is dropped first. */
const KEEP_ORDER: ImpactSection[] = ["map_rows", "duties", "owners", "neighbours"];
const KEYS: Record<ImpactSection, (keyof Impact)[]> = {
  map_rows: ["map_rows"],
  duties: ["duties"],
  owners: ["owners"],
  neighbours: ["connects_to", "connected_from"],
};

/**
 * Fit one reply by whole sections, in KEEP_ORDER, stopping at the first that doesn't fit; the rest
 * go in `pending` as the arguments of the follow-up call. If even the first section can't fit, its
 * lists are cut to fit and `errors` says how many rows each returned, so a follow-up always makes
 * progress.
 */
export function fitImpact(impact: Impact, input: ImpactInput, budget = MAX_TEXT): Impact {
  const size = (v: unknown) => JSON.stringify(v).length;
  if (size(impact) <= budget) return impact;
  const present = KEEP_ORDER.filter((s) => KEYS[s].some((k) => impact[k] !== undefined));
  const base: Impact = { errors: [...impact.errors], target: impact.target, risk: impact.risk, flags: impact.flags };
  const withSections = (b: Impact, secs: ImpactSection[]) => {
    const out: Impact = { ...b };
    for (const s of secs) for (const k of KEYS[s]) (out as unknown as Record<string, unknown>)[k] = impact[k];
    return out;
  };
  const kept: ImpactSection[] = [];
  for (const s of present) {
    if (size(withSections(base, [...kept, s])) + FIT_SLACK > budget) break;
    kept.push(s);
  }
  let out = withSections(base, kept);
  if (!kept.length && present.length) {
    out = trimSection(withSections(base, [present[0]]), present[0], budget - FIT_SLACK);
    kept.push(present[0]);
  }
  const pending = present.filter((s) => !kept.includes(s));
  if (pending.length) {
    out.pending = { target: input.target, ...(input.include_retired ? { include_retired: true } : {}), sections: pending };
  }
  return out;
}

/** Cut the longest list in a section until the reply fits, then say what each list returned. */
function trimSection(out: Impact, section: ImpactSection, budget: number): Impact {
  const lists: [string, unknown[]][] = [];
  const o = out as unknown as Record<string, unknown>;
  if (section === "neighbours") lists.push(["connects_to", (o.connects_to as unknown[]) ?? []], ["connected_from", (o.connected_from as unknown[]) ?? []]);
  else if (section === "map_rows") lists.push(["map_rows", (o.map_rows as unknown[]) ?? []]);
  else {
    const parent = { ...(o[section] as Record<string, unknown[]>) };
    o[section] = parent; // a copy: the caller's impact is left as it was
    for (const [k, v] of Object.entries(parent ?? {})) lists.push([`${section}.${k}`, v]);
  }
  const copies = lists.map(([name, items]) => ({ name, total: items.length, items: [...items] }));
  const sizes = copies.map((c) => c.items.map((it) => JSON.stringify(it).length + 1));
  let total = JSON.stringify(out).length;
  while (total > budget) {
    let longest = -1;
    for (let i = 0; i < copies.length; i++) if (copies[i].items.length && (longest < 0 || copies[i].items.length > copies[longest].items.length)) longest = i;
    if (longest < 0) break;
    copies[longest].items.pop();
    total -= sizes[longest].pop()!;
  }
  for (const c of copies) {
    const [top, sub] = c.name.split(".");
    if (sub) (o[top] as Record<string, unknown[]>)[sub] = c.items;
    else o[top] = c.items;
    if (c.items.length < c.total) {
      out.errors.push({
        section,
        message: `returned ${c.items.length} of ${c.total} ${c.name} rows to stay under the reply cap; query the Workspace Map or Responsibilities with notion_request for the rest`,
      });
    }
  }
  return out;
}
