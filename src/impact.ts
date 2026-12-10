/**
 * workspace_impact: what a change to a Notion page, database, data source or view would touch,
 * read from the Workspace Map and Responsibilities (and Scheduled Jobs, when configured).
 * Read-only. At most about 9 Notion requests, MAX_IN_FLIGHT at a time, each query capped at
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
const RETIRED = "Retired";
const ACTIVE = "Active";

const ID_RE = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/i;
const WHOLE_ID = new RegExp(`^${ID_RE.source}$`, "i");
const dashed = (id: string) =>
  id.replace(/-/g, "").toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");

export type Target = { kind: "id"; id: string } | { kind: "map"; n: number };

/** A Notion link, a 32-character or dashed id, a view:// or collection:// link, or MAP-n. A ?v= view is ignored: the path id is the target. */
export function parseTarget(input: string): Target {
  const t = input.trim();
  const map = /^MAP-(\d+)$/i.exec(t);
  if (map) return { kind: "map", n: Number(map[1]) };
  const scheme = /^(?:view|collection):\/\/(.*)$/i.exec(t);
  const raw = scheme ? scheme[1] : t;
  if (WHOLE_ID.test(raw)) return { kind: "id", id: dashed(raw) };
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
  target: { input: string; matched_by: "direct" | "parent" | "MAP-n" | null; id?: string; parent?: string };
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
        errors.push({ section, message: `${section} paging stopped: ${why} after ${rows.length} rows; the rest are not in this reply` });
        return rows;
      }
      seen.add(cursor);
    }
  };
  const asMap = (p: Page): MapRow => ({ page_id: p.id, v: values(p) });

  // 1-2. The target and its map rows.
  const target: Impact["target"] = { input: input.target, matched_by: null };
  const parsed = parseTarget(input.target);
  let rows: MapRow[] = [];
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
    else {
      // Not on the map itself: a row page may be, through its data source or database.
      let page: { parent?: { type?: string; data_source_id?: string; database_id?: string } } | undefined;
      try {
        page = (await request({ method: "GET", path: `/v1/pages/${parsed.id}`, query: { filter_properties: ["title"] } })) as typeof page;
      } catch (e) {
        if (!isMissing(e)) errors.push({ section: "target", message: `Reading the target page failed: ${message(e)}` });
      }
      const parents = [page?.parent?.data_source_id, page?.parent?.database_id].filter((x): x is string => typeof x === "string");
      if (parents.length) {
        rows = (await queryAll("map_rows", cfg.mapId, mapLookupFilter(parents), MAP_FIELDS)).map(asMap);
        if (rows.length) {
          target.matched_by = "parent";
          target.parent = parents[0];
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
    return out;
  }
  const rowIds = rows.map((r) => r.page_id);
  const ownIds = new Set(rowIds);

  // 3-5. Trash check, neighbours, duties and jobs, in parallel.
  const trashCheck = async (): Promise<boolean | undefined> => {
    const id = target.matched_by === "direct" ? target.id : objectIdOf(rows[0].v);
    if (!id) return undefined;
    for (const kind of ["pages", "data_sources", "databases"]) {
      try {
        const o = (await request({ method: "GET", path: `/v1/${kind}/${id}`, ...(kind === "pages" ? { query: { filter_properties: ["title"] } } : {}) })) as {
          in_trash?: boolean;
          archived?: boolean;
        };
        return o?.in_trash === true || o?.archived === true;
      } catch (e) {
        if (!isMissing(e)) {
          errors.push({ section: "flags", message: `Trash check on ${id} failed: ${message(e)}` });
          return undefined;
        }
      }
    }
    return undefined;
  };
  const section = async <T>(name: string, fallback: T, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (e) {
      errors.push({ section: name, message: message(e) });
      return fallback;
    }
  };
  const [inTrash, neighbourPages, dutyPages, jobPages] = await Promise.all([
    trashCheck(),
    section("neighbours", [] as Page[], () =>
      queryAll("neighbours", cfg.mapId, notRetired(relationAny(["Connects to", "Connected from"], rowIds), includeRetired), NEIGHBOUR_FIELDS),
    ),
    section("duties", [] as Page[], () =>
      queryAll("duties", cfg.dutiesId, notRetired(relationAny(Object.keys(DUTY_GROUPS), rowIds), includeRetired), DUTY_FIELDS),
    ),
    cfg.jobsId ? section("owners", [] as Page[], () => queryAll("owners", cfg.jobsId!, undefined, JOB_FIELDS)) : Promise.resolve([] as Page[]),
  ]);

  // Neighbours, by direction. A neighbour whose own relation lists the target says which way it
  // links; if Notion cut that list short, the target row's own lists decide.
  const connectsTo: MapRow[] = [];
  const connectedFrom: MapRow[] = [];
  const targetTo = new Set(rows.flatMap((r) => list(r.v["Connects to"])));
  for (const n of neighbourPages.map(asMap)) {
    if (ownIds.has(n.page_id)) continue;
    const linksToTarget = list(n.v["Connects to"]).some((id) => ownIds.has(id));
    const linkedFromTarget = list(n.v["Connected from"]).some((id) => ownIds.has(id));
    if (linkedFromTarget || (!linksToTarget && targetTo.has(n.page_id))) connectsTo.push(n);
    if (linksToTarget || (!linkedFromTarget && !targetTo.has(n.page_id))) connectedFrom.push(n);
  }

  // Duties, grouped by the relation that names a target row.
  const jobs = new Map(jobPages.map((p) => [p.id, values(p)]));
  const known = new Map<string, Props>([...rows, ...connectsTo, ...connectedFrom].map((r) => [r.page_id, r.v]));
  const duties = dutyPages.map((p) => ({ page_id: p.id, v: values(p) }));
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
    const matched = (Object.entries(DUTY_GROUPS) as [string, Group][])
      .filter(([rel]) => list(d.v[rel]).some((id) => ownIds.has(id)))
      .map(([, g]) => g);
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
  const all = duties.map((d) => d.v);
  const active = (d: Props) => d.Status === ACTIVE;
  const activeDuty = all.some(active);
  const named = (rel: string) => all.filter((d) => list(d[rel]).some((id) => ownIds.has(id)));
  let risk: Impact["risk"] = "low";
  if (
    named("Writes").some(active) ||
    named("Relies on").some((d) => active(d) && (jobStatus(d) === ACTIVE || guideStatus(d).includes(ACTIVE))) ||
    (rows.some((r) => HIGH_KINDS.has(str(r.v.Kind) ?? "")) && activeDuty)
  )
    risk = "high";
  else if (named("Reads").some((d) => d.Status !== RETIRED) || connectedFrom.length) risk = "medium";

  // Flags.
  const flags: Impact["flags"] = [];
  const cutoff = now - STALE_DAYS * 86_400_000;
  for (const r of rows) {
    const row = str(r.v.ID);
    if (r.v.Check === undefined && !CHECK_EXEMPT.has(str(r.v.Kind) ?? "")) flags.push({ flag: "check_blank", row, detail: "Check is blank" });
    const verified = Date.parse(str(r.v["Last verified"]) ?? "");
    if (!(verified >= cutoff))
      flags.push({ flag: "not_verified_30d", row, detail: r.v["Last verified"] ? `Last verified ${r.v["Last verified"]}` : "Last verified is empty" });
    if (r.v.Status === RETIRED && activeDuty) flags.push({ flag: "retired_row_in_use", row, detail: "Retired, but an Active duty still names it" });
  }
  for (const d of all) {
    const js = jobStatus(d);
    if (d.Status !== RETIRED && (js === "Paused" || js === RETIRED))
      flags.push({ flag: "owner_job_paused_or_retired", duty: str(d.ID), detail: `Owner job is ${js}` });
  }
  if (inTrash && rows[0].v.Status === ACTIVE)
    flags.push({ flag: "in_trash", row: str(rows[0].v.ID), detail: "The map row is Active but its Notion object is in the trash" });

  const out: Impact = { errors, target, risk, flags };
  if (want.has("map_rows")) out.map_rows = rows.map(mapOut);
  if (want.has("duties")) out.duties = grouped;
  if (want.has("owners")) {
    const ownerJobIds = new Set(all.flatMap((d) => list(d["Owner job"])));
    out.owners = {
      jobs: [...jobs].filter(([id]) => ownerJobIds.has(id)).map(([, j]) => pick(j, ["ID", "Job", "Status", "Scheduler"])),
      guides: guideIds.map((id) => (known.has(id) ? pick(known.get(id)!, ["ID", "Name", "Status"]) : { id })),
    };
  }
  if (want.has("neighbours")) {
    out.connects_to = connectsTo.map(neighbourOut);
    out.connected_from = connectedFrom.map(neighbourOut);
  }
  return out;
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
