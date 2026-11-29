// Run with: npm test
// Regression test: claude.ai sent notion_request's body as a JSON string, the server
// encoded it again, and Notion answered "400 invalid_json: Error parsing JSON body".
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBody } from "../src/body.ts";

test("a JSON string body becomes the object Notion expects", () => {
  assert.deepEqual(parseBody('{"page_size":50}'), { page_size: 50 });
});

test("a body encoded as JSON twice is unwrapped to the object", () => {
  assert.deepEqual(parseBody(JSON.stringify('{"page_size":50}')), { page_size: 50 });
});

test("an object body is passed through unchanged", () => {
  const body = { filter: { property: "Status", select: { equals: "To Process" } } };
  assert.equal(parseBody(body), body);
});

test("no body stays undefined", () => {
  assert.equal(parseBody(undefined), undefined);
});

test("a string that isn't JSON is rejected with a clear message", () => {
  assert.throws(() => parseBody("not json"), /body must be a JSON object/);
});

// Some clients stringify nested parts of the body ({ "filter": "{\"property\":...}" }) and
// Notion answers 400 validation_error. Strings at keys where Notion never takes a string are
// parsed; every other string is left alone.
test("a string filter and string sorts on a query body become an object and an array", () => {
  const body = { filter: JSON.stringify({ property: "Status", select: { equals: "Done" } }), sorts: '[{"property":"Date","direction":"descending"}]', page_size: 5 };
  assert.deepEqual(parseBody(body), {
    filter: { property: "Status", select: { equals: "Done" } },
    sorts: [{ property: "Date", direction: "descending" }],
    page_size: 5,
  });
  assert.equal(typeof body.filter, "string", "the caller's object is not mutated");
});

test("a string children on a block append becomes an array", () => {
  const children = [{ type: "paragraph", paragraph: { rich_text: [{ text: { content: "hi" } }] } }];
  assert.deepEqual(parseBody({ children: JSON.stringify(children) }), { children });
});

test("a string and inside an object filter becomes an array", () => {
  const and = [{ property: "A", checkbox: { equals: true } }];
  assert.deepEqual(parseBody({ filter: { and: JSON.stringify(and) } }), { filter: { and } });
});

test("a string properties on a page create becomes an object", () => {
  const properties = { Name: { title: [{ text: { content: "x" } }] } };
  assert.deepEqual(parseBody({ parent: { data_source_id: "d" }, properties: JSON.stringify(properties) }), { parent: { data_source_id: "d" }, properties });
});

test("rich_text text.content that looks like JSON stays a string", () => {
  const body = { children: [{ type: "paragraph", paragraph: { rich_text: [{ text: { content: '{"a":1}' } }] } }] };
  assert.deepEqual(parseBody(body), body);
  assert.equal(parseBody(body), body);
});

test("a filter equals value that looks like JSON stays a string", () => {
  const body = { filter: { property: "Code", rich_text: { equals: "[1,2]" } } };
  assert.equal(parseBody(body), body);
});

test("invalid JSON at an allowlisted key stays a string, no throw", () => {
  const body = { filter: "{not json", sorts: "[oops" };
  assert.deepEqual(parseBody(body), { filter: "{not json", sorts: "[oops" });
});

test("a nested filter encoded twice is unwrapped; a quoted plain title string is not", () => {
  const filter = { property: "Status", select: { equals: "Done" } };
  assert.deepEqual(parseBody({ filter: JSON.stringify(JSON.stringify(filter)) }), { filter });
  const body = { title: '"Quoted"' };
  assert.equal(parseBody(body), body);
});

// Notion takes description as plain text on a data source property (PATCH /v1/data_sources/{id})
// and on select, multi-select and status options, so a description that looks like JSON is text.
test("a data source property description that looks like JSON stays a string", () => {
  const body = { properties: { Entry: { description: '{"label":"Summary"}' } } };
  assert.equal(parseBody(body), body);
});

test("a select option description that looks like JSON stays a string", () => {
  const body = { properties: { Type: { select: { options: [{ name: "A", color: "red", description: '["x","y"]' }] } } } };
  assert.equal(parseBody(body), body);
});

// Matching key names at every depth kept hitting plain-string fields (description, then a
// views API chart caption), so only top-level keys and and/or/filter inside filter unwrap.
test("a chart view configuration.caption that looks like JSON stays a string", () => {
  const body = { data_source_id: "d", type: "chart", configuration: { type: "chart", caption: "[2025, 2026]" } };
  assert.equal(parseBody(body), body);
});

test("a string children nested inside a block stays a string", () => {
  const body = { children: [{ type: "toggle", toggle: { rich_text: [], children: '[{"type":"paragraph"}]' } }] };
  assert.equal(parseBody(body), body);
});

test("a string title inside a property value stays a string", () => {
  const body = { properties: { Name: { title: '[{"text":{"content":"x"}}]' } } };
  assert.equal(parseBody(body), body);
});

test("a string or inside a filter and a string filter inside and/or still unwrap", () => {
  const or = [{ property: "A", checkbox: { equals: true } }];
  const inner = { property: "B", checkbox: { equals: false } };
  assert.deepEqual(
    parseBody({ filter: { and: [{ or: JSON.stringify(or) }, { filter: JSON.stringify(inner) }] } }),
    { filter: { and: [{ or }, { filter: inner }] } },
  );
  assert.deepEqual(parseBody({ filter: JSON.stringify({ or: JSON.stringify(or) }) }), { filter: { or } });
});

test("and/or strings outside the filter subtree stay strings", () => {
  const body = { properties: { Flags: { rich_text: [{ text: { content: "x" } }] } }, and: '["a"]', or: '{"b":1}' };
  assert.equal(parseBody(body), body);
});

test("a top-level string body with a nested string filter has both layers unwrapped", () => {
  const filter = { property: "Status", select: { equals: "Done" } };
  assert.deepEqual(parseBody(JSON.stringify({ filter: JSON.stringify(filter) })), { filter });
});

// Regression test: an agent sent filter_properties in a data source query's body and Notion
// answered "400 validation_error: body.filter_properties should be not present". Notion only
// takes it in the query string, so the server moves it there.
import { hoistFilterProperties } from "../src/body.ts";

test("body.filter_properties is moved to the query string", () => {
  const req = { method: "POST", path: "/v1/data_sources/x/query", body: { page_size: 5, filter_properties: ["Entry", "Agent"] } };
  assert.deepEqual(hoistFilterProperties(req), {
    method: "POST",
    path: "/v1/data_sources/x/query",
    query: { filter_properties: ["Entry", "Agent"] },
    body: { page_size: 5 },
  });
});

test("moved filter_properties join ones already in the query, without duplicates", () => {
  const req = { method: "POST", path: "/v1/data_sources/x/query", query: { filter_properties: ["Entry"] }, body: { filter_properties: ["Entry", "Type"] } };
  assert.deepEqual(hoistFilterProperties(req).query, { filter_properties: ["Entry", "Type"] });
});

test("a single filter_properties string is moved too", () => {
  const req = { method: "POST", path: "/v1/data_sources/x/query", body: { filter_properties: "Entry" } };
  assert.deepEqual(hoistFilterProperties(req).query, { filter_properties: ["Entry"] });
});

test("a request without body.filter_properties is returned as is", () => {
  const req = { method: "POST", path: "/v1/data_sources/x/query", body: { page_size: 5 } };
  assert.equal(hoistFilterProperties(req), req);
  const noBody = { method: "GET", path: "/v1/pages/x" };
  assert.equal(hoistFilterProperties(noBody), noBody);
});

test("a plain-text title or a list that only looks like JSON stays a string", () => {
  // POST /v1/meeting_notes takes title as a plain string.
  assert.deepEqual(parseBody({ title: "[2025, 2026]" }), { title: "[2025, 2026]" });
  assert.deepEqual(parseBody({ title: '{"plan":"q1"}' }), { title: '{"plan":"q1"}' });
  assert.deepEqual(parseBody({ title: "[]" }), { title: "[]" });
  assert.deepEqual(parseBody({ sorts: "[]" }), { sorts: [] });
  assert.deepEqual(parseBody({ sorts: '["Name"]' }), { sorts: '["Name"]' });
  const rich = [{ type: "text", text: { content: "Q1" } }];
  assert.deepEqual(parseBody({ title: JSON.stringify(rich) }), { title: rich });
});
