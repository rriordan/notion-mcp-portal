/**
 * workspace_changes: what changed in Notion since a time, from the events the notion-hooks
 * receiver stored, matched to Workspace Map rows. Read-only. One store read for the entities, at
 * most MAX_MAP_QUERIES map queries (MAP_CHUNK ids each), and for pages not on the map at most
 * MAX_PARENT_LOOKUPS page reads plus one more map query for their parents. Comment and block
 * events name the comment or block, not its page, so they count as unmapped.
 */
import type { ChangeStore } from "./changes-store.ts";
import { MAX_IN_FLIGHT, limit } from "./governance.ts";
import { idForms, mapLookupFilter } from "./impact.ts";
import type { NotionRequest } from "./notion.ts";
import { MAX_TEXT } from "./text.ts";
import { propertyValue } from "./values.ts";

/** Entities per call: a map query holds MAP_CHUNK ids (4 filter conditions each) and a call makes at most MAX_MAP_QUERIES. */
export const MAP_CHUNK = 20;
export const MAX_MAP_QUERIES = 5;
export const MAX_ENTITIES = MAP_CHUNK * MAX_MAP_QUERIES;
export const MAX_PARENT_LOOKUPS = 10;
/** Unmapped ids listed per reply; the count is always whole. */
export const MAX_UNMAPPED_IDS = 50;

export interface ChangesInput {
  since: string;
  until?: string;
  types?: string[];
}
export interface Change {
  id: string;
  entity_type: string;
  types: string[];
  last: string;
  events: number;
  map_rows: string[];
  matched_by: "direct" | "parent";
}
export interface Changes {
  errors: { section: string; message: string }[];
  window: { since: string; until?: string };
  counts: Record<string, number>;
  changes: Change[];
  unmapped: { count: number; ids: string[] };
  /** Ids whose map lookup failed: neither mapped nor known to be unmapped (see errors). */
  unchecked?: { count: number; ids: string[] };
  /** The older part of the window, as the arguments of the call that returns it. */
  pending?: ChangesInput;
}

const iso = (name: string, v: string) => {
  const t = Date.parse(v);
  if (!Number.isFinite(t) || !/^\d{4}-\d{2}-\d{2}/.test(v)) throw new Error(`${name} must be an ISO date or time, such as 2026-12-10T00:00:00Z`);
  return new Date(t).toISOString();
};
type Page = { id: string; properties?: Record<string, unknown> };
type Query = { results?: Page[]; has_more?: boolean; next_cursor?: string | null };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function buildChanges(
  cfg: { mapId: string },
  store: ChangeStore,
  input: ChangesInput,
  send: (r: NotionRequest) => Promise<unknown>,
  _now = Date.now(),
): Promise<Changes> {
  const request = limit(send, MAX_IN_FLIGHT);
  const since = iso("since", input.since);
  const until = input.until ? iso("until", input.until) : undefined;
  const types = input.types?.length ? input.types : undefined;
  const errors: Changes["errors"] = [];
  const window = { since, ...(until ? { until } : {}) };

  const [entities, counts] = await Promise.all([
    store.entities({ since, until, types, limit: MAX_ENTITIES + 1 }),
    store.counts({ since, until, types }),
  ]);
  let pending: ChangesInput | undefined;
  if (entities.length > MAX_ENTITIES) {
    const { keep, until: older } = cutAt(entities, MAX_ENTITIES);
    entities.length = keep;
    errors.push({ section: "changes", message: `More than ${MAX_ENTITIES} entities changed; this reply covers the newest ${keep}, and pending covers the rest` });
    pending = { since: input.since, until: older, ...(types ? { types } : {}) };
  }

  /**
   * Map rows (MAP-n) whose Notion ID or Link holds each id, in either form: one query of up to 100
   * rows per chunk of MAP_CHUNK ids, so a call makes at most MAX_MAP_QUERIES of them. Ids in a chunk
   * whose query failed are returned as unchecked.
   */
  const unchecked = new Set<string>();
  const lookup = async (ids: string[]): Promise<Map<string, string[]>> => {
    const found = new Map<string, string[]>();
    const chunks: string[][] = [];
    for (let i = 0; i < ids.length; i += MAP_CHUNK) chunks.push(ids.slice(i, i + MAP_CHUNK));
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const page = (await request({
            method: "POST",
            path: `/v1/data_sources/${cfg.mapId}/query`,
            query: { filter_properties: ["ID", "Notion ID", "Link"] },
            noCache: true,
            body: { page_size: 100, filter: mapLookupFilter(chunk) },
          })) as Query;
          for (const row of page?.results ?? []) {
            const id = String(propertyValue(row.properties?.ID) ?? "");
            const hay = `${propertyValue(row.properties?.["Notion ID"]) ?? ""} ${propertyValue(row.properties?.Link) ?? ""}`.toLowerCase();
            for (const e of chunk) if (idForms(e).some((f) => hay.includes(f))) found.set(e, [...(found.get(e) ?? []), id]);
          }
          if (page?.has_more) errors.push({ section: "map", message: "A map lookup matched more than 100 rows; some map rows may be missing from this reply" });
        } catch (e) {
          for (const id of chunk) unchecked.add(id);
          errors.push({ section: "map", message: `Map lookup failed for ${chunk.length} ids: ${message(e)}` });
        }
      }),
    );
    return found;
  };

  const direct = await lookup(entities.map((e) => e.entity_id));
  // Pages not on the map themselves: one read each finds the data source or database they live in.
  const loose = entities.filter((e) => !direct.has(e.entity_id) && !unchecked.has(e.entity_id) && e.entity_type === "page");
  const parentOf = new Map<string, string[]>();
  await Promise.all(
    loose.slice(0, MAX_PARENT_LOOKUPS).map(async (e) => {
      try {
        const p = (await request({ method: "GET", path: `/v1/pages/${e.entity_id}`, query: { filter_properties: ["title"] } })) as {
          parent?: { data_source_id?: string; database_id?: string };
        };
        const ids = [p?.parent?.data_source_id, p?.parent?.database_id].filter((x): x is string => typeof x === "string");
        if (ids.length) parentOf.set(e.entity_id, ids);
      } catch {
        /* gone or not shared: stays unmapped */
      }
    }),
  );
  if (loose.length > MAX_PARENT_LOOKUPS) {
    errors.push({ section: "map", message: `${loose.length} changed pages aren't on the map; only the newest ${MAX_PARENT_LOOKUPS} were checked through their parent` });
  }
  const parents = await lookup([...new Set([...parentOf.values()].flat())]);

  const changes: Change[] = [];
  const unmapped: string[] = [];
  for (const e of entities) {
    const base = { id: e.entity_id, entity_type: e.entity_type, types: e.types, last: e.last, events: e.events };
    const rows = direct.get(e.entity_id);
    const viaParent = [...new Set((parentOf.get(e.entity_id) ?? []).flatMap((p) => parents.get(p) ?? []))];
    if (rows?.length) changes.push({ ...base, map_rows: [...new Set(rows)], matched_by: "direct" });
    else if (viaParent.length) changes.push({ ...base, map_rows: viaParent, matched_by: "parent" });
    else if (!unchecked.has(e.entity_id)) unmapped.push(e.entity_id);
  }
  const out: Changes = { errors, window, counts, changes, unmapped: { count: unmapped.length, ids: unmapped.slice(0, MAX_UNMAPPED_IDS) } };
  const notChecked = entities.map((e) => e.entity_id).filter((id) => unchecked.has(id));
  if (notChecked.length) out.unchecked = { count: notChecked.length, ids: notChecked.slice(0, MAX_UNMAPPED_IDS) };
  if (pending) out.pending = pending;
  return out;
}

/**
 * Where to cut a newest-first list at `keep` so nothing falls between this reply and `pending`
 * (whose `until` is exclusive). If the first item cut shares its last-change time with the last
 * item kept, every item at that time moves to the next call and `until` is that time plus 1 ms.
 * If every kept item shares it, the cut stays at `keep`, so a follow-up still makes progress.
 */
export function cutAt(list: { last: string }[], keep: number): { keep: number; until: string } {
  const t = list[keep - 1].last;
  if (list[keep]?.last !== t) return { keep, until: t };
  let k = keep;
  while (k > 0 && list[k - 1].last === t) k--;
  return k > 0 ? { keep: k, until: new Date(Date.parse(t) + 1).toISOString() } : { keep, until: t };
}

/**
 * Fit one reply: changes are newest first, so the oldest are cut, and `pending` asks for the window
 * up to the oldest change returned. Always returns at least one change, so a follow-up makes progress.
 */
export function fitChanges(c: Changes, input: ChangesInput, budget = MAX_TEXT): Changes {
  const size = (v: unknown) => JSON.stringify(v).length;
  if (size(c) <= budget) return c;
  if (c.changes.length < 2) return c; // nothing to cut that would make progress
  const out: Changes = { ...c, errors: [...c.errors], changes: [...c.changes] };
  const SLACK = 400; // room for the errors entry and pending added below
  let total = size(out);
  let n = out.changes.length;
  while (n > 1 && total + SLACK > budget) total -= size(out.changes[--n]) + 1;
  const { keep, until } = cutAt(c.changes, n);
  out.changes.length = keep;
  out.errors.push({ section: "changes", message: `returned the newest ${keep} of ${c.changes.length} mapped changes to stay under the reply cap; pending covers the rest` });
  out.pending = { since: input.since, until, ...(input.types?.length ? { types: input.types } : {}) };
  return out;
}

/** Usage-log fields: counts only, no ids. */
export function changesUsage(c: Changes, fitted: Changes, requests: number) {
  return { changes: c.changes.length, unmapped: c.unmapped.count, notion_requests: requests, truncated: fitted.pending !== undefined };
}
