// Run with: npm test
// Matching a concrete path to its operation, and the hints a 400 validation_error carries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { notionRequest } from "../src/notion.ts";
import { findOperation, OPS } from "../src/ops.ts";

const DASHED = "0b1f4c2a-9d3e-4a71-8f25-6c0d1e2f3a4b";
const UNDASHED = DASHED.replaceAll("-", "");

test("a concrete path matches its template, with dashed or undashed ids", () => {
  for (const id of [DASHED, UNDASHED]) {
    assert.equal(findOperation("GET", `/v1/pages/${id}`), "retrieve-a-page");
    assert.equal(findOperation("PATCH", `/v1/pages/${id}`), "patch-page");
    assert.equal(findOperation("PATCH", `/v1/pages/${id}/markdown`), "update-page-markdown");
    assert.equal(findOperation("POST", `/v1/data_sources/${id}/query`), "query-data-source");
    assert.equal(findOperation("GET", `/v1/pages/${id}/properties/title`), "retrieve-a-page-property");
  }
  assert.equal(findOperation("POST", "/v1/pages"), "post-page");
});

test("the query string is ignored", () => {
  assert.equal(findOperation("GET", `/v1/pages/${DASHED}?filter_properties=a&filter_properties=b`), "retrieve-a-page");
  assert.equal(findOperation("GET", "/v1/comments?block_id=a/b"), "retrieve-a-comment");
});

test("an unknown path or the wrong method matches nothing", () => {
  assert.equal(findOperation("GET", "/v1/nothing"), undefined);
  assert.equal(findOperation("GET", `/v1/pages/${DASHED}/nothing`), undefined);
  assert.equal(findOperation("GET", "/v1/pages/"), undefined);
  assert.equal(findOperation("DELETE", `/v1/pages/${DASHED}`), undefined);
  assert.equal(findOperation("GET", "/v1/search"), undefined);
});

test("an exact template beats a {parameter} template that also fits", () => {
  const ids = OPS.filter((o) => o.method === "GET" && (o.path === "/v1/users/me" || o.path === "/v1/users/{user_id}"));
  assert.equal(ids.length, 2);
  assert.equal(findOperation("GET", "/v1/users/me"), "get-self");
  assert.equal(findOperation("GET", "/v1/users/me?x=1"), "get-self");
  assert.equal(findOperation("GET", `/v1/users/${DASHED}`), "get-user");
});

/** The error notionRequest throws when Notion answers `status` with `code`. */
async function errorFor(request, status, code, message = "the request body failed validation") {
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  console.log = () => {};
  globalThis.fetch = async () => new Response(JSON.stringify({ object: "error", code, message }), { status });
  try {
    await notionRequest({ NOTION_TOKEN: "t" }, request);
  } catch (e) {
    return e.message;
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
  assert.fail("expected an error");
}

const HINT = /For this endpoint's parameters and body schema/;

test("a 400 validation_error names the operation_id to look up", async () => {
  const message = await errorFor({ method: "PATCH", path: `/v1/pages/${UNDASHED}`, body: { x: 1 } }, 400, "validation_error", "body.x should be not present");
  assert.match(message, /^Notion API 400 validation_error: body\.x should be not present/);
  assert.match(message, / For this endpoint's parameters and body schema, call notion_find_endpoints with operation_id=patch-page\.$/);
});

test("the hint also covers endpoints without a body, and exact paths", async () => {
  assert.match(await errorFor({ method: "GET", path: "/v1/comments?block_id=b" }, 400, "validation_error"), /operation_id=retrieve-a-comment\.$/);
  assert.match(await errorFor({ method: "GET", path: "/v1/users/me" }, 400, "validation_error"), /operation_id=get-self\.$/);
});

test("no schema hint for another code, another status, or no single matching operation", async () => {
  const patch = { method: "PATCH", path: `/v1/pages/${DASHED}`, body: {} };
  assert.doesNotMatch(await errorFor(patch, 400, "invalid_json"), HINT);
  assert.doesNotMatch(await errorFor(patch, 404, "validation_error"), HINT);
  assert.doesNotMatch(await errorFor({ method: "POST", path: "/v1/nothing", body: {} }, 400, "validation_error"), HINT);
});

const JSON_HINT = /written as a string/;
const pagePatch = (body) => ({ method: "PATCH", path: `/v1/pages/${UNDASHED}`, body });

test("a 400 validation_error points out a nested JSON object sent as a string", async () => {
  const message = await errorFor(pagePatch({ properties: { Status: { select: '{"name":"Done"}' } } }), 400, "validation_error");
  assert.match(message, / body\.properties\.Status\.select is a JSON object written as a string; if Notion expects an object there, pass it as one, not as a string\./);
  // The operation_id text still closes the message, unchanged.
  assert.match(message, / For this endpoint's parameters and body schema, call notion_find_endpoints with operation_id=patch-page\.$/);
});

test("a JSON list sent as a string is named with its [n] path", async () => {
  const message = await errorFor(pagePatch({ properties: { Tags: { multi_select: [{ name: "a" }, ' [{"name":"b"}] '] } } }), 400, "validation_error");
  assert.match(message, / body\.properties\.Tags\.multi_select\[1\] is a JSON list written as a string; if Notion expects a list there, pass it as one, not as a string\./);
});

test("at most three JSON-string hints", async () => {
  const properties = Object.fromEntries(["A", "B", "C", "D", "E"].map((k) => [k, { select: '{"name":"x"}' }]));
  const message = await errorFor(pagePatch({ properties }), 400, "validation_error");
  assert.equal(message.match(/written as a string/g).length, 3);
  assert.doesNotMatch(message, /body\.properties\.D/);
});

test("no JSON-string hint for plain text, metadata, free text, or another status", async () => {
  const plain = pagePatch({ properties: { Note: { select: "{not json" }, Count: "[draft]" } });
  assert.doesNotMatch(await errorFor(plain, 400, "validation_error"), JSON_HINT);
  const meta = pagePatch({ metadata: { extra: '{"a":1}' }, properties: {} });
  assert.doesNotMatch(await errorFor(meta, 400, "validation_error"), JSON_HINT);
  const free = pagePatch({ markdown: "[1,2]", properties: { Name: { title: [{ text: { content: '{"a":1}' } }] } } });
  assert.doesNotMatch(await errorFor(free, 400, "validation_error"), JSON_HINT);
  const nested = pagePatch({ properties: { Status: { select: '{"name":"Done"}' } } });
  assert.doesNotMatch(await errorFor(nested, 404, "object_not_found"), JSON_HINT);
  assert.doesNotMatch(await errorFor(nested, 400, "invalid_json"), JSON_HINT);
});

test("no JSON-string hint for a filter operand, a GET, or a path Notion didn't name", async () => {
  const query = { method: "POST", path: `/v1/data_sources/${UNDASHED}/query`, body: { page_size: "1", filter: { property: "Code", rich_text: { equals: "[1,2]" } } } };
  assert.doesNotMatch(await errorFor(query, 400, "validation_error"), JSON_HINT);
  const get = { method: "GET", path: `/v1/pages/${UNDASHED}`, body: { properties: { S: { select: '{"name":"x"}' } } } };
  assert.doesNotMatch(await errorFor(get, 400, "validation_error"), JSON_HINT);
  const two = pagePatch({ properties: { A: { select: '{"name":"x"}' }, B: { select: '{"name":"y"}' } } });
  const named = await errorFor(two, 400, "validation_error", "body.properties.B.select should be an object, instead was `\"{...}\"`.");
  assert.match(named, /body\.properties\.B\.select is a JSON object/);
  assert.doesNotMatch(named, /body\.properties\.A/);
});

test("a rich-text text object sent as a string is pointed out; plain text in text is not", async () => {
  const block = (text) => ({ method: "PATCH", path: `/v1/blocks/${UNDASHED}`, body: { paragraph: { rich_text: [{ text }] } } });
  assert.match(await errorFor(block('{"content":"hi"}'), 400, "validation_error"), /body\.paragraph\.rich_text\[0\]\.text is a JSON object/);
  assert.doesNotMatch(await errorFor(block('{"note":"hi"}'), 400, "validation_error"), JSON_HINT);
  assert.doesNotMatch(await errorFor(block("[1,2]"), 400, "validation_error"), JSON_HINT);
});

test("the JSON-string hint never re-sends the request", async () => {
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  console.log = () => {};
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ object: "error", code: "validation_error", message: "bad" }), { status: 400 });
  };
  try {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, pagePatch({ properties: { S: { select: '{"name":"x"}' } } })), JSON_HINT);
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
  assert.equal(calls, 1);
});
