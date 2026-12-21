/**
 * map-sync: the mechanical part of the nightly Workspace Map upkeep, run by this Worker's cron with
 * no AI. One run per night (America/Chicago date), done in slices: each cron invocation spends at
 * most MAP_SYNC_BUDGET Notion calls (default 40, so it fits the Free plan's 50 subrequests with room
 * for retries), about 3 a second, then saves where it stopped in the CHANGES store (job_state).
 *
 * Steps: read the map; list data sources and add a map row for each one the map doesn't name (at
 * most MAX_NEW_ROWS a run); count rows for Active Database rows; run Exists checks; count Active rows
 * with a blank Check; then, only if something was added, flagged or failed, write one Activity Log row.
 *
 * It never deletes or retires anything, never edits Check text, and on rows whose Check type is Query
 * or Judgment it writes only Rows and Rows counted (Database rows). Data source ids come from Worker
 * vars, never from code.
 */
import type { ChangeStore } from "./changes-store.ts";
import type { NotionRequest } from "./notion.ts";
import { propertyValue } from "./values.ts";

export interface MapSyncConfig {
  mapId: string;
  /** Activity Log data source; unset = the run's outcome goes to the Worker log only. */
  logId?: string;
  /** Notion calls per invocation. */
  budget: number;
}

export const DEFAULT_BUDGET = 40;
/** Fewest calls an invocation gets: the longest chain of calls saved only at its end (resolve a data source, read, write) must fit. */
export const MIN_BUDGET = 5;
export const MAX_NEW_ROWS = 10;
/** Shortest gap between two Notion calls: about 3 a second. */
export const CALL_GAP_MS = 340;
/** Invocations in a row that may fail on the same step before the run ends as Failed. */
export const MAX_FAILURES = 3;
/** Pages read when counting one data source (100 rows each). */
export const MAX_COUNT_PAGES = 200;
/** Table rows in the log page (Notion takes 100 children per block, the header is one). */
export const MAX_TABLE_ROWS = 99;
export const STATE_KEY = "map-sync";
const SEARCH_PAGE_SIZE = 10; // search replies carry each data source's full schema
const TIME_ZONE = "America/Chicago";
const NEW_ROW_CHECK = "Exists: data source opens, isn't in Trash or Archive, title matches. Rows counted nightly; flag a drop of more than 20% or a fall to 0.";
const MAP_FIELDS = ["Name", "ID", "Kind", "Status", "Link", "Notion ID", "Check", "Check type", "Rows"];

// ---------------------------------------------------------------------------
// Pure helpers (unit tested)
// ---------------------------------------------------------------------------
const ID_SRC = "[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}";
const undash = (id: string) => id.replace(/-/g, "").toLowerCase();
const dashed = (id: string) => undash(id).replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");

export interface ParsedNotionId {
  /** Every id in the text, dashed, in order. */
  ids: string[];
  dataSource?: string;
  database?: string;
  page?: string;
  view?: string;
}

/** A map row's Notion ID: a 32-hex or dashed id, or labelled ("database <id>; data source <id>", "page <id>"). */
export function parseNotionId(text: string | undefined): ParsedNotionId {
  const out: ParsedNotionId = { ids: [] };
  const re = new RegExp(`(?:\\b(data[ _]source|database|page|view)\\s*(?:id)?\\s*[:=]?\\s*)?(?<![0-9a-f])(${ID_SRC})(?![0-9a-f])`, "gi");
  for (const m of (text ?? "").matchAll(re)) {
    const id = dashed(m[2]);
    if (!out.ids.includes(id)) out.ids.push(id);
    const label = m[1]?.toLowerCase().replace("_", " ");
    if (label === "data source") out.dataSource ??= id;
    else if (label === "database") out.database ??= id;
    else if (label === "page") out.page ??= id;
    else if (label === "view") out.view ??= id;
  }
  return out;
}

/** Map title vs Notion title: trimmed, case-insensitive. */
export const titleMatches = (actual: string, name: string) => actual.trim().toLowerCase() === name.trim().toLowerCase();

/** A count to flag: below 80% of the previous Rows, or down to 0 from above 0. No previous count, no flag. */
export function isDrop(previous: number | undefined, next: number): boolean {
  if (typeof previous !== "number" || !(previous > 0)) return false;
  return next === 0 || next < previous * 0.8;
}

/** The night a run belongs to: the America/Chicago date. */
export function chicagoDate(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
}

export interface Item {
  kind: "added" | "flagged" | "failed";
  item: string;
  url?: string;
  change: string;
  ok: boolean;
  reason?: string;
}

/** Write a log row only when something was added, flagged or failed, or the run errored. Row-count updates alone don't count. */
export const shouldLog = (s: Pick<RunState, "items" | "error">) => s.items.length > 0 || s.error !== undefined;

export function outcome(s: RunState) {
  const n = (k: Item["kind"]) => s.items.filter((i) => i.kind === k).length;
  const added = n("added");
  const flagged = n("flagged");
  const failed = n("failed");
  const result = s.error !== undefined ? "Failed" : failed ? "Partial" : "Success";
  const plural = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const parts: string[] = [];
  if (added) parts.push(plural(added, "new map row"));
  if (failed) parts.push(`${plural(failed, "check")} failed`);
  if (flagged) parts.push(plural(flagged, "row-count drop"));
  if (s.carried) parts.push(`${plural(s.carried, "unmapped data source")} carried to the next run`);
  if (s.error !== undefined) parts.push(`run errored: ${s.error}`);
  let summary = parts.join(", ") || "Nothing changed";
  summary += `. ${s.counted} database rows counted; ${plural(s.blankChecks, "Active row")} without a Check.`;
  const next = failed || s.error !== undefined ? "Map keeper: retire or fix the failed rows" : flagged ? "Map keeper: look into the row-count drops" : "None needed";
  return { result, summary, next, countsLine: `${added + flagged} changed, ${failed} failed` };
}

// ---------------------------------------------------------------------------
// Run state
// ---------------------------------------------------------------------------
export interface SnapRow {
  id: string;
  url?: string;
  name: string;
  kind: string;
  status: string;
  notionId: string;
  link: string;
  checkType: string;
  checkBlank: boolean;
  rows?: number;
  /** The data source behind a Database row, once resolved. */
  ds?: string;
  /** Added by this run (already verified at creation). */
  isNew?: boolean;
}
interface Candidate {
  ds: string;
  db?: string;
  title: string;
  url?: string;
  parent?: { type: string; id?: string };
}
type Step = "map" | "search" | "create" | "counts" | "exists" | "log" | "done";
export interface RunState {
  v: 1;
  night: string;
  step: Step;
  cursor?: string;
  index: number;
  /** The row being counted: rows so far and whether paging is done. */
  count?: { n: number; pages: number; done: boolean };
  rows: SnapRow[];
  candidates: Candidate[];
  items: Item[];
  counted: number;
  carried: number;
  blankChecks: number;
  failures: number;
  error?: string;
  calls: number;
}

const newRun = (night: string): RunState => ({
  v: 1, night, step: "map", index: 0, rows: [], candidates: [], items: [], counted: 0, carried: 0, blankChecks: 0, failures: 0, calls: 0,
});

/** Thrown when the invocation's budget is spent; the state saved so far is where the next one resumes. */
class Paused extends Error {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const plain = (rt: unknown) => (Array.isArray(rt) ? rt.map((t) => str(isObj(t) ? t.plain_text ?? (isObj(t.text) ? t.text.content : "") : "")).join("") : "");
const isMissing = (e: unknown) => {
  const s = (e as { status?: unknown })?.status;
  return s === 400 || s === 404;
};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const trashed = (o: Obj) => o.in_trash === true || o.archived === true || o.is_archived === true;
/** A page's title: its title-type property as plain text. */
const pageTitle = (p: Obj) => {
  for (const prop of Object.values(isObj(p.properties) ? p.properties : {})) if (isObj(prop) && prop.type === "title") return plain(prop.title);
  return "";
};
const rt = (s: string, url?: string) => [{ type: "text", text: { content: s.slice(0, 1900), ...(url ? { link: { url } } : {}) } }];

function snapRow(p: Obj): SnapRow {
  const props = isObj(p.properties) ? p.properties : {};
  const v = (k: string) => propertyValue(props[k]);
  const rows = v("Rows");
  return {
    id: str(p.id),
    url: typeof p.url === "string" ? p.url : undefined,
    name: str(v("Name")),
    kind: str(v("Kind")),
    status: str(v("Status")),
    notionId: str(v("Notion ID")),
    link: str(v("Link")),
    checkType: str(v("Check type")) || "Judgment",
    checkBlank: str(v("Check")).trim() === "",
    ...(typeof rows === "number" ? { rows } : {}),
  };
}

// ---------------------------------------------------------------------------
// One invocation
// ---------------------------------------------------------------------------
export interface TickOptions {
  sleep?: (ms: number) => Promise<void>;
  log?: (fields: Obj) => void;
}

/**
 * One cron invocation: resume tonight's run (or start it), work until the budget is spent or the run
 * is done, and save the state. Returns the state as saved.
 */
export async function mapSyncTick(
  cfg: MapSyncConfig,
  store: ChangeStore,
  request: (r: NotionRequest) => Promise<unknown>,
  now: number,
  opts: TickOptions = {},
): Promise<RunState> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? ((f: Obj) => console.log(JSON.stringify({ event: "map_sync", ...f })));
  const tonight = chicagoDate(now);
  const saved = await store.getState(STATE_KEY);
  let s: RunState | undefined;
  try {
    s = saved ? (JSON.parse(saved) as RunState) : undefined;
  } catch {
    s = undefined;
  }
  if (s?.v !== 1) s = undefined;

  let left = Math.max(MIN_BUDGET, Math.floor(cfg.budget));
  let last = 0;
  const send = async (r: NotionRequest): Promise<unknown> => {
    if (left <= 0) throw new Paused();
    left--;
    const wait = last + CALL_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    if (s) s.calls++;
    return request(r);
  };
  const save = (st: RunState) => store.putState(STATE_KEY, JSON.stringify(st), new Date(now).toISOString());

  // A run left unfinished from an earlier night is closed as Failed before tonight's starts.
  if (s && s.night !== tonight && s.step !== "done") {
    s.error ??= `didn't finish on ${s.night}; stopped at the ${s.step} step`;
    s.step = "log";
    try {
      await runSteps(cfg, s, send, s.night);
    } catch (e) {
      if (e instanceof Paused) return (await save(s), s);
      s.step = "done";
    }
    log({ night: s.night, step: s.step, error: s.error, items: s.items.length });
  }
  if (!s || s.night !== tonight) s = newRun(tonight);
  if (s.step === "done") return s;

  try {
    await runSteps(cfg, s, send, tonight);
    s.failures = 0;
  } catch (e) {
    if (!(e instanceof Paused)) {
      s.failures++;
      log({ night: s.night, step: s.step, failure: s.failures, message: message(e) });
      if (s.failures >= MAX_FAILURES) {
        s.error = `the ${s.step} step failed ${s.failures} times: ${message(e)}`;
        s.step = "log";
        try {
          await runSteps(cfg, s, send, tonight);
        } catch {
          /* paused or failed: the next invocation writes the log row */
        }
      }
    } else s.failures = 0;
  }
  await save(s);
  const step = s.step as Step; // widened again: runSteps moved it on
  log({ night: s.night, step, calls: s.calls, items: s.items.length, ...(step === "done" ? outcome(s) : {}) });
  return s;
}

/** Work through the steps from s.step. Throws Paused when the budget runs out; any other throw is a step failure. */
async function runSteps(cfg: MapSyncConfig, s: RunState, send: (r: NotionRequest) => Promise<unknown>, today: string): Promise<void> {
  const record = (it: Item) => s.items.push(it);
  const next = (step: Step) => {
    s.step = step;
    s.cursor = undefined;
    s.index = 0;
    s.count = undefined;
  };
  const known = () => {
    const set = new Set<string>();
    for (const r of s.rows) for (const id of [...parseNotionId(r.notionId).ids, ...parseNotionId(r.link).ids]) set.add(undash(id));
    return set;
  };

  // 0. The map, every row (Retired ones too, so a retired database isn't added again).
  while (s.step === "map") {
    const page = (await send({
      method: "POST",
      path: `/v1/data_sources/${cfg.mapId}/query`,
      query: { filter_properties: MAP_FIELDS },
      noCache: true,
      body: { page_size: 100, ...(s.cursor ? { start_cursor: s.cursor } : {}) },
    })) as Obj;
    const results = Array.isArray(page.results) ? page.results.filter(isObj) : [];
    s.rows.push(...results.map(snapRow));
    const cursor = page.has_more && typeof page.next_cursor === "string" ? page.next_cursor : undefined;
    if (cursor) s.cursor = cursor;
    else {
      s.blankChecks = s.rows.filter((r) => r.status === "Active" && r.kind !== "Agent" && r.kind !== "External" && r.checkBlank).length;
      next("search");
    }
  }

  // 1a. Data sources the map doesn't name, by data source id or parent database id.
  if (s.step === "search") {
    const ids = known();
    for (const c of s.candidates) ids.add(undash(c.ds));
    while (s.step === "search") {
      const page = (await send({
        method: "POST",
        path: "/v1/search",
        body: { filter: { property: "object", value: "data_source" }, page_size: SEARCH_PAGE_SIZE, ...(s.cursor ? { start_cursor: s.cursor } : {}) },
      })) as Obj;
      for (const d of Array.isArray(page.results) ? page.results.filter(isObj) : []) {
        if (trashed(d) || typeof d.id !== "string") continue;
        const parent = isObj(d.parent) ? d.parent : {};
        const db = typeof parent.database_id === "string" ? parent.database_id : undefined;
        if (ids.has(undash(d.id)) || (db && ids.has(undash(db)))) continue;
        ids.add(undash(d.id));
        const dbParent = isObj(d.database_parent) ? d.database_parent : undefined;
        const ptype = dbParent ? str(dbParent.type) : "";
        s.candidates.push({
          ds: dashed(d.id),
          ...(db ? { db: dashed(db) } : {}),
          title: plain(d.title).trim(),
          ...(typeof d.url === "string" ? { url: d.url } : {}),
          ...(dbParent ? { parent: { type: ptype, ...(typeof dbParent[ptype] === "string" ? { id: dbParent[ptype] as string } : {}) } } : {}),
        });
      }
      const cursor = page.has_more && typeof page.next_cursor === "string" ? page.next_cursor : undefined;
      if (cursor) s.cursor = cursor;
      else {
        s.carried = Math.max(0, s.candidates.length - MAX_NEW_ROWS);
        next("create");
      }
    }
  }

  // 1b. A map row for each, up to MAX_NEW_ROWS; the rest wait for the next run.
  while (s.step === "create") {
    const c = s.candidates[s.index];
    if (!c || s.index >= MAX_NEW_ROWS) {
      next("counts");
      break;
    }
    let title = c.title;
    if (!title) {
      let where = "the workspace";
      try {
        if (c.parent?.type === "page_id" && c.parent.id) {
          const t = pageTitle((await send({ method: "GET", path: `/v1/pages/${c.parent.id}`, query: { filter_properties: ["title"] } })) as Obj).trim();
          where = t || "an untitled page";
        } else if (c.parent?.type && c.parent.type !== "workspace") where = "another block";
      } catch (e) {
        if (e instanceof Paused) throw e;
        where = "a page the integration can't read";
      }
      title = `New database (untitled, in ${where})`;
    }
    const url = c.url ?? `https://www.notion.so/${undash(c.db ?? c.ds)}`;
    try {
      const created = (await send({
        method: "POST",
        path: "/v1/pages",
        body: {
          parent: { type: "data_source_id", data_source_id: cfg.mapId },
          properties: {
            Name: { title: rt(title) },
            Kind: { select: { name: "Database" } },
            Status: { select: { name: "Active" } },
            Link: { url },
            "Notion ID": { rich_text: rt(c.ds) },
            Check: { rich_text: rt(NEW_ROW_CHECK) },
            "Check type": { select: { name: "Exists" } },
            "Last verified": { date: { start: today } },
          },
        },
      })) as Obj;
      const row: SnapRow = {
        id: str(created.id), url: typeof created.url === "string" ? created.url : undefined, name: title, kind: "Database", status: "Active",
        notionId: c.ds, link: url, checkType: "Exists", checkBlank: false, ds: c.ds, isNew: true,
      };
      s.rows.push(row); // counted in step 2 like any Database row, which fills Rows and Rows counted
      record({ kind: "added", item: title, url: row.url ?? url, change: "New map row (Kind Database) for an unmapped data source", ok: true });
    } catch (e) {
      if (e instanceof Paused) throw e;
      // Never re-sent: a write that may have landed would be added twice.
      record({ kind: "failed", item: title, url, change: "Map row not added", ok: false, reason: message(e) });
    }
    s.index++;
  }

  // 2. Row counts for Active Database rows.
  while (s.step === "counts") {
    const row = s.rows[s.index];
    if (!row) {
      next("exists");
      break;
    }
    if (row.status !== "Active" || row.kind !== "Database") {
      s.index++;
      continue;
    }
    const skipFail = row.checkType === "Exists"; // the Exists check reports a row that doesn't open
    try {
      if (!row.ds) row.ds = await resolveDataSource(row, send);
      if (!row.ds) {
        if (!skipFail) record({ kind: "failed", item: row.name, url: row.url, change: "Rows not counted", ok: false, reason: "no data source found from Notion ID or Link" });
        s.index++;
        continue;
      }
      s.count ??= { n: 0, pages: 0, done: false };
      while (!s.count.done) {
        if (s.count.pages >= MAX_COUNT_PAGES) throw new Error(`more than ${MAX_COUNT_PAGES * 100} rows; not counted`);
        const page = (await send({
          method: "POST",
          path: `/v1/data_sources/${row.ds}/query`,
          query: { filter_properties: ["title"] },
          noCache: true,
          body: { page_size: 100, ...(s.cursor ? { start_cursor: s.cursor } : {}) },
        })) as Obj;
        s.count.n += Array.isArray(page.results) ? page.results.length : 0;
        s.count.pages++;
        const cursor = page.has_more && typeof page.next_cursor === "string" ? page.next_cursor : undefined;
        s.cursor = cursor;
        if (!cursor) s.count.done = true;
      }
      const n = s.count.n;
      await send({ method: "PATCH", path: `/v1/pages/${row.id}`, body: { properties: { Rows: { number: n }, "Rows counted": { date: { start: today } } } } });
      if (isDrop(row.rows, n)) {
        const pct = Math.round((1 - n / row.rows!) * 100);
        record({ kind: "flagged", item: row.name, url: row.url, change: `Rows ${row.rows} → ${n}`, ok: true, reason: `count written; a drop of ${pct}%, flagged` });
      }
      row.rows = n;
      s.counted++;
    } catch (e) {
      if (e instanceof Paused) throw e;
      if (!(skipFail && isMissing(e))) record({ kind: "failed", item: row.name, url: row.url, change: "Rows not counted", ok: false, reason: message(e) });
    }
    s.index++;
    s.cursor = undefined;
    s.count = undefined;
  }

  // 3. Exists checks.
  while (s.step === "exists") {
    const row = s.rows[s.index];
    if (!row) {
      next("log");
      break;
    }
    if (row.status !== "Active" || row.checkType !== "Exists" || row.isNew) {
      s.index++;
      continue;
    }
    const fail = (reason: string) => record({ kind: "failed", item: row.name, url: row.url, change: "Exists check failed; row left as it was", ok: false, reason });
    try {
      const r = await openItem(row, send);
      if (typeof r === "string") fail(r);
      else if (trashed(r.o)) fail(`${r.what} is in Trash or archived`);
      else if (!titleMatches(r.title, row.name)) fail(`title is "${r.title.slice(0, 200)}", not "${row.name}"`);
      else await send({ method: "PATCH", path: `/v1/pages/${row.id}`, body: { properties: { "Last verified": { date: { start: today } } } } });
    } catch (e) {
      if (e instanceof Paused) throw e;
      fail(`not checked: ${message(e)}`);
    }
    s.index++;
  }

  // 4 (coverage) was counted with the map. 5. The log row, only when something was added, flagged or failed.
  if (s.step === "log") {
    if (shouldLog(s) && cfg.logId) {
      try {
        await send(logRequest(cfg.logId, s));
      } catch (e) {
        if (e instanceof Paused) throw e;
        // Not re-sent: a timed-out create may have landed, and a second row would be a duplicate.
        console.error(JSON.stringify({ event: "map_sync", night: s.night, log_row: "failed", message: message(e) }));
      }
    }
    next("done");
  }
}

/** A Database row's data source: a labelled data source id, else the first id as a data source, else that id's database's first data source. */
async function resolveDataSource(row: SnapRow, send: (r: NotionRequest) => Promise<unknown>): Promise<string | undefined> {
  const parsed = parseNotionId(row.notionId);
  if (parsed.dataSource) return parsed.dataSource;
  const id = parsed.database ?? parsed.ids[0] ?? parseNotionId(row.link).ids[0];
  if (!id) return undefined;
  if (!parsed.database) {
    try {
      await send({ method: "GET", path: `/v1/data_sources/${id}` });
      return id;
    } catch (e) {
      if (!isMissing(e)) throw e;
    }
  }
  const db = (await send({ method: "GET", path: `/v1/databases/${id}` })) as Obj;
  const first = Array.isArray(db.data_sources) ? db.data_sources.find(isObj) : undefined;
  return typeof first?.id === "string" ? first.id : undefined;
}

/** Read the object a row points at, or say why it doesn't open. */
async function openItem(row: SnapRow, send: (r: NotionRequest) => Promise<unknown>): Promise<{ o: Obj; title: string; what: string } | string> {
  const parsed = parseNotionId(row.notionId);
  const fromLink = parseNotionId(row.link).ids[0];
  const read = async (path: string, query?: NotionRequest["query"]) => {
    try {
      return (await send({ method: "GET", path, ...(query ? { query } : {}) })) as Obj;
    } catch (e) {
      if (isMissing(e)) return undefined;
      throw e;
    }
  };
  if (row.kind === "Database") {
    const ds = row.ds ?? (await resolveDataSourceOrMissing(row, send));
    if (!ds) return "data source doesn't open (no data source found from Notion ID or Link)";
    const o = await read(`/v1/data_sources/${ds}`);
    return o ? { o, title: plain(o.title), what: "data source" } : `data source ${ds} doesn't open (not found or not shared with the integration)`;
  }
  if (row.kind === "View") {
    const id = parsed.view ?? parsed.ids[0] ?? fromLink;
    if (!id) return "no id in Notion ID or Link";
    const o = await read(`/v1/views/${id}`);
    return o ? { o, title: str(o.name), what: "view" } : `view ${id} doesn't open (not found or not shared with the integration)`;
  }
  const id = parsed.page ?? parsed.ids[0] ?? fromLink;
  if (!id) return "no id in Notion ID or Link";
  const o = await read(`/v1/pages/${id}`, { filter_properties: ["title"] });
  return o ? { o, title: pageTitle(o), what: "page" } : `page ${id} doesn't open (not found or not shared with the integration)`;
}

async function resolveDataSourceOrMissing(row: SnapRow, send: (r: NotionRequest) => Promise<unknown>): Promise<string | undefined> {
  try {
    return (row.ds = await resolveDataSource(row, send));
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

/** The one Activity Log row for a run: properties, a counts line, an Outcome heading and one table. */
export function logRequest(logId: string, s: RunState): NotionRequest {
  const o = outcome(s);
  const cells = (a: ReturnType<typeof rt>, b: string, c: string) => ({ type: "table_row", table_row: { cells: [a, rt(b), rt(c)] } });
  const shown = s.items.slice(0, MAX_TABLE_ROWS - 1);
  const rows = [
    cells(rt("Item"), "What changed", "Verification"),
    ...shown.map((i) => cells(rt(i.item || "(untitled)", i.url), i.change, `${i.ok ? "✅" : "❌"}${i.reason ? ` ${i.reason}` : ""}`)),
  ];
  const children: unknown[] = [
    { type: "paragraph", paragraph: { rich_text: rt(o.countsLine) } },
    { type: "heading_2", heading_2: { rich_text: rt("Outcome") } },
  ];
  if (s.items.length) children.push({ type: "table", table: { table_width: 3, has_column_header: true, has_row_header: false, children: rows } });
  if (s.items.length > shown.length) children.push({ type: "paragraph", paragraph: { rich_text: rt(`…and ${s.items.length - shown.length} more not listed.`) } });
  if (s.error !== undefined) children.push({ type: "paragraph", paragraph: { rich_text: rt(`Run error: ${s.error}`) } });
  return {
    method: "POST",
    path: "/v1/pages",
    body: {
      parent: { type: "data_source_id", data_source_id: logId },
      properties: {
        Entry: { title: rt("Map sync nightly run") },
        Type: { select: { name: "Cron run" } },
        Interface: { select: { name: "Scheduled" } },
        Device: { select: { name: "Cloud" } },
        Result: { select: { name: o.result } },
        Summary: { rich_text: rt(o.summary) },
        "Next Action": { rich_text: rt(o.next) },
      },
      children,
    },
  };
}

/** The Worker's config for map-sync, or why it is off. */
export function mapSyncConfig(env: { WORKSPACE_MAP_DATA_SOURCE_ID?: string; ACTIVITY_LOG_DATA_SOURCE_ID?: string; MAP_SYNC_BUDGET?: string | number }): MapSyncConfig | undefined {
  const mapId = env.WORKSPACE_MAP_DATA_SOURCE_ID?.trim();
  if (!mapId) return undefined;
  const b = Number(env.MAP_SYNC_BUDGET);
  const logId = env.ACTIVITY_LOG_DATA_SOURCE_ID?.trim();
  return { mapId, ...(logId ? { logId } : {}), budget: Number.isFinite(b) && b >= 1 ? Math.max(MIN_BUDGET, Math.floor(b)) : DEFAULT_BUDGET };
}
