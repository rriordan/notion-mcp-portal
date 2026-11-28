// The committed spec. test/fixtures/notion-openapi-2025-legacy.json is the makenotion file as it
// shipped (src/notion-openapi.json at 87ccdc1): the frozen operations must still match it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAX_LOOKUP_CHARS, describeOperation } from "../src/resolve.ts";

const load = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const spec = load("../src/notion-openapi.json");
const legacy = load("./fixtures/notion-openapi-2025-legacy.json");
const policy = load("../spec/policy.json");
const METHODS = ["get", "post", "put", "patch", "delete"];
const operations = (s) =>
  Object.entries(s.paths).flatMap(([path, item]) => METHODS.filter((m) => item[m]).map((m) => ({ method: m.toUpperCase(), path, op: item[m] })));
const same = (a, b, what) => assert.equal(JSON.stringify(a), JSON.stringify(b), what);
const lookupOf = (s, { method, path, op }) => describeOperation(s, { method, path, summary: op.summary }, op);

test("the frozen list is the 24 operations of the legacy file", () => {
  assert.equal(policy.frozen.length, 24);
  assert.deepEqual([...policy.frozen].sort(), operations(legacy).map((o) => `${o.method} ${o.path}`).sort());
});

test("all 24 frozen operations and their components are byte-identical to the legacy file", () => {
  for (const { method, path, op } of operations(legacy)) {
    same(spec.paths[path]?.[method.toLowerCase()], op, `${method} ${path}`);
  }
  for (const [section, entries] of Object.entries(legacy.components)) {
    for (const [name, def] of Object.entries(entries)) same(spec.components[section]?.[name], def, `${section}/${name}`);
  }
});

test("frozen lookups reply as they did before", () => {
  for (const o of operations(legacy)) {
    const now = { ...o, op: spec.paths[o.path][o.method.toLowerCase()] };
    same(lookupOf(spec, now), lookupOf(legacy, o), `${o.method} ${o.path}`);
    assert.equal("trimmed" in lookupOf(spec, now), false);
  }
});

test("imported endpoints are present and OAuth is not", () => {
  assert.ok(spec.paths["/v1/databases"]?.post);
  assert.ok(spec.paths["/v1/views"]?.get);
  assert.deepEqual(Object.keys(spec.paths).filter((p) => p.startsWith("/v1/oauth/")), []);
});

test("operationIds are present and unique", () => {
  const ids = operations(spec).map((o) => o.op.operationId);
  assert.ok(ids.every(Boolean));
  assert.equal(new Set(ids).size, ids.length);
});

test("every operation_id lookup is under the cap", () => {
  for (const o of operations(spec)) {
    const n = JSON.stringify(lookupOf(spec, o)).length;
    assert.ok(n <= MAX_LOOKUP_CHARS, `${o.method} ${o.path}: ${n} chars`);
  }
});
