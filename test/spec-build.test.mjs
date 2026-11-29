// Run with: npm test
// The spec builder, the drift check and its CLI, against a mini "Notion" and "current" spec.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MAX_DESCRIPTION, MULTIPART_MARK, buildLock, buildSpec, diff, serialize } from "../scripts/spec-build.mjs";
import { run } from "../scripts/spec-refresh.mjs";
import { buildVersionRoutes, notionVersionFor } from "../src/notion.ts";

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const load = (name) => JSON.parse(readFileSync(fixture(name), "utf8"));
const policy = {
  defaultVersion: "2025-09-03",
  importedVersion: "2026-03-11",
  exclude: ["/v1/oauth/"],
  frozen: ["PATCH /v1/pages/{page_id}", "GET /v1/pages/{page_id}/markdown"],
};
const current = load("mini-current.json");
const notion = load("mini-notion.json");
const build = (n = notion, c = current) => buildSpec(structuredClone(n), structuredClone(c), policy);
const built = build();
const importedHeader = { name: "Notion-Version", in: "header", required: true, schema: { type: "string", default: "2026-03-11" } };

test("frozen operations, their path-level keys and their components are byte-identical", () => {
  const same = (a, b) => assert.equal(JSON.stringify(a), JSON.stringify(b));
  same(built.paths["/v1/pages/{page_id}"].patch, current.paths["/v1/pages/{page_id}"].patch);
  same(built.paths["/v1/pages/{page_id}/markdown"].get, current.paths["/v1/pages/{page_id}/markdown"].get);
  same(built.paths["/v1/pages/{page_id}"].description, current.paths["/v1/pages/{page_id}"].description);
  for (const [section, entries] of Object.entries(current.components)) {
    for (const [name, def] of Object.entries(entries)) same(built.components[section][name], def);
  }
});

test("a frozen path also gets Notion's other methods", () => {
  assert.deepEqual(Object.keys(built.paths["/v1/pages/{page_id}"]), ["description", "get", "patch"]);
  assert.equal(built.paths["/v1/pages/{page_id}"].get.operationId, "retrieve-a-page");
});

test("excluded paths and their schemas are left out", () => {
  assert.equal(Object.keys(built.paths).some((p) => p.startsWith("/v1/oauth/")), false);
  assert.equal("oauthRequest" in built.components.schemas, false);
});

test("an imported operation gets the inline Notion-Version header in place of Notion's", () => {
  assert.deepEqual(built.paths["/v1/views"].get.parameters, [importedHeader]);
  assert.deepEqual(built.paths["/v1/pages/{page_id}"].get.parameters[1], importedHeader);
  const patch = built.paths["/v1/views/{view_id}"].patch;
  assert.deepEqual(patch.parameters, [{ $ref: "#/components/parameters/viewId" }, importedHeader]);
  assert.equal("parameters" in built.paths["/v1/views/{view_id}"], false, "path-level parameters are folded in");
});

test("responses and vendor extensions of imported operations are left out", () => {
  const op = built.paths["/v1/views"].get;
  assert.deepEqual(op.responses, { 200: { description: "Successful response" } });
  assert.equal("x-codeSamples" in op, false);
  assert.equal("responseOnly" in built.components.schemas, false);
});

test("an imported operationId that a frozen operation uses gets a prefix", () => {
  assert.equal(built.paths["/v1/views/{view_id}"].patch.operationId, "notion_patch-page");
  assert.equal(built.paths["/v1/pages/{page_id}"].patch.operationId, "patch-page");
});

test("only referenced components are imported, transitively", () => {
  const names = Object.keys(built.components.schemas);
  for (const name of ["viewRequest", "tableLayout", "annotationRequest"]) assert.ok(names.includes(name), name);
  assert.equal(names.includes("unused"), false);
  assert.ok(built.components.parameters.viewId);
});

test("a name collision is imported under a prefix, with refs rewritten in the imported part only", () => {
  const { schemas } = built.components;
  assert.ok(schemas.notion_richTextRequest.properties.annotations);
  // titleRequest reads the same in both files, but its imported form points at the prefixed schema.
  assert.equal(schemas.notion_titleRequest.items.$ref, "#/components/schemas/notion_richTextRequest");
  assert.equal(schemas.viewRequest.properties.name.$ref, "#/components/schemas/notion_titleRequest");
  assert.equal(schemas.titleRequest.items.$ref, "#/components/schemas/richTextRequest");
});

test("an identical definition is shared, whatever its key order", () => {
  assert.equal(built.components.schemas.viewRequest.properties.owner.$ref, "#/components/schemas/idRequest");
  assert.equal("notion_idRequest" in built.components.schemas, false);
});

test("discriminator mappings are followed and rewritten", () => {
  const n = structuredClone(notion);
  n.components.schemas.tableLayout = { type: "object" };
  const c = structuredClone(current);
  c.components.schemas.tableLayout = { type: "string" };
  c.paths["/v1/pages/{page_id}"].patch.requestBody.content["application/json"].schema.properties.t = { $ref: "#/components/schemas/tableLayout" };
  const layout = build(n, c).components.schemas.viewRequest.properties.layout;
  assert.equal(layout.oneOf[0].$ref, "#/components/schemas/notion_tableLayout");
  assert.equal(layout.discriminator.mapping.table, "#/components/schemas/notion_tableLayout");
});

test("an imported operation with only a multipart body is marked as not sendable", () => {
  const n = structuredClone(notion);
  n.paths["/v1/file_uploads/{id}/send"] = {
    post: { operationId: "upload-file", summary: "Upload a file", requestBody: { content: { "multipart/form-data": { schema: { type: "object" } } } }, responses: {} },
  };
  const out = build(n).paths["/v1/file_uploads/{id}/send"].post;
  assert.equal(out.summary, `Upload a file ${MULTIPART_MARK}`);
  for (const op of Object.values(built.paths).flatMap((item) => Object.values(item))) {
    assert.ok(!String(op?.summary ?? "").includes(MULTIPART_MARK));
  }
});

test("long descriptions are trimmed on imported parts only", () => {
  const long = [built.paths["/v1/views"].get.description, built.components.schemas.viewRequest.description];
  for (const d of long) {
    assert.equal(d.length, MAX_DESCRIPTION + 1);
    assert.ok(d.endsWith("…"));
  }
  assert.equal(built.components.schemas.viewRequest.properties.description.description, "short");
  assert.equal(built.paths["/v1/pages/{page_id}"].patch.description, current.paths["/v1/pages/{page_id}"].patch.description);
});

test("output is sorted and building again, also from the built spec, gives identical bytes", () => {
  assert.deepEqual(Object.keys(built.paths), Object.keys(built.paths).sort());
  for (const entries of Object.values(built.components)) assert.deepEqual(Object.keys(entries), Object.keys(entries).sort());
  assert.equal(serialize(build()), serialize(built));
  assert.equal(serialize(build(notion, built)), serialize(built));
  assert.ok(serialize(built).endsWith("}\n"));
});

test("info names the source and keeps the MIT license", () => {
  assert.equal(built.info.title, "Notion API");
  assert.match(built.info.description, /developers\.notion\.com\/openapi\.json/);
  assert.match(built.info.description, /makenotion/);
  assert.equal(built.info.license.name, "MIT");
});

test("a frozen operation missing from the current spec, or a dangling ref, is an error", () => {
  assert.throws(() => buildSpec(notion, current, { ...policy, frozen: ["GET /v1/nope"] }), /GET \/v1\/nope/);
  const n = structuredClone(notion);
  delete n.components.schemas.tableLayout;
  assert.throws(() => build(n), /missing component.*tableLayout/);
});

test("version routing: imported paths get 2026-03-11, frozen keep theirs, unknown get the default", () => {
  const routes = buildVersionRoutes(built);
  assert.equal(notionVersionFor("GET", "/v1/views", routes), "2026-03-11");
  assert.equal(notionVersionFor("PATCH", "/v1/views/abc", routes), "2026-03-11");
  assert.equal(notionVersionFor("GET", "/v1/pages/abc", routes), "2026-03-11");
  assert.equal(notionVersionFor("PATCH", "/v1/pages/abc", routes), "2025-09-03");
  assert.equal(notionVersionFor("GET", "/v1/pages/abc/markdown", routes), "2026-03-11");
  assert.equal(notionVersionFor("GET", "/v1/unknown", routes), "2025-09-03");
});

// --- lock and diff ----------------------------------------------------------------------------

const lockOf = (n, meta) => buildLock(structuredClone(n), policy, meta);
const lock = lockOf(notion, { body: "source body", lastModified: "yesterday", etag: '"e"' });

test("the lock covers every operation that isn't excluded", () => {
  assert.deepEqual(Object.keys(lock.ops), [
    "GET /v1/pages/{page_id}",
    "GET /v1/views",
    "PATCH /v1/pages/{page_id}",
    "PATCH /v1/views/{view_id}",
  ]);
  assert.equal(lock.source, "https://developers.notion.com/openapi.json");
  assert.equal(lock.last_modified, "yesterday");
  assert.equal(lock.etag, '"e"');
  assert.match(lock.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(lock.latest_versions, ["2026-03-11"]);
  assert.equal("etag" in lockOf(notion), false);
});

test("identical locks have no differences", () => {
  assert.deepEqual(diff(lock, lockOf(notion), policy), { added: [], removed: [], changed: [], frozen_changed: [], versions_changed: null });
});

test("diff reports added, removed, changed, frozen_changed and a version bump", () => {
  const n = structuredClone(notion);
  n.paths["/v1/new"] = { get: { operationId: "new", responses: {} } };
  delete n.paths["/v1/views"];
  n.components.schemas.tableLayout.properties.extra = { type: "string" }; // reached only through $refs
  n.paths["/v1/pages/{page_id}"].patch.summary = "Changed";
  n.components.parameters.notionVersion.schema.enum = ["2026-09-01"];
  assert.deepEqual(diff(lock, lockOf(n), policy), {
    added: ["GET /v1/new"],
    removed: ["GET /v1/views"],
    changed: ["PATCH /v1/pages/{page_id}", "PATCH /v1/views/{view_id}"],
    frozen_changed: ["PATCH /v1/pages/{page_id}"],
    versions_changed: { from: ["2026-03-11"], to: ["2026-09-01"] },
  });
});

// --- CLI --------------------------------------------------------------------------------------

async function withRepo(fn) {
  const root = mkdtempSync(join(tmpdir(), "spec-refresh-"));
  try {
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "spec"));
    writeFileSync(join(root, "src/notion-openapi.json"), serialize(current));
    writeFileSync(join(root, "spec/policy.json"), serialize(policy));
    const cli = async (argv, fetchImpl = () => assert.fail("no network in tests")) => {
      const out = [];
      const code = await run(argv, { root, fetchImpl, log: (s) => out.push(s), error: (s) => out.push(s) });
      return { code, out: out.join("\n") };
    };
    await fn(cli, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("CLI: refresh writes the spec and lock, then check finds no drift", () =>
  withRepo(async (cli, root) => {
    assert.equal((await cli(["--from", fixture("mini-notion.json")])).code, 0);
    assert.equal(readFileSync(join(root, "src/notion-openapi.json"), "utf8"), serialize(built));
    assert.ok(JSON.parse(readFileSync(join(root, "spec/spec-lock.json"), "utf8")).ops["GET /v1/views"]);
    const check = await cli(["--check", "--from", fixture("mini-notion.json")]);
    assert.equal(check.code, 0);
    assert.match(check.out, /No drift/);
  }));

test("CLI: check exits 1 on drift, calls out a new version first and marks frozen operations", () =>
  withRepo(async (cli, root) => {
    await cli(["--from", fixture("mini-notion.json")]);
    const before = readFileSync(join(root, "spec/spec-lock.json"), "utf8");
    const n = structuredClone(notion);
    n.paths["/v1/pages/{page_id}"].patch.summary = "Changed";
    n.components.parameters.notionVersion.schema.enum = ["2026-09-01"];
    const fetchImpl = async () => new Response(JSON.stringify(n));
    const md = await cli(["--check"], fetchImpl);
    assert.equal(md.code, 1);
    assert.match(md.out.split("\n")[2], /New latest API version.*2026-09-01/);
    assert.match(md.out, /- changed `PATCH \/v1\/pages\/\{page_id\}` \(frozen: review\)/);
    const json = await cli(["--check", "--json"], fetchImpl);
    assert.equal(json.code, 1);
    assert.deepEqual(JSON.parse(json.out).frozen_changed, ["PATCH /v1/pages/{page_id}"]);
    assert.equal(readFileSync(join(root, "spec/spec-lock.json"), "utf8"), before, "check writes nothing");
  }));

test("CLI: refresh refuses when Notion's latest version isn't the one the policy imports", () =>
  withRepo(async (cli, root) => {
    const before = readFileSync(join(root, "src/notion-openapi.json"), "utf8");
    const n = structuredClone(notion);
    n.components.parameters.notionVersion.schema.enum = ["2026-09-01"];
    const r = await cli([], async () => new Response(JSON.stringify(n)));
    assert.equal(r.code, 2);
    assert.match(r.out, /2026-09-01.*imports at 2026-03-11.*Nothing was written/);
    assert.equal(readFileSync(join(root, "src/notion-openapi.json"), "utf8"), before);
  }));

test("CLI: check exits 2 when the source can't be fetched or parsed", () =>
  withRepo(async (cli) => {
    for (const fetchImpl of [
      async () => new Response("gone", { status: 404 }),
      async () => new Response("<html></html>"),
      async () => new Response("{}"),
      async () => { throw new Error("offline"); },
    ]) {
      const r = await cli(["--check"], fetchImpl);
      assert.equal(r.code, 2);
      assert.match(r.out, /Couldn't fetch or parse.*may have moved/);
    }
    assert.equal((await cli(["--check", "--bogus"])).code, 2);
  }));
