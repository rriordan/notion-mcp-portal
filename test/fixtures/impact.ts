// Mock Workspace Map, Responsibilities and Scheduled Jobs for workspace_impact (unit tests and the
// mock e2e). `impactRoute` answers the handful of requests the tool makes, evaluating just the filter
// shapes it builds (and/or, contains, equals) over these rows.
export const MAP_DS = "mock-map";
export const RESP_DS = "mock-resp";
export const JOBS_DS = "mock-jobs";
export const CFG = { mapId: MAP_DS, dutiesId: RESP_DS, jobsId: JOBS_DS };
export const NOW = Date.parse("2026-12-10T12:00:00Z");

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const A_BARE = A.replace(/-/g, "");
const TRASHED = "99999999-9999-4999-8999-999999999999";
const PAIR = "14141414-1414-4414-8414-141414141414";
const DB16 = "16161616-1616-4616-8616-161616161616";
const DS16 = "16161616-1616-4616-8616-dddddddddd16";
const DB17 = "17171717-1717-4717-8717-171717171717";
const DS17 = "17171717-1717-4717-8717-dddddddddd17";
const many = (n: number) => Array.from({ length: n }, (_, i) => `x${i}`);

type Row = { id: string; [prop: string]: unknown };

const TYPES: Record<string, Record<string, string>> = {
  [MAP_DS]: {
    Name: "title", ID: "unique_id", Kind: "select", Status: "select", Link: "url", "Notion ID": "rich_text",
    Check: "rich_text", "Last verified": "date", "Connects to": "relation", "Connected from": "relation",
  },
  [RESP_DS]: {
    Duty: "title", ID: "rich_text", "Native ID": "unique_id", Status: "select", "Owner job": "relation",
    "Owner guide": "relation", Reads: "relation", Writes: "relation", "Relies on": "relation", Limits: "rich_text",
    "Job status": "rollup",
  },
  [JOBS_DS]: { Job: "title", ID: "unique_id", Status: "select", Scheduler: "select" },
};

const map = (n: number, p: Partial<Row> & { id: string }): Row => ({
  Name: `Row ${n}`, ID: n, Kind: "Page", Status: "Active", Check: "Opens", "Last verified": "2026-12-01", ...p,
});

const MAP: Row[] = [
  map(1, { id: "m1", Name: "Tasks", Kind: "Database", "Notion ID": A, Link: `https://app.notion.com/p/${A_BARE}`, "Connects to": ["m2"], "Connected from": ["m3"] }),
  map(2, { id: "m2", Name: "Projects", "Connected from": ["m1"] }),
  map(3, { id: "m3", Name: "Daily Plan", "Connects to": ["m1"] }),
  map(4, { id: "m4", Name: "Notion Tool Guide", Kind: "Guide" }),
  map(5, { id: "m5", Name: "Tasks: Today view", Kind: "View", Link: `https://app.notion.com/p/${A_BARE}?v=bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb` }),
  map(6, { id: "m6", Name: "Read a lot" }),
  map(7, { id: "m7", Name: "Read too much" }),
  map(8, { id: "m8", Name: "Quiet page" }),
  map(9, { id: "m9", Name: "Stale page", Check: "", "Last verified": "2026-10-01", "Notion ID": TRASHED }),
  map(10, { id: "m10", Name: "Old store", Status: "Retired" }),
  map(11, { id: "m11", Name: "Hermes", Kind: "Agent", Check: "" }),
  map(12, { id: "m12", Name: "Busy hub" }),
  map(13, { id: "m13", Name: "Written by a wide duty" }),
  map(14, { id: "m14", Name: "Old row", Status: "Retired", "Notion ID": PAIR }),
  map(15, { id: "m15", Name: "New row", "Notion ID": PAIR }),
  map(16, { id: "m16", Name: "Stored as database", Kind: "Database", "Notion ID": DB16 }),
  map(17, { id: "m17", Name: "Stored as data source", Kind: "Database", "Notion ID": DS17 }),
  map(18, { id: "m18", Name: "Read by many paused duties" }),
  map(19, { id: "m19", Name: "Written by a paused duty" }),
  map(20, { id: "m20", Name: "Busy neighbour", "Connected from": many(30) }),
  map(21, { id: "m21", Name: "Links to many", "Connects to": [...many(27), "m20", "x99"] }),
  ...Array.from({ length: 400 }, (_, i) =>
    map(100 + i, { id: `n${i}`, Name: `Neighbour ${i}: a page with a fairly long descriptive title`, Link: `https://app.notion.com/p/${String(i).padStart(32, "0")}`, "Connects to": ["m12"] }),
  ),
];

let native = 0;
const duty = (id: string, p: Partial<Row>): Row => ({ id: `d-${id}`, Duty: `Duty ${id}`, ID: id, "Native ID": ++native, Status: "Active", ...p });
const RESP: Row[] = [
  duty("R-1", { Writes: ["m1"], "Owner job": ["j1"], "Owner guide": ["m4"], "Job status": ["Active"], Limits: "Never deletes" }),
  duty("R-2", { Reads: ["m1"], "Owner job": ["j1"], "Job status": ["Active"] }),
  duty("R-5", { Reads: ["m5"] }),
  duty("R-9", { Status: "Retired", Reads: ["m1"] }),
  ...Array.from({ length: 250 }, (_, i) => duty(`R-6${i}`, { Reads: ["m6"] })),
  ...Array.from({ length: 600 }, (_, i) => duty(`R-7${i}`, { Reads: ["m7"] })),
  duty("R-90", { Reads: ["m9"], "Owner job": ["j2"], "Job status": ["Paused"] }),
  duty("R-100", { Writes: ["m10"], "Owner job": ["j1"], "Job status": ["Active"] }),
  duty("R-120", { Reads: ["m12"] }),
  duty("R-130", { Writes: [...many(27), "m13", "x98", "x97"], "Owner job": ["j1"], "Job status": ["Active"] }),
  duty("R-150", { Reads: ["m15"] }),
  ...Array.from({ length: 60 }, (_, i) => duty(`R-18${i}`, { Reads: ["m18"], "Owner job": ["j2"], "Job status": ["Paused"] })),
  duty("R-190", { Status: "Paused", Writes: ["m19"] }),
];

const JOBS: Row[] = [
  { id: "j1", Job: "Map keeper", ID: 1, Status: "Active", Scheduler: "Claude scheduled tasks" },
  { id: "j2", Job: "Link check", ID: 2, Status: "Paused", Scheduler: "Hermes cron" },
  { id: "j3", Job: "Unrelated", ID: 3, Status: "Active", Scheduler: "Hermes cron" },
];

const ROWS: Record<string, Row[]> = { [MAP_DS]: MAP, [RESP_DS]: RESP, [JOBS_DS]: JOBS };
const PREFIX: Record<string, string> = { [MAP_DS]: "MAP", [RESP_DS]: "RESP", [JOBS_DS]: "JOB" };

/** Notion page objects for the page GETs the tool makes. */
const PAGES: Record<string, unknown> = {
  "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee": { object: "page", id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", in_trash: false, parent: { type: "page_id", page_id: "x" } },
  "cccccccc-cccc-4ccc-8ccc-cccccccccccc": {
    object: "page", id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", in_trash: false,
    parent: { type: "data_source_id", data_source_id: A, database_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
  },
  [TRASHED]: { object: "page", id: TRASHED, in_trash: true, parent: { type: "page_id", page_id: "x" } },
};
const DATA_SOURCES: Record<string, unknown> = {
  [A]: { object: "data_source", id: A, in_trash: false, parent: { type: "database_id", database_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" } },
  [DS16]: { object: "data_source", id: DS16, in_trash: false, parent: { type: "database_id", database_id: DB16 } },
  [DS17]: { object: "data_source", id: DS17, in_trash: true, parent: { type: "database_id", database_id: DB17 } },
};
const DATABASES: Record<string, unknown> = {
  [DB16]: { object: "database", id: DB16, in_trash: false, data_sources: [{ id: DS16 }] },
  [DB17]: { object: "database", id: DB17, in_trash: true, data_sources: [{ id: DS17 }] },
};

function prop(ds: string, name: string, v: unknown): unknown {
  const type = TYPES[ds][name];
  const rt = (s: unknown) => [{ type: "text", plain_text: String(s), text: { content: String(s) } }];
  switch (type) {
    case "title":
    case "rich_text":
      return { type, [type]: v === undefined || v === "" ? [] : rt(v) };
    case "select":
      return { type, select: v === undefined ? null : { name: v } };
    case "url":
      return { type, url: v ?? null };
    case "date":
      return { type, date: v ? { start: v } : null };
    case "unique_id":
      return { type, unique_id: v === undefined ? null : { prefix: PREFIX[ds], number: v } };
    case "relation": {
      // Notion sends at most 25 items per relation in a query result.
      const ids = (v as string[]) ?? [];
      return { type, relation: ids.slice(0, 25).map((id) => ({ id })), has_more: ids.length > 25 };
    }
    case "rollup":
      return { type, rollup: { type: "array", array: ((v as string[]) ?? []).map((n) => ({ type: "select", select: { name: n } })) } };
  }
  return null;
}

function page(ds: string, row: Row) {
  const properties: Record<string, unknown> = {};
  for (const name of Object.keys(TYPES[ds])) properties[name] = prop(ds, name, row[name]);
  return { object: "page", id: row.id, url: `https://app.notion.com/p/${row.id}`, in_trash: false, properties };
}

type Filter = Record<string, any>;
function matches(ds: string, row: Row, f: Filter): boolean {
  if (f.or) return f.or.some((g: Filter) => matches(ds, row, g));
  if (f.and) return f.and.every((g: Filter) => matches(ds, row, g));
  const v = row[f.property];
  if (f.rich_text?.contains !== undefined) return String(v ?? "").includes(f.rich_text.contains);
  if (f.url?.contains !== undefined) return String(v ?? "").includes(f.url.contains);
  if (f.unique_id?.equals !== undefined) return v === f.unique_id.equals;
  if (f.relation?.contains !== undefined) return ((v as string[]) ?? []).includes(f.relation.contains);
  if (f.select?.equals !== undefined) return v === f.select.equals;
  if (f.select?.does_not_equal !== undefined) return v !== f.select.does_not_equal;
  throw new Error(`mock: unsupported filter ${JSON.stringify(f)}`);
}

/** The mock's reply to one Notion request, or undefined when the request isn't one of these. */
export function impactRoute(method: string, path: string, body: any): { status: number; body: unknown } | undefined {
  const q = /^\/v1\/data_sources\/([^/]+)\/query$/.exec(path);
  if (method === "POST" && q && ROWS[q[1]]) {
    const ds = q[1];
    const all = ROWS[ds].filter((r) => !body?.filter || matches(ds, r, body.filter));
    const size = Math.min(Number(body?.page_size ?? 100), 100);
    const start = Number(body?.start_cursor ?? 0);
    const next = start + size < all.length ? String(start + size) : null;
    return {
      status: 200,
      body: { object: "list", results: all.slice(start, start + size).map((r) => page(ds, r)), has_more: next !== null, next_cursor: next },
    };
  }
  const g = /^\/v1\/(pages|data_sources|databases)\/([^/]+)$/.exec(path);
  if (method === "GET" && g) {
    const found = g[1] === "pages" ? PAGES[g[2]] : g[1] === "data_sources" ? DATA_SOURCES[g[2]] : DATABASES[g[2]];
    if (found) return { status: 200, body: found };
    // Like Notion: a page read on a database or data source id is a 400, not a 404.
    if (g[1] === "pages" && (DATA_SOURCES[g[2]] || DATABASES[g[2]])) {
      return { status: 400, body: { object: "error", status: 400, code: "validation_error", message: `Provided ID ${g[2]} is a database, not a page.` } };
    }
    // Anything else falls through to the mock's own routes, or its 404.
  }
  return undefined;
}

/** For unit tests: a `send` that answers like notionRequest (throws on an error status). */
export async function impactSend(r: { method: string; path: string; body?: unknown }): Promise<unknown> {
  const res = impactRoute(r.method, r.path, r.body);
  if (!res && r.method === "GET") throw Object.assign(new Error(`Notion API 404 object_not_found`), { status: 404 });
  if (!res) throw new Error(`mock: no route for ${r.method} ${r.path}`);
  if (res.status >= 400) throw Object.assign(new Error(`Notion API ${res.status}`), { status: res.status });
  return res.body;
}
