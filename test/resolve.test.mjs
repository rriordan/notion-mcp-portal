// Run with: npm test
// notion_find_endpoints operation_id replies: refs resolved, and held under the size cap.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_LOOKUP_CHARS, describeComponent, describeOperation } from "../src/resolve.ts";

const head = { method: "POST", path: "/v1/things", summary: "Create a thing" };
const body = (schema) => ({ content: { "application/json": { schema } } });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const props = (n, make) => ({ type: "object", properties: Object.fromEntries(Array.from({ length: n }, (_, i) => [`field_${i}`, make(i)])) });
const size = (v) => JSON.stringify(v).length;

test("a small result is fully resolved and carries no trim marks", () => {
  const spec = { components: { schemas: { name: { type: "string" } } } };
  const out = describeOperation(spec, head, { parameters: [], requestBody: body(ref("name")) });
  assert.equal(JSON.stringify(out), JSON.stringify({ ...head, parameters: [], requestBody: body({ type: "string" }) }));
});

test("a large nested schema is resolved less deeply until it fits, leaving $ref names", () => {
  const spec = { components: { schemas: { outer: props(5, () => ref("inner")), inner: props(60, () => ({ type: "string" })) } } };
  const out = describeOperation(spec, head, { requestBody: body(ref("outer")) });
  assert.equal(MAX_LOOKUP_CHARS, 6_000);
  assert.ok(size(out) <= MAX_LOOKUP_CHARS, `${size(out)}`);
  assert.equal(out.trimmed, true);
  assert.match(out.note, /\$ref/);
  assert.ok(!out.note.includes("\n"));
  const schema = out.requestBody.content["application/json"].schema;
  assert.deepEqual(schema.properties.field_0, ref("inner"));
});

test("a recursive schema fits too", () => {
  const spec = { components: { schemas: { node: props(20, () => ref("node")) } } };
  const out = describeOperation(spec, head, { requestBody: body(ref("node")) });
  assert.ok(size(out) <= MAX_LOOKUP_CHARS);
  assert.equal(out.trimmed, true);
});

test("a large inline schema is pruned, keeping parameter and property names", () => {
  const deep = props(30, () => ({ type: "object", description: "d".repeat(300), properties: { a: props(5, () => ({ type: "string" })) } }));
  const parameters = [{ name: "thing_id", in: "path", schema: { type: "string" } }];
  const out = describeOperation({}, head, { parameters, requestBody: body(deep) });
  assert.ok(size(out) <= MAX_LOOKUP_CHARS, `${size(out)}`);
  assert.equal(out.trimmed, true);
  assert.equal(out.parameters[0].name, "thing_id");
  assert.equal(Object.keys(out.requestBody.content["application/json"].schema.properties).length, 30);
});

test("even a very wide schema ends under the cap", () => {
  const out = describeOperation({}, head, { requestBody: body(props(2_000, () => ({ type: "string" }))) });
  assert.ok(size(out) <= MAX_LOOKUP_CHARS);
  assert.equal(out.trimmed, true);
});

test("a result that fits but still holds a $ref says how to look it up", () => {
  // Nine levels of nesting: one more than a full lookup resolves.
  const schemas = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`s${i}`, { type: "object", properties: { next: ref(`s${i + 1}`) } }]));
  schemas.s10 = { type: "string" };
  const out = describeOperation({ components: { schemas } }, head, { requestBody: body(ref("s0")) });
  assert.equal("trimmed" in out, false);
  assert.match(out.note, /operation_id/);
});

test("a component $ref can be looked up, resolved and capped", () => {
  const spec = { components: { schemas: { outer: props(5, () => ref("inner")), inner: props(60, () => ({ type: "string" })), name: { type: "string" } } } };
  assert.deepEqual(describeComponent(spec, "#/components/schemas/name"), { $ref: "#/components/schemas/name", schema: { type: "string" } });
  const big = describeComponent(spec, "#/components/schemas/outer");
  assert.ok(size(big) <= MAX_LOOKUP_CHARS);
  assert.equal(big.trimmed, true);
  assert.equal(describeComponent(spec, "#/components/schemas/missing"), undefined);
  assert.equal(describeComponent(spec, "#/paths/x"), undefined);
});
