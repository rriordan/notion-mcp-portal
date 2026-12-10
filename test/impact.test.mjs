// workspace_impact pieces: target parsing, filters, risk, flags, fitting, and the build against a stub Notion.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildImpact, fitImpact, mapLookupFilter, parseTarget } from "../src/impact.ts";
import { CFG, MAP_DS, NOW, RESP_DS, impactSend } from "./fixtures/impact.ts";

const DASHED = "11111111-2222-4333-8444-555555555555";
const BARE = "11111111222243338444555555555555";

test("parseTarget: bare, dashed, URL, view link, view://, collection://, MAP-n", () => {
  assert.deepEqual(parseTarget(BARE), { kind: "id", id: DASHED });
  assert.deepEqual(parseTarget(DASHED.toUpperCase()), { kind: "id", id: DASHED });
  assert.deepEqual(parseTarget(`https://app.notion.com/p/Some-Page-${BARE}`), { kind: "id", id: DASHED });
  assert.deepEqual(parseTarget(`https://www.notion.so/${BARE}?v=99999999999949998999999999999999`), { kind: "id", id: DASHED });
  assert.deepEqual(parseTarget(`view://${DASHED}`), { kind: "id", id: DASHED, via: "view" });
  assert.deepEqual(parseTarget(`collection://${DASHED}`), { kind: "id", id: DASHED, via: "collection" });
  assert.deepEqual(parseTarget(" map-12 "), { kind: "map", n: 12 });
});

test("parseTarget refuses junk", () => {
  for (const junk of ["", "hello", "MAP-", "MAP-x", "1234", "https://example.com/" + BARE, "view://nope"]) {
    assert.throws(() => parseTarget(junk), /target/, junk);
  }
});

test("mapLookupFilter matches Notion ID and Link on both id forms", () => {
  assert.deepEqual(mapLookupFilter([DASHED]), {
    or: [
      { property: "Notion ID", rich_text: { contains: BARE } },
      { property: "Notion ID", rich_text: { contains: DASHED } },
      { property: "Link", url: { contains: BARE } },
      { property: "Link", url: { contains: DASHED } },
    ],
  });
});

const run = (input, opts = {}) => {
  const calls = [];
  const send = async (r) => {
    calls.push(`${r.method} ${r.path}`);
    return impactSend(r);
  };
  return buildImpact(opts.cfg ?? CFG, input, send, NOW).then((impact) => ({ impact, calls }));
};

test("high-risk database: map row, neighbours, grouped duties, owners", async () => {
  const { impact, calls } = await run({ target: "MAP-1" });
  assert.deepEqual(Object.keys(impact)[0], "errors");
  assert.deepEqual(impact.errors, []);
  assert.deepEqual(impact.target, { input: "MAP-1", matched_by: "MAP-n", id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
  assert.equal(impact.map_rows.length, 1);
  assert.equal(impact.map_rows[0].ID, "MAP-1");
  assert.equal(impact.risk, "high");
  assert.deepEqual(impact.connects_to.map((r) => r.ID), ["MAP-2"]);
  assert.deepEqual(impact.connected_from.map((r) => r.ID), ["MAP-3"]);
  assert.deepEqual(impact.duties.writes.map((d) => d.ID), ["R-1"]);
  assert.deepEqual(impact.duties.reads.map((d) => d.ID), ["R-2"]);
  assert.deepEqual(impact.duties.writes[0]["Owner job"], ["JOB-1"]);
  assert.deepEqual(impact.owners.jobs.map((j) => j.ID), ["JOB-1"]);
  assert.deepEqual(impact.owners.guides.map((g) => g.ID), ["MAP-4"]);
  assert.ok(calls.length <= 9, calls.join("\n"));
  // Retired duty R-9 is left out by default.
  assert.ok(!JSON.stringify(impact.duties).includes("R-9"));
});

test("a guide: duties it defines, high risk", async () => {
  const { impact } = await run({ target: "MAP-4" });
  assert.deepEqual(impact.duties.defines.map((d) => d.ID), ["R-1"]);
  assert.equal(impact.risk, "high");
});

test("include_retired returns Retired duties", async () => {
  const { impact } = await run({ target: "MAP-1", include_retired: true });
  assert.ok(JSON.stringify(impact.duties).includes("R-9"));
});

test("unmapped page: risk unmapped, no guess", async () => {
  const { impact } = await run({ target: "https://app.notion.com/p/eeeeeeeeeeee4eee8eeeeeeeeeeeeeee" });
  assert.equal(impact.risk, "unmapped");
  assert.equal(impact.target.matched_by, null);
  assert.deepEqual(impact.map_rows, []);
});

test("a target that isn't a page (GET fails) is unmapped, not an error", async () => {
  const { impact } = await run({ target: "ffffffffffff4fff8fffffffffffffff" });
  assert.equal(impact.risk, "unmapped");
  assert.deepEqual(impact.errors, []);
});

test("a row page matches through its parent data source", async () => {
  const { impact } = await run({ target: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" });
  assert.equal(impact.target.matched_by, "parent");
  assert.equal(impact.target.parent, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  assert.equal(impact.map_rows[0].ID, "MAP-1");
});

test("several matched rows: duties and neighbours cover all; risk is the max", async () => {
  // MAP-5 (a view of the same database) links the same id in its Link.
  const { impact } = await run({ target: "aaaaaaaaaaaa4aaa8aaaaaaaaaaaaaaa" });
  assert.deepEqual(impact.map_rows.map((r) => r.ID).sort(), ["MAP-1", "MAP-5"]);
  assert.equal(impact.risk, "high");
  assert.ok(impact.duties.reads.some((d) => d.ID === "R-5"));
});

test("paged duties are all read; past the 5-page cap errors says so", async () => {
  const { impact } = await run({ target: "MAP-6" });
  assert.equal(impact.duties.reads.length, 250);
  const { impact: capped } = await run({ target: "MAP-7" });
  assert.equal(capped.duties.reads.length, 500);
  assert.ok(capped.errors.some((e) => /5-page cap/.test(e.message)), JSON.stringify(capped.errors));
});

test("medium when only reads; low when nothing", async () => {
  assert.equal((await run({ target: "MAP-6" })).impact.risk, "medium");
  assert.equal((await run({ target: "MAP-8" })).impact.risk, "low");
});

test("flags: blank Check, stale Last verified, Retired row used, paused owner job, trash", async () => {
  const { impact } = await run({ target: "MAP-9" });
  const codes = impact.flags.map((f) => f.flag).sort();
  assert.deepEqual(codes, ["check_blank", "in_trash", "not_verified_30d", "owner_job_paused_or_retired"].sort());
  const { impact: retired } = await run({ target: "MAP-10" });
  assert.ok(retired.flags.some((f) => f.flag === "retired_row_in_use"), JSON.stringify(retired.flags));
  assert.equal(retired.map_rows[0].Status, "Retired");
  // Agent and External rows are exempt from the blank-Check flag.
  const { impact: agent } = await run({ target: "MAP-11" });
  assert.ok(!agent.flags.some((f) => f.flag === "check_blank"));
});

test("without a jobs data source, owner job status comes from the Job status rollup", async () => {
  const { impact } = await run({ target: "MAP-9" }, { cfg: { mapId: MAP_DS, dutiesId: RESP_DS } });
  assert.ok(impact.flags.some((f) => f.flag === "owner_job_paused_or_retired"), JSON.stringify(impact.flags));
  assert.deepEqual(impact.owners.jobs, []);
});

test("fitImpact: unchanged when it fits", async () => {
  const { impact } = await run({ target: "MAP-1" });
  assert.deepEqual(fitImpact(impact, { target: "MAP-1" }), impact);
});

test("fitImpact: neighbours dropped first into pending", async () => {
  const { impact } = await run({ target: "MAP-12" });
  const fitted = fitImpact(impact, { target: "MAP-12" });
  assert.ok(JSON.stringify(fitted).length <= 24_000);
  assert.equal(fitted.connects_to, undefined);
  assert.deepEqual(fitted.pending, { target: "MAP-12", sections: ["neighbours"] });
  assert.ok(fitted.duties);
  // The follow-up returns the neighbours (trimmed to fit, with a count in errors).
  const { impact: again } = await run({ target: "MAP-12", sections: ["neighbours"] });
  const next = fitImpact(again, { target: "MAP-12", sections: ["neighbours"] });
  assert.ok(JSON.stringify(next).length <= 24_000);
  assert.equal(next.duties, undefined);
  assert.ok(next.connected_from.length > 0);
  assert.equal(next.pending, undefined);
  assert.ok(next.errors.some((e) => /of 400 connected_from/.test(e.message)), JSON.stringify(next.errors));
});

test("usage log: risk, match, counts, requests and truncated — no ids, titles or text", async () => {
  const { impactUsage } = await import("../src/impact.ts");
  const { impact, calls } = await run({ target: "MAP-12" });
  const fitted = fitImpact(impact, { target: "MAP-12" });
  const u = impactUsage(impact, fitted, calls.length);
  assert.deepEqual(Object.keys(u).sort(), ["duties", "map_rows", "match", "neighbours", "notion_requests", "risk", "truncated"]);
  assert.deepEqual(u, { risk: "medium", match: "MAP-n", map_rows: 1, neighbours: 400, duties: 1, notion_requests: calls.length, truncated: true });
  const line = JSON.stringify(u);
  assert.ok(!/MAP-\d|R-\d|Busy|[0-9a-f]{8}-/.test(line), line);
  const { impact: none } = await run({ target: "https://app.notion.com/p/eeeeeeeeeeee4eee8eeeeeeeeeeeeeee" });
  assert.deepEqual(impactUsage(none, none, 2), { risk: "unmapped", match: "none", map_rows: 0, neighbours: 0, duties: 0, notion_requests: 2, truncated: false });
});

test("a duty naming more than 25 rows (Notion cuts the list) is still found and grouped", async () => {
  const { impact } = await run({ target: "MAP-13" });
  assert.deepEqual(impact.duties.writes.map((d) => d.ID), ["R-130"]);
  assert.equal(impact.risk, "high");
});

test("a neighbour whose relation list was cut is still placed by direction", async () => {
  const { impact } = await run({ target: "MAP-20" });
  assert.deepEqual(impact.connected_from.map((r) => r.ID), ["MAP-21"]);
  assert.deepEqual(impact.connects_to, []);
  assert.equal(impact.risk, "medium");
});

test("retired_row_in_use is per row: an old Retired row beside a used Active row isn't flagged", async () => {
  const { impact } = await run({ target: "14141414141444148414141414141414" });
  assert.deepEqual(impact.map_rows.map((r) => r.ID).sort(), ["MAP-14", "MAP-15"]);
  assert.ok(!impact.flags.some((f) => f.flag === "retired_row_in_use"), JSON.stringify(impact.flags));
});

test("a data source or database is matched through its other id (alias), never guessed", async () => {
  const { impact: ds } = await run({ target: "collection://16161616-1616-4616-8616-dddddddddd16" });
  assert.equal(ds.target.matched_by, "alias");
  assert.deepEqual(ds.map_rows.map((r) => r.ID), ["MAP-16"]);
  const { impact: db, calls } = await run({ target: "17171717171747178717171717171717" });
  assert.equal(db.target.matched_by, "alias");
  assert.deepEqual(db.map_rows.map((r) => r.ID), ["MAP-17"]);
  assert.ok(db.flags.some((f) => f.flag === "in_trash"), JSON.stringify(db.flags));
  assert.ok(calls.length <= 9, calls.join("\n"));
});

test("MAP-n with no row is unmapped", async () => {
  const { impact } = await run({ target: "MAP-999" });
  assert.equal(impact.risk, "unmapped");
  assert.equal(impact.target.matched_by, null);
});

test("a mapped target stays near the 8-request budget", async () => {
  const { calls } = await run({ target: "MAP-1" });
  assert.ok(calls.length <= 7, calls.join("\n"));
});

test("flags are capped at 50 with a count in errors", async () => {
  const { impact } = await run({ target: "MAP-18" });
  assert.equal(impact.flags.length, 50);
  assert.ok(impact.errors.some((e) => /^60 flags/.test(e.message)), JSON.stringify(impact.errors));
});

test("medium when a non-Active duty writes it", async () => {
  assert.equal((await run({ target: "MAP-19" })).impact.risk, "medium");
});

test("fitImpact trims a nested section (duties) when it can't fit alone", async () => {
  const { impact } = await run({ target: "MAP-7" });
  const first = fitImpact(impact, { target: "MAP-7" });
  assert.deepEqual(first.pending, { target: "MAP-7", sections: ["duties", "owners", "neighbours"] });
  const { impact: again } = await run(first.pending);
  const next = fitImpact(again, first.pending);
  assert.ok(JSON.stringify(next).length <= 24_000);
  assert.ok(next.duties.reads.length > 0 && next.duties.reads.length < 500);
  assert.ok(next.errors.some((e) => /of 500 duties.reads/.test(e.message)), JSON.stringify(next.errors));
  assert.deepEqual(next.pending, { target: "MAP-7", sections: ["owners", "neighbours"] });
});
