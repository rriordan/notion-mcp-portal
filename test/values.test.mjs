// Run with: npm test
// format "values" turns rows into { id, url, last_edited_time, props } with computed values.
import assert from "node:assert/strict";
import { test } from "node:test";
import { propertyValue, valuesNotion } from "../src/values.ts";
import { isReplayable, shape } from "../src/shape.ts";

const rt = (s) => [{ type: "text", plain_text: s, href: null, annotations: {} }];

// Shapes taken from a real data source query (API version 2025-09-03).
const page = {
  object: "page",
  id: "p1",
  created_time: "2026-11-02T20:25:00.000Z",
  last_edited_time: "2026-11-02T23:57:00.000Z",
  created_by: { object: "user", id: "u1" },
  parent: { type: "data_source_id", data_source_id: "ds1", database_id: "db1" },
  in_trash: false,
  url: "https://app.notion.com/p/p1",
  properties: {
    Task: { id: "title", type: "title", title: rt("Investigate context window") },
    Attention: { id: "a", type: "select", select: null },
    Effort: { id: "b", type: "number", number: 2 },
    Done: { id: "c", type: "checkbox", checkbox: false },
    Due: { id: "d", type: "date", date: null },
    Notes: { id: "e", type: "rich_text", rich_text: [] },
    Tags: { id: "f", type: "multi_select", multi_select: [{ id: "t", name: "AI", color: "red" }] },
    Project: { id: "g", type: "relation", relation: [{ id: "proj1" }], has_more: false },
    Urgency: { id: "h", type: "formula", formula: { type: "string", string: "No deadline" } },
    Rank: { id: "i", type: "formula", formula: { type: "number", number: 6 } },
    Area: {
      id: "j",
      type: "rollup",
      rollup: { type: "array", function: "show_original", array: [{ type: "relation", relation: [{ id: "area1" }] }] },
    },
    Empty: { id: "k", type: "rollup", rollup: { type: "array", function: "show_original", array: [{ type: "relation", relation: [] }] } },
    Window: { id: "l", type: "date", date: { start: "2026-11-01", end: "2026-11-03" } },
    Source: { id: "m", type: "url", url: "https://example.com" },
  },
};

test("a page keeps only filled values, under their property names", () => {
  assert.deepEqual(valuesNotion(page), {
    id: "p1",
    url: "https://app.notion.com/p/p1",
    last_edited_time: "2026-11-02T23:57:00.000Z",
    props: {
      Task: "Investigate context window",
      Effort: 2,
      Done: false,
      Tags: ["AI"],
      Project: ["proj1"],
      Urgency: "No deadline",
      Rank: 6,
      Area: ["area1"],
      Window: "2026-11-01/2026-11-03",
      Source: "https://example.com",
    },
  });
});

test("a relation with more items is flagged with its property id", () => {
  const big = { ...page, properties: { ...page.properties, Project: { id: "g", type: "relation", relation: [{ id: "proj1" }], has_more: true } } };
  const out = valuesNotion(big);
  assert.deepEqual(out.incomplete, { Project: "g" });
  assert.equal("incomplete" in valuesNotion(page), false);
});

test("a property-item list keeps its rollup result", () => {
  const items = {
    object: "list",
    results: [{ object: "property_item", type: "relation", relation: { id: "x" } }],
    next_cursor: null,
    has_more: false,
    type: "property_item",
    property_item: { id: "r", type: "rollup", rollup: { type: "number", number: 42, function: "sum" } },
  };
  const out = valuesNotion(items);
  assert.equal(out.property_item.rollup.number, 42);
});

test("only reads may be repeated for an offset", () => {
  assert.equal(isReplayable("GET", "/v1/pages/p1/markdown"), true);
  assert.equal(isReplayable("POST", "/v1/data_sources/ds1/query"), true);
  assert.equal(isReplayable("POST", "/v1/search"), true);
  assert.equal(isReplayable("POST", "/v1/pages"), false);
  assert.equal(isReplayable("PATCH", "/v1/blocks/b1/children"), false);
  assert.equal(isReplayable("DELETE", "/v1/blocks/b1"), false);
});

test("a list keeps its cursor and drops the rest of the envelope", () => {
  const list = { object: "list", results: [page], next_cursor: "s:1", has_more: true, type: "page_or_data_source", page_or_data_source: {} };
  const out = valuesNotion(list);
  assert.deepEqual(Object.keys(out), ["results", "has_more", "next_cursor"]);
  assert.equal(out.results[0].props.Rank, 6);
});

test("a capped query keeps Notion's request_status", () => {
  const request_status = { type: "incomplete", incomplete_reason: "query_result_limit_reached" };
  const capped = { object: "list", results: [page], next_cursor: null, has_more: false, type: "page_or_data_source", request_status };
  assert.deepEqual(valuesNotion(capped).request_status, request_status);
  const plain = { object: "list", results: [page], next_cursor: null, has_more: false };
  assert.equal("request_status" in valuesNotion(plain), false);
});

test("a column named __proto__ is kept", () => {
  // JSON.parse makes "__proto__" an own key, as a real Notion reply would.
  const properties = JSON.parse(
    '{"__proto__":{"id":"z","type":"relation","relation":[{"id":"r1"}],"has_more":true},"Task":{"id":"title","type":"title","title":[{"type":"text","plain_text":"T"}]}}',
  );
  const out = valuesNotion({ ...page, properties });
  assert.equal(Object.hasOwn(out.props, "__proto__"), true);
  assert.deepEqual(out.props.__proto__, ["r1"]);
  assert.equal(Object.hasOwn(out.incomplete, "__proto__"), true);
  const json = JSON.parse(JSON.stringify(out));
  assert.deepEqual(Object.keys(json.props), ["__proto__", "Task"]);
  assert.equal(json.incomplete.__proto__, "z");
});

test("values is much smaller than compact for the same rows", async () => {
  const { compactNotion } = await import("../src/compact.ts");
  const list = { object: "list", results: Array(20).fill(page), has_more: false };
  const v = JSON.stringify(valuesNotion(list)).length;
  const c = JSON.stringify(compactNotion(list)).length;
  assert.ok(v < c * 0.6, `values ${v} vs compact ${c}`);
});

test("non-page responses fall back to compact", () => {
  assert.deepEqual(valuesNotion({ object: "user", id: "u1", name: "Bot", avatar_url: null }), {
    object: "user",
    id: "u1",
    name: "Bot",
  });
});

const span = (s, code = false, href = null) => ({ type: "text", plain_text: s, href, annotations: { code, italic: true } });

test("a title with a code span keeps it as backticks in values format", () => {
  const page = {
    object: "page",
    id: "p1",
    url: "u",
    last_edited_time: "t",
    properties: { Task: { id: "title", type: "title", title: [span("Fix "), span("compact.ts", true), span(" bug")] } },
  };
  assert.equal(valuesNotion(page).props.Task, "Fix `compact.ts` bug");
});

test("values rich text: code, code with a backtick, plain text, and a linked code span", () => {
  assert.equal(propertyValue({ type: "rich_text", rich_text: [span("npm test", true)] }), "`npm test`");
  assert.equal(propertyValue({ type: "rich_text", rich_text: [span("a`b", true)] }), "`` a`b ``");
  assert.equal(propertyValue({ type: "rich_text", rich_text: [span("plain"), span("x", true), span("y", true)] }), "plain`x``y`");
  // values leaves links out, as before; only the code span survives.
  assert.equal(propertyValue({ type: "rich_text", rich_text: [span("x.ts", true, "https://x.y")] }), "`x.ts`");
});

test("unknown property types pass through their value", () => {
  assert.equal(propertyValue({ type: "email", email: "a@b.c" }), "a@b.c");
  assert.equal(propertyValue({ type: "unique_id", unique_id: { prefix: "T", number: 4 } }), "T-4");
});

test("page markdown comes back as plain Markdown, with Notion's flags kept", () => {
  assert.equal(shape("GET", "/v1/pages/p1/markdown", { object: "page_markdown", id: "p1", markdown: "# Hi\nthere" }), "# Hi\nthere");
  const flagged = shape("GET", "/v1/pages/p1/markdown", {
    object: "page_markdown",
    markdown: "# Hi",
    truncated: true,
    unknown_block_ids: ["b1"],
  });
  assert.match(flagged, /^# Hi\n\n…\[Notion marked this page truncated\. Blocks not rendered: b1/);
  assert.equal(shape("GET", "/v1/pages/p1/markdown", { object: "page_markdown", markdown: "x" }, "raw").markdown, "x");
});
