// workspace_changes: events since a time, mapped to Workspace Map rows, capped and fitted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_ENTITIES, buildChanges, changesUsage, fitChanges } from "../src/changes.ts";
import { memoryStore } from "./fixtures/changes.ts";
import { CFG, impactSend } from "./fixtures/impact.ts";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ROW_PAGE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const LOOSE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const ev = (id, type, entity, etype, ts) => ({ event_id: id, type, entity_id: entity, entity_type: etype, ts });

async function seeded() {
  const store = memoryStore();
  await store.insertEvent(ev("1", "data_source.schema_updated", A, "data_source", "2026-12-10T10:00:00.000Z"));
  await store.insertEvent(ev("2", "page.content_updated", ROW_PAGE, "page", "2026-12-10T10:30:00.000Z"));
  await store.insertEvent(ev("3", "page.properties_updated", ROW_PAGE, "page", "2026-12-10T10:40:00.000Z"));
  await store.insertEvent(ev("4", "page.created", LOOSE, "page", "2026-12-10T11:00:00.000Z"));
  await store.insertEvent(ev("5", "page.created", LOOSE, "page", "2026-12-01T11:00:00.000Z")); // before the window
  return store;
}
const run = async (store, input) => {
  const calls = [];
  const send = (r) => (calls.push(`${r.method} ${r.path}`), impactSend(r));
  return { out: await buildChanges({ mapId: CFG.mapId }, store, input, send, NOW), calls };
};

test("maps changed entities: direct, through a page's parent, and unmapped", async () => {
  const { out, calls } = await run(await seeded(), { since: "2026-12-10T00:00:00Z" });
  assert.equal(Object.keys(out)[0], "errors");
  assert.deepEqual(out.errors, []);
  assert.deepEqual(out.counts, { "data_source.schema_updated": 1, "page.content_updated": 1, "page.properties_updated": 1, "page.created": 1 });
  const byId = Object.fromEntries(out.changes.map((c) => [c.id, c]));
  assert.deepEqual(byId[A].map_rows.sort(), ["MAP-1", "MAP-5"]);
  assert.equal(byId[A].matched_by, "direct");
  assert.equal(byId[ROW_PAGE].matched_by, "parent");
  assert.deepEqual(byId[ROW_PAGE].types, ["page.content_updated", "page.properties_updated"]);
  assert.equal(byId[ROW_PAGE].events, 2);
  assert.deepEqual(out.unmapped, { count: 1, ids: [LOOSE] });
  assert.ok(calls.length <= 5, calls.join("\n"));
});

test("until and types narrow the window", async () => {
  const { out } = await run(await seeded(), { since: "2026-12-10T00:00:00Z", until: "2026-12-10T10:35:00Z", types: ["page.content_updated"] });
  assert.deepEqual(out.counts, { "page.content_updated": 1 });
  assert.deepEqual(out.changes.map((c) => c.id), [ROW_PAGE]);
});

test("refuses a bad since or until", async () => {
  await assert.rejects(run(memoryStore(), { since: "yesterday" }), /since/);
  await assert.rejects(run(memoryStore(), { since: "2026-12-10T00:00:00Z", until: "nope" }), /until/);
});

test("past the entity cap: the newest are returned and pending names the older window", async () => {
  const store = memoryStore();
  for (let i = 0; i < MAX_ENTITIES + 20; i++) {
    const id = `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;
    await store.insertEvent(ev(`e${i}`, "page.created", id, "data_source", new Date(NOW - (i + 1) * 60_000).toISOString()));
  }
  const { out } = await run(store, { since: "2026-12-01T00:00:00Z" });
  assert.equal(out.unmapped.count, MAX_ENTITIES);
  assert.ok(out.errors.some((e) => /newest 100/.test(e.message)), JSON.stringify(out.errors));
  assert.deepEqual(out.pending, { since: "2026-12-01T00:00:00Z", until: new Date(NOW - MAX_ENTITIES * 60_000).toISOString() });
  assert.ok(!out.pending || out.unchecked === undefined);
});

test("fitChanges trims the oldest changes into pending when the reply is too long", async () => {
  const changes = Array.from({ length: 300 }, (_, i) => ({
    id: `id-${i}`, entity_type: "page", types: ["page.content_updated"], last: new Date(NOW - i * 1000).toISOString(), events: 1,
    map_rows: ["MAP-1"], matched_by: "direct",
  }));
  const big = { errors: [], window: { since: "2026-12-01T00:00:00Z" }, counts: {}, changes, unmapped: { count: 0, ids: [] } };
  const fitted = fitChanges(big, { since: "2026-12-01T00:00:00Z" }, 6_000);
  assert.ok(JSON.stringify(fitted).length <= 6_000);
  const kept = fitted.changes.length;
  assert.ok(kept > 0 && kept < 300);
  assert.equal(fitted.pending.until, changes[kept - 1].last);
});

test("usage log: counts only, no ids", async () => {
  const { out, calls } = await run(await seeded(), { since: "2026-12-10T00:00:00Z" });
  const u = changesUsage(out, out, calls.length);
  assert.deepEqual(u, { changes: 2, unmapped: 1, notion_requests: calls.length, truncated: false });
});

test("a tie at the entity cap moves every tied entity to pending, whole", async () => {
  const store = memoryStore();
  const T = new Date(NOW - 3_600_000).toISOString();
  for (let i = 0; i < MAX_ENTITIES - 2; i++) {
    const id = `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`;
    await store.insertEvent(ev(`n${i}`, "page.created", id, "data_source", new Date(NOW - (i + 1) * 1000).toISOString()));
  }
  for (let i = 0; i < 5; i++) await store.insertEvent(ev(`t${i}`, "page.created", `ffffff0${i}-0000-4000-8000-000000000000`, "data_source", T));
  const { out } = await run(store, { since: "2026-12-01T00:00:00Z" });
  assert.equal(out.unmapped.count, MAX_ENTITIES - 2);
  assert.deepEqual(out.pending, { since: "2026-12-01T00:00:00Z", until: new Date(Date.parse(T) + 1).toISOString() });
  const { out: rest } = await run(store, out.pending);
  assert.equal(rest.unmapped.count, 5);
});

test("a failed map chunk marks its ids unchecked, not unmapped", async () => {
  const store = await seeded();
  const send = (r) => (r.method === "POST" ? Promise.reject(new Error("Notion API 503")) : impactSend(r));
  const out = await buildChanges({ mapId: CFG.mapId }, store, { since: "2026-12-10T00:00:00Z" }, send, NOW);
  assert.equal(out.unmapped.count, 0);
  assert.equal(out.unchecked.count, 3);
  assert.ok(out.errors.some((e) => /503/.test(e.message)));
});

test("window echoes normalised ISO times", async () => {
  const { out } = await run(await seeded(), { since: "2026-12-10", until: "2026-12-10T11:30:00+00:00" });
  assert.deepEqual(out.window, { since: "2026-12-10T00:00:00.000Z", until: "2026-12-10T11:30:00.000Z" });
});

test("fitChanges with no mapped changes doesn't crash", async () => {
  const big = { errors: [], window: { since: "x" }, counts: {}, changes: [], unmapped: { count: 999, ids: Array.from({ length: 50 }, (_, i) => "x".repeat(200) + i) } };
  const fitted = fitChanges(big, { since: "x" }, 2_000);
  assert.ok(fitted);
});
