// Run with: npm test
// Matching a concrete path to its operation, and the schema hint a 400 validation_error carries.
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
async function errorFor(request, status, code) {
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  console.log = () => {};
  globalThis.fetch = async () => new Response(JSON.stringify({ object: "error", code, message: "body.x should be not present" }), { status });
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
  const message = await errorFor({ method: "PATCH", path: `/v1/pages/${UNDASHED}`, body: { x: 1 } }, 400, "validation_error");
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
