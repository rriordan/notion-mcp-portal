// The committed spec. test/fixtures/notion-openapi-2025-legacy.json is the makenotion file as it
// shipped (src/notion-openapi.json at 87ccdc1): the frozen operations must still match it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAX_LOOKUP_CHARS, describeComponent, describeOperation } from "../src/resolve.ts";

const load = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const spec = load("../src/notion-openapi.json");
const legacy = load("./fixtures/notion-openapi-2025-legacy.json");
const policy = load("../spec/policy.json");
const METHODS = ["get", "post", "put", "patch", "delete"];
const operations = (s) =>
  Object.entries(s.paths).flatMap(([path, item]) => METHODS.filter((m) => item[m]).map((m) => ({ method: m.toUpperCase(), path, op: item[m] })));
const same = (a, b, what) => assert.equal(JSON.stringify(a), JSON.stringify(b), what);
const lookupOf = (s, { method, path, op }) => describeOperation(s, { method, path, summary: op.summary }, op);
const keyOf = (o) => `${o.method} ${o.path}`;
// The frozen list drives these checks, so taking an operation out of it (and refreshing) keeps
// them passing for the rest.
const frozenOps = operations(legacy).filter((o) => policy.frozen.includes(keyOf(o)));
/** "section/name" of every component the nodes reference, transitively, in spec `s`. */
function componentsUsed(s, nodes) {
  const seen = new Set();
  const walk = (n) => {
    if (n === null || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (typeof n.$ref === "string" && n.$ref.startsWith("#/components/")) {
      const [section, name] = n.$ref.slice("#/components/".length).split("/");
      const id = `${section}/${name}`;
      if (!seen.has(id)) {
        seen.add(id);
        walk(s.components?.[section]?.[name]);
      }
    }
    Object.values(n).forEach(walk);
  };
  nodes.forEach(walk);
  return seen;
}
/** Every "#/components/..." $ref left in a reply. */
function refsLeft(v, out = new Set()) {
  if (v === null || typeof v !== "object") return out;
  if (Array.isArray(v)) v.forEach((x) => refsLeft(x, out));
  else {
    if (typeof v.$ref === "string" && v.$ref.startsWith("#/components/")) out.add(v.$ref);
    Object.values(v).forEach((x) => refsLeft(x, out));
  }
  return out;
}

test("every frozen operation is one of the legacy file's", () => {
  const legacyKeys = new Set(operations(legacy).map(keyOf));
  assert.ok(policy.frozen.length > 0);
  for (const key of policy.frozen) assert.ok(legacyKeys.has(key), key);
  assert.equal(frozenOps.length, policy.frozen.length);
});

test("frozen operations and the components they use are byte-identical to the legacy file", () => {
  for (const { method, path, op } of frozenOps) {
    same(spec.paths[path]?.[method.toLowerCase()], op, `${method} ${path}`);
  }
  const roots = frozenOps.flatMap((o) => [o.op, legacy.paths[o.path].parameters ?? []]);
  for (const id of componentsUsed(legacy, roots)) {
    const [section, name] = id.split("/");
    same(spec.components[section]?.[name], legacy.components[section][name], id);
  }
});

test("frozen lookups reply as they did before", () => {
  for (const o of frozenOps) {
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

test("every $ref left in a lookup can be looked up, under the cap", () => {
  const refs = new Set();
  for (const o of operations(spec)) refsLeft(lookupOf(spec, o), refs);
  for (const ref of refs) {
    const out = describeComponent(spec, ref);
    assert.ok(out, ref);
    const n = JSON.stringify(out).length;
    assert.ok(n <= MAX_LOOKUP_CHARS, `${ref}: ${n} chars`);
  }
});

test("upload operations say notion_request can't send their multipart body", () => {
  const marked = operations(spec).filter((o) => /multipart body/.test(o.op.summary ?? ""));
  assert.ok(marked.some((o) => o.path === "/v1/file_uploads/{file_upload_id}/send"));
  for (const o of marked) assert.equal("application/json" in (o.op.requestBody?.content ?? {}), false);
});

test("view number grouping takes decimal bucket sizes (Notion spec refresh, 1.16.0)", () => {
  const viewOps = operations(spec).filter((o) => ["POST /v1/views", "PATCH /v1/views/{view_id}"].includes(keyOf(o)));
  assert.equal(viewOps.length, 2);
  const used = componentsUsed(spec, viewOps.map((o) => o.op));
  for (const name of ["numberGroupByConfigRequest", "formulaNumberSubGroupByRequest"]) {
    assert.ok(used.has(`schemas/${name}`), `${name} is reached from the view operations`);
    const reply = JSON.stringify(describeComponent(spec, `#/components/schemas/${name}`));
    assert.match(reply, /"range_size":\{"type":"number","exclusiveMinimum":0/, name);
    assert.match(reply, /"range_start":\{"type":"number"/, name);
    assert.doesNotMatch(reply, /"range_(size|start|end)":\{"type":"integer"/, name);
  }
});
