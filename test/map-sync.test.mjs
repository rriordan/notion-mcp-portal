// map-sync: Notion ID parsing, title matching, the drop rule, budget/cursor resumption, and the log decision.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_NEW_ROWS, STATE_KEY, chicagoDate, isDrop, logRequest, mapSyncConfig, mapSyncTick, outcome, parseNotionId, shouldLog, titleMatches } from "../src/map-sync.ts";
import { memoryStore } from "./fixtures/changes.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const bare = (id) => id.replace(/-/g, "");

test("parseNotionId: bare, dashed, labelled, link and junk", () => {
  assert.deepEqual(parseNotionId(bare(A)), { ids: [A] });
  assert.deepEqual(parseNotionId(A.toUpperCase()), { ids: [A] });
  assert.deepEqual(parseNotionId(`database ${bare(A)}; data source ${B}`), { ids: [A, B], database: A, dataSource: B });
  assert.deepEqual(parseNotionId(`page ${A}`), { ids: [A], page: A });
  assert.deepEqual(parseNotionId(`data_source: ${bare(B)}`), { ids: [B], dataSource: B });
  assert.deepEqual(parseNotionId(`https://app.notion.com/p/Tasks-${bare(A)}?v=${bare(B)}`), { ids: [A, B] });
  assert.deepEqual(parseNotionId(""), { ids: [] });
  assert.deepEqual(parseNotionId(undefined), { ids: [] });
  assert.deepEqual(parseNotionId("not an id 1234"), { ids: [] });
  // 33 hex characters is not an id.
  assert.deepEqual(parseNotionId(bare(A) + "a"), { ids: [] });
});

test("titleMatches: trimmed and case-insensitive, otherwise exact", () => {
  assert.ok(titleMatches("  Tasks ", "tasks"));
  assert.ok(titleMatches("Activity Log", "ACTIVITY LOG"));
  assert.ok(!titleMatches("Tasks (old)", "Tasks"));
  assert.ok(!titleMatches("", "Tasks"));
});

test("isDrop: below 80% or down to 0 is flagged; no previous count is not", () => {
  assert.equal(isDrop(100, 80), false);
  assert.equal(isDrop(100, 79), true);
  assert.equal(isDrop(5, 0), true);
  assert.equal(isDrop(0, 0), false);
  assert.equal(isDrop(undefined, 0), false);
  assert.equal(isDrop(100, 150), false);
  assert.equal(isDrop(1, 0), true);
});

test("chicagoDate: the night's date in America/Chicago", () => {
  assert.equal(chicagoDate(Date.parse("2026-12-21T06:00:00Z")), "2026-12-21");
  assert.equal(chicagoDate(Date.parse("2026-12-21T05:59:00Z")), "2026-12-20");
  assert.equal(chicagoDate(Date.parse("2026-07-01T07:50:00Z")), "2026-07-01");
});

test("shouldLog: only when something was added, flagged or failed, or the run errored", () => {
  assert.equal(shouldLog({ items: [] }), false);
  assert.equal(shouldLog({ items: [{ kind: "flagged" }] }), true);
  assert.equal(shouldLog({ items: [], error: "boom" }), true);
});

test("outcome: result, summary and next action", () => {
  const base = { items: [], counted: 3, carried: 0, blankChecks: 1 };
  assert.equal(outcome(base).result, "Success");
  const items = [
    { kind: "added", item: "a", change: "", ok: true },
    { kind: "added", item: "b", change: "", ok: true },
    { kind: "failed", item: "c", change: "", ok: false },
    { kind: "flagged", item: "d", change: "", ok: true },
  ];
  const o = outcome({ ...base, items });
  assert.equal(o.result, "Partial");
  assert.match(o.summary, /^2 new map rows, 1 check failed, 1 row-count drop\./);
  assert.equal(o.next, "Map keeper: retire or fix the failed rows");
  assert.equal(o.countsLine, "3 changed, 1 failed");
  assert.equal(outcome({ ...base, error: "x" }).result, "Failed");
  assert.equal(outcome({ ...base, items: [items[0]] }).next, "None needed");
});

test("mapSyncConfig: off without the map id; budget defaults to 40", () => {
  assert.equal(mapSyncConfig({}), undefined);
  assert.deepEqual(mapSyncConfig({ WORKSPACE_MAP_DATA_SOURCE_ID: " m " }), { mapId: "m", budget: 40 });
  assert.deepEqual(mapSyncConfig({ WORKSPACE_MAP_DATA_SOURCE_ID: "m", MAP_SYNC_BUDGET: "12", ACTIVITY_LOG_DATA_SOURCE_ID: "log" }), { mapId: "m", logId: "log", budget: 12 });
  assert.equal(mapSyncConfig({ WORKSPACE_MAP_DATA_SOURCE_ID: "m", MAP_SYNC_BUDGET: "zero" }).budget, 40);
  assert.equal(mapSyncConfig({ WORKSPACE_MAP_DATA_SOURCE_ID: "m", MAP_SYNC_BUDGET: "2" }).budget, 5);
});

// ---------------------------------------------------------------------------
// A fake Notion for whole runs
// ---------------------------------------------------------------------------
const id = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const MAP = "map-ds";
const LOG = "log-ds";
const title = (s) => [{ plain_text: s }];
const mapPage = (n, p) => ({
  id: `row${n}`,
  url: `https://www.notion.so/row${n}`,
  properties: {
    Name: { type: "title", title: title(p.Name) },
    Kind: { type: "select", select: { name: p.Kind } },
    Status: { type: "select", select: { name: p.Status ?? "Active" } },
    "Notion ID": { type: "rich_text", rich_text: p["Notion ID"] ? title(p["Notion ID"]) : [] },
    Link: { type: "url", url: p.Link ?? null },
    Check: { type: "rich_text", rich_text: p.Check === "" ? [] : title(p.Check ?? "Opens") },
    "Check type": { type: "select", select: p["Check type"] ? { name: p["Check type"] } : null },
    Rows: { type: "number", number: p.Rows ?? null },
  },
});

function fakeNotion() {
  const DS1 = id(1); // mapped, 250 rows, was 300 (no flag: 83%)
  const DS2 = id(2); // mapped via its database id, 10 rows, was 100 (flag)
  const DB2 = id(22);
  const PAGE = id(3); // Exists page, title matches
  const GONE = id(4); // Exists page, missing
  const NEW = Array.from({ length: 12 }, (_, i) => id(100 + i)); // unmapped data sources
  const map = [
    mapPage(1, { Name: "Tasks", Kind: "Database", "Notion ID": DS1, "Check type": "Exists", Rows: 300 }),
    mapPage(2, { Name: "Notes", Kind: "Database", "Notion ID": `database ${DB2}`, "Check type": "Query", Rows: 100 }),
    mapPage(3, { Name: "Home", Kind: "Page", "Notion ID": bare(PAGE), "Check type": "Exists" }),
    mapPage(4, { Name: "Old guide", Kind: "Guide", Link: `https://app.notion.com/p/${bare(GONE)}`, "Check type": "Exists" }),
    mapPage(5, { Name: "Bot", Kind: "Agent", Check: "" }),
    mapPage(6, { Name: "Loose", Kind: "Page", Check: "" }),
    mapPage(7, { Name: "Retired db", Kind: "Database", Status: "Retired", "Notion ID": id(9) }),
  ];
  const sources = [
    { object: "data_source", id: DS1, title: title("Tasks"), parent: { type: "database_id", database_id: id(11) } },
    { object: "data_source", id: DS2, title: title("Notes"), parent: { type: "database_id", database_id: DB2 } },
    { object: "data_source", id: id(9), title: title("Retired db"), parent: { type: "database_id", database_id: id(99) } },
    { object: "data_source", id: id(8), title: title("Trashed"), in_trash: true, parent: { type: "database_id", database_id: id(88) } },
    ...NEW.map((d, i) => ({
      object: "data_source", id: d, title: i === 0 ? [] : title(`New ${i}`),
      parent: { type: "database_id", database_id: id(200 + i) },
      database_parent: { type: "page_id", page_id: PAGE },
    })),
  ];
  const counts = { [DS1]: 250, [DS2]: 10 };
  for (const d of NEW) counts[d] = 3;
  const calls = [];
  const writes = [];
  const missing = () => Object.assign(new Error("Notion API 404 object_not_found"), { status: 404 });
  const paged = (all, body, size) => {
    const start = Number(body.start_cursor ?? 0);
    const results = all.slice(start, start + size);
    const more = start + size < all.length;
    return { results, has_more: more, next_cursor: more ? String(start + size) : null };
  };
  async function send(r) {
    calls.push(`${r.method} ${r.path}`);
    const body = r.body ?? {};
    if (r.method === "POST" && r.path === `/v1/data_sources/${MAP}/query`) return paged(map, body, 3);
    if (r.method === "POST" && r.path === "/v1/search") return paged(sources, body, body.page_size);
    let m = /^\/v1\/data_sources\/([^/]+)\/query$/.exec(r.path);
    if (m && r.method === "POST") {
      if (!(m[1] in counts)) throw missing();
      return paged(Array.from({ length: counts[m[1]] }, (_, i) => ({ id: `p${i}` })), body, 100);
    }
    m = /^\/v1\/data_sources\/([^/]+)$/.exec(r.path);
    if (m) {
      const d = sources.find((x) => x.id === m[1]);
      if (!d) throw missing();
      return d;
    }
    m = /^\/v1\/databases\/([^/]+)$/.exec(r.path);
    if (m) {
      if (m[1] === DB2) return { id: DB2, data_sources: [{ id: DS2 }] };
      throw missing();
    }
    m = /^\/v1\/pages\/([^/]+)$/.exec(r.path);
    if (m && r.method === "GET") {
      if (m[1] === PAGE) return { id: PAGE, properties: { title: { type: "title", title: title("home ") } } };
      throw missing();
    }
    if (r.method === "PATCH" || (r.method === "POST" && r.path === "/v1/pages")) {
      writes.push(r);
      return { id: `new${writes.length}`, url: `https://www.notion.so/new${writes.length}` };
    }
    throw new Error(`unexpected ${r.method} ${r.path}`);
  }
  return { send, calls, writes, NEW, DS2 };
}

const NIGHT = Date.parse("2026-12-21T06:00:00Z");
const quiet = { sleep: async () => {}, log: () => {} };

async function runNight(budget, notion = fakeNotion(), store = memoryStore()) {
  const cfg = { mapId: MAP, logId: LOG, budget };
  let s;
  let ticks = 0;
  do {
    const before = notion.calls.length;
    s = await mapSyncTick(cfg, store, notion.send, NIGHT + ticks * 600_000, quiet);
    assert.ok(notion.calls.length - before <= budget, `tick ${ticks} made ${notion.calls.length - before} calls, budget ${budget}`);
    ticks++;
  } while (s.step !== "done" && ticks < 500);
  return { s, ticks, notion, store };
}

test("a whole run: new rows (capped), counts, drops, Exists checks, coverage, one log row", async () => {
  const { s, notion } = await runNight(1000);
  const creates = notion.writes.filter((w) => w.method === "POST" && w.body.parent.data_source_id === MAP);
  assert.equal(creates.length, MAX_NEW_ROWS);
  assert.equal(s.carried, 2);
  assert.equal(creates[0].body.properties.Name.title[0].text.content, "New database (untitled, in home)");
  assert.equal(creates[1].body.properties.Name.title[0].text.content, "New 1");
  assert.equal(creates[1].body.properties["Check type"].select.name, "Exists");
  assert.equal(creates[1].body.properties["Notion ID"].rich_text[0].text.content, notion.NEW[1]);
  assert.equal(creates[1].body.properties["Last verified"].date.start, "2026-12-21");

  const patches = notion.writes.filter((w) => w.method === "PATCH");
  const rowsOf = (pid) => patches.find((p) => p.path === `/v1/pages/${pid}` && p.body.properties.Rows)?.body.properties;
  assert.equal(rowsOf("row1").Rows.number, 250);
  assert.equal(rowsOf("row1")["Rows counted"].date.start, "2026-12-21");
  assert.equal(rowsOf("row2").Rows.number, 10);
  assert.equal(rowsOf("new1").Rows.number, 3); // a new row gets its count in step 2
  assert.equal(rowsOf("row7"), undefined); // Retired: untouched
  // Exists passes set Last verified; the missing page is left alone; nothing ever edits Check, Status or Name.
  assert.ok(patches.some((p) => p.path === "/v1/pages/row3" && p.body.properties["Last verified"]));
  assert.ok(patches.some((p) => p.path === "/v1/pages/row1" && p.body.properties["Last verified"]));
  assert.ok(!patches.some((p) => p.path === "/v1/pages/row4"));
  assert.ok(!patches.some((p) => p.path === "/v1/pages/row2" && p.body.properties["Last verified"])); // Query check type
  for (const p of patches) for (const k of Object.keys(p.body.properties)) assert.ok(["Rows", "Rows counted", "Last verified"].includes(k), k);

  assert.equal(s.blankChecks, 1); // Loose; the Agent row is exempt
  const kinds = s.items.map((i) => `${i.kind}:${i.item}`);
  assert.ok(kinds.includes("flagged:Notes"));
  assert.ok(!kinds.includes("flagged:Tasks"));
  assert.ok(kinds.includes("failed:Old guide"));

  const logs = notion.writes.filter((w) => w.method === "POST" && w.body.parent.data_source_id === LOG);
  assert.equal(logs.length, 1);
  const props = logs[0].body.properties;
  assert.equal(props.Result.select.name, "Partial");
  assert.equal(props.Type.select.name, "Cron run");
  assert.match(props.Summary.rich_text[0].text.content, /^10 new map rows, 1 check failed, 1 row-count drop, 2 unmapped data sources carried/);
  assert.equal(props["Next Action"].rich_text[0].text.content, "Map keeper: retire or fix the failed rows");
  const [counts, heading, table] = logs[0].body.children;
  assert.equal(counts.paragraph.rich_text[0].text.content, "11 changed, 1 failed");
  assert.equal(heading.heading_2.rich_text[0].text.content, "Outcome");
  assert.equal(table.table.children.length, 1 + s.items.length);
});

test("a small budget resumes from the saved cursor and ends with the same writes", async () => {
  const big = await runNight(1000);
  const small = await runNight(5);
  assert.ok(small.ticks > 10, `only ${small.ticks} ticks`);
  const key = (w) => `${w.method} ${w.path} ${JSON.stringify(w.body)}`.replace(/new\d+/g, "new");
  assert.deepEqual(small.notion.writes.map(key).sort(), big.notion.writes.map(key).sort());
  assert.deepEqual(small.s.items.map((i) => i.item), big.s.items.map((i) => i.item));
});

test("a finished night is not run again; the next night starts a new run", async () => {
  const { notion, store } = await runNight(1000);
  const n = notion.calls.length;
  const again = await mapSyncTick({ mapId: MAP, logId: LOG, budget: 40 }, store, notion.send, NIGHT + 3_600_000, quiet);
  assert.equal(again.step, "done");
  assert.equal(notion.calls.length, n);
  const tomorrow = await mapSyncTick({ mapId: MAP, logId: LOG, budget: 2 }, store, notion.send, NIGHT + 86_400_000, quiet);
  assert.equal(tomorrow.night, "2026-12-22");
  assert.notEqual(tomorrow.step, "done");
});

test("an unfinished run is closed as Failed when the next night starts", async () => {
  const notion = fakeNotion();
  const store = memoryStore();
  await mapSyncTick({ mapId: MAP, logId: LOG, budget: 2 }, store, notion.send, NIGHT, quiet);
  const s = await mapSyncTick({ mapId: MAP, logId: LOG, budget: 2 }, store, notion.send, NIGHT + 86_400_000, quiet);
  const logs = notion.writes.filter((w) => w.body?.parent?.data_source_id === LOG);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].body.properties.Result.select.name, "Failed");
  assert.equal(s.night, "2026-12-22");
});

test("nothing added, flagged or failed: no log row", async () => {
  const store = memoryStore();
  const calls = [];
  const writes = [];
  const send = async (r) => {
    calls.push(r.path);
    if (r.path === `/v1/data_sources/${MAP}/query`) return { results: [mapPage(1, { Name: "Tasks", Kind: "Database", "Notion ID": A, Rows: 5 })] };
    if (r.path === "/v1/search") return { results: [{ id: A, title: title("Tasks"), parent: { type: "database_id", database_id: B } }] };
    if (r.path === `/v1/data_sources/${A}`) return { id: A, title: title("Tasks") };
    if (r.path === `/v1/data_sources/${A}/query`) return { results: [1, 2, 3, 4, 5].map((i) => ({ id: `p${i}` })) };
    writes.push(r);
    return {};
  };
  const s = await mapSyncTick({ mapId: MAP, logId: LOG, budget: 40 }, store, send, NIGHT, quiet);
  assert.equal(s.step, "done");
  assert.deepEqual(s.items, []);
  assert.deepEqual(writes.map((w) => w.path), ["/v1/pages/row1"]); // only the row count
  assert.ok(JSON.parse(await store.getState(STATE_KEY)).step === "done");
});

test("a step that keeps failing ends the run as Failed after three invocations", async () => {
  const store = memoryStore();
  const writes = [];
  const send = async (r) => {
    if (r.path === `/v1/data_sources/${MAP}/query`) throw Object.assign(new Error("Notion API 503"), { status: 503 });
    writes.push(r);
    return {};
  };
  const cfg = { mapId: MAP, logId: LOG, budget: 40 };
  for (let i = 0; i < 2; i++) assert.equal((await mapSyncTick(cfg, store, send, NIGHT + i, quiet)).step, "map");
  const s = await mapSyncTick(cfg, store, send, NIGHT + 2, quiet);
  assert.equal(s.step, "done");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.properties.Result.select.name, "Failed");
});

test("logRequest: long tables are cut with a note", () => {
  const items = Array.from({ length: 150 }, (_, i) => ({ kind: "failed", item: `r${i}`, change: "x", ok: false, reason: "gone" }));
  const r = logRequest(LOG, { items, counted: 0, carried: 0, blankChecks: 0 });
  const table = r.body.children[2];
  assert.ok(table.table.children.length <= 99);
  assert.match(r.body.children[3].paragraph.rich_text[0].text.content, /more not listed/);
  assert.equal(table.table.children[1].table_row.cells[2][0].text.content, "❌ gone");
});
