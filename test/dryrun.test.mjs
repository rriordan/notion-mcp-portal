// Run with: npm test
// notion_request dry_run (src/dryrun.ts), against a fake Notion that records every call.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { dryRun, prepareRequest } from "../src/dryrun.ts";
import { notionRequest, resetSchemaStateForTests, schemaCache } from "../src/notion.ts";
import { requestWithRecovery } from "../src/recover.ts";
import { MAX_TEXT } from "../src/text.ts";
import { timed } from "../src/timing.ts";

const env = { NOTION_TOKEN: "t", NOTION_TIMEOUT_MS: "50" };
const PAGE = "0b1f4c2a-9d3e-4a71-8f25-6c0d1e2f3a4b";
const PAGE_LINK = `https://www.notion.so/Roadmap-${PAGE.replaceAll("-", "")}`;
const DS = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const BLOCK = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a";
const EDITED = "2026-11-28T12:00:00.000Z";
const DB = "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6a7b";
const ROW = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";

beforeEach(() => resetSchemaStateForTests());

const title = (s) => [{ type: "text", text: { content: s }, plain_text: s }];
const objects = {
  [`/v1/pages/${PAGE}`]: { object: "page", id: PAGE, in_trash: false, last_edited_time: EDITED, properties: { Name: { type: "title", title: title("Roadmap") } } },
  [`/v1/pages/${ROW}`]: { object: "page", id: ROW, in_trash: false, last_edited_time: EDITED, parent: { type: "data_source_id", data_source_id: DS, database_id: DB }, properties: { Name: { type: "title", title: title("Row") } } },
  [`/v1/blocks/${BLOCK}`]: { object: "block", id: BLOCK, type: "paragraph", paragraph: { rich_text: [] }, in_trash: false, last_edited_time: EDITED },
  [`/v1/databases/${DB}`]: { object: "database", id: DB, data_sources: [{ id: DS, name: "Tasks" }] },
  [`/v1/data_sources/${DS}`]: { object: "data_source", id: DS, title: title("Tasks"), in_trash: false, last_edited_time: EDITED, properties: {
    Name: { id: "title", name: "Name", type: "title" },
    Status: { id: "s%3Ax", name: "Status", type: "status" },
    Due: { id: "d", name: "Due", type: "date" },
  } },
};

/** Run `fn` against a fake Notion; returns every call it got. GETs of known objects answer; anything else echoes a page. */
async function notion(fn, { failReads = false } = {}) {
  const real = { fetch: globalThis.fetch, log: console.log };
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ method: init.method, path: url.pathname, body: init.body ? JSON.parse(init.body) : undefined });
    if (init.method === "GET") {
      const found = !failReads && objects[url.pathname];
      return found
        ? new Response(JSON.stringify(found))
        : new Response(JSON.stringify({ object: "error", code: "object_not_found", message: "not found" }), { status: 404 });
    }
    return new Response(JSON.stringify({ object: "page", id: "new" }));
  };
  console.log = () => {};
  try {
    return { calls, value: await fn() };
  } finally {
    globalThis.fetch = real.fetch;
    console.log = real.log;
  }
}

const preview = (args, expected) => notion(async () => dryRun(env, await prepareRequest(env, args), expected));
const writes = (calls) => calls.filter((c) => c.method !== "GET");

const CASES = {
  "POST page": {
    method: "POST",
    path: "/v1/pages",
    // A JSON-string body holding a link: both are undone before the preview.
    body: JSON.stringify({ parent: { page_id: PAGE_LINK }, properties: { title: { title: title("New") } } }),
  },
  "PATCH page": { method: "PATCH", path: `/v1/pages/${PAGE_LINK}`, body: { properties: { Name: { title: title("Renamed") } } } },
  "DELETE block": { method: "DELETE", path: `/v1/blocks/${BLOCK}` },
  "PATCH data source": { method: "PATCH", path: `/v1/data_sources/${DS}`, body: { properties: { Old: null } } },
};

for (const [name, args] of Object.entries(CASES)) {
  test(`${name}: no non-GET call, the schema cache kept, and the previewed request is the one a real call sends`, async () => {
    schemaCache.set("/v1/data_sources/kept", { data: {}, expires: Date.now() + 60_000 });
    const dry = await preview(args);
    assert.deepEqual(writes(dry.calls), []);
    assert.ok(schemaCache.has("/v1/data_sources/kept"), "a dry run must not clear the schema cache");
    assert.equal(dry.value.dry_run, true);
    assert.equal(dry.value.sent, false);

    const real = await notion(async () => requestWithRecovery(env, await prepareRequest(env, args), (d) => d));
    const [sent] = writes(real.calls);
    assert.equal(dry.value.request.method, sent.method);
    assert.equal(dry.value.request.path, sent.path);
    assert.deepEqual(dry.value.request.body, sent.body);
  });
}

test("a PATCH or DELETE reads its target once and reports it", async () => {
  const page = await preview(CASES["PATCH page"]);
  assert.deepEqual(page.calls.map((c) => `${c.method} ${c.path}`), [`GET /v1/pages/${PAGE}`]);
  assert.deepEqual(page.value.target, { object: "page", id: PAGE, title: "Roadmap", in_trash: false, last_edited_time: EDITED });
  assert.equal(page.value.operation_id, "patch-page");

  const block = await preview(CASES["DELETE block"]);
  assert.equal(block.value.target.type, "paragraph");
  assert.equal(block.value.operation_id, "delete-a-block");
  assert.ok(block.value.warnings.some((w) => /DELETE \/v1\/blocks\/\{id\} moves the block/.test(w)), block.value.warnings.join("; "));

  const ds = await preview(CASES["PATCH data source"]);
  assert.equal(ds.value.target.title, "Tasks");
  assert.ok(ds.value.warnings.includes('properties["Old"]: null removes the property "Old" and its values from every row'), ds.value.warnings.join("; "));
});

test("in_trash or archived true in a PATCH is warned", async () => {
  for (const key of ["in_trash", "archived"]) {
    const { value } = await preview({ method: "PATCH", path: `/v1/pages/${PAGE}`, body: { [key]: true } });
    assert.ok(value.warnings.includes(`${key}: true moves the target to the trash`), value.warnings.join("; "));
  }
});

test("a target that can't be read is a warning, not an error", async () => {
  const { value, calls } = await notion(async () => dryRun(env, await prepareRequest(env, CASES["PATCH page"])), { failReads: true });
  assert.deepEqual(writes(calls), []);
  assert.equal(value.target, null);
  assert.equal(value.checks.target, "unreadable");
  assert.ok(value.warnings.some((w) => /the target couldn't be read: Notion API 404/.test(w)));
});

test("spec check: unknown key and missing required key warned, a valid body clean", async () => {
  const unknown = await preview({ method: "POST", path: "/v1/pages", body: { parent: { page_id: PAGE }, properties: {}, colour: "red" } });
  assert.ok(unknown.value.warnings.includes('body key "colour" is not in the spec for post-page'), unknown.value.warnings.join("; "));
  assert.equal(unknown.value.checks.spec, "1 warning(s)");

  const missing = await preview({ method: "POST", path: "/v1/pages", body: { properties: {} } });
  assert.ok(missing.value.warnings.includes('required body key "parent" is missing'), missing.value.warnings.join("; "));

  const clean = await preview({ method: "POST", path: "/v1/pages", body: { parent: { page_id: PAGE }, properties: {} } });
  assert.equal(clean.value.checks.spec, "clean");
  assert.deepEqual(clean.value.warnings, []);
  assert.deepEqual(clean.calls, [], "a create reads nothing");

  const query = await preview({ method: "GET", path: `/v1/pages/${PAGE}`, query: { filter_properties: ["a"], bogus: 1 } });
  assert.deepEqual(query.value.warnings, ['query parameter "bogus" is not listed for retrieve-a-page']);
});

test("no matching endpoint is reported, not refused", async () => {
  const { value, calls } = await preview({ method: "POST", path: "/v1/nothing", body: { a: 1 } });
  assert.equal(value.checks.endpoint, "no such endpoint");
  assert.equal(value.operation_id, null);
  assert.deepEqual(calls, []);
});

test("a read is previewed with no call at all, or only its data source's cached schema read", async () => {
  for (const args of [
    { method: "GET", path: `/v1/pages/${PAGE_LINK}` },
    { method: "POST", path: `/v1/data_sources/${DS}/query`, body: { page_size: 5 } },
  ]) {
    const { value, calls } = await preview(args);
    assert.deepEqual(calls, []);
    assert.equal(value.target, null);
    assert.equal(value.checks.endpoint, "found");
  }
  const { value, calls } = await preview({ method: "POST", path: `/v1/data_sources/${DS}/query`, body: { filter_properties: ["Name"] } });
  assert.deepEqual(value.request.query, { filter_properties: ["Name"] }, "filter_properties moved to the query, as a real call does");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [`GET /v1/data_sources/${DS}`]);
  assert.deepEqual(value.warnings, []);
});

// --- property names (1.14.0) --------------------------------------------------------------------
test("dry_run warns for unknown property names in a nested filter, sorts and filter_properties", async () => {
  const { value, calls } = await preview({
    method: "POST",
    path: `/v1/data_sources/${DS}/query`,
    query: { filter_properties: ["Name", "Nmae"] },
    body: {
      filter: { and: [{ property: "Status", status: { equals: "Done" } }, { or: [{ property: "Statuss", status: { equals: "x" } }, { property: "Budget", number: { equals: 1 } }] }] },
      sorts: [{ property: "due", direction: "ascending" }, { timestamp: "created_time", direction: "descending" }],
    },
  });
  assert.deepEqual(writes(calls), []);
  assert.deepEqual(value.warnings, [
    "Properties in this data source: Name, Status, Due.",
    'filter.and[1].or[0]: "Statuss" is not a property in this data source. Closest to "Statuss": Status.',
    'filter.and[1].or[1]: "Budget" is not a property in this data source.',
    'sorts[0]: "due" is not a property in this data source. Closest to "due": Due.',
    'query filter_properties: "Nmae" is not a property in this data source. Closest to "Nmae": Name.',
  ]);
});

test("dry_run warns for unknown property names in a page create under a data source", async () => {
  const { value, calls } = await preview({
    method: "POST",
    path: "/v1/pages",
    body: { parent: { data_source_id: DS }, properties: { Name: { title: title("x") }, Stauts: { status: { name: "Done" } } } },
  });
  assert.deepEqual(writes(calls), []);
  assert.deepEqual(value.warnings, [
    "Properties in this data source: Name, Status, Due.",
    'body.properties: "Stauts" is not a property in this data source. Closest to "Stauts": Status.',
  ]);
});

test("dry_run gives no property warning for valid names and ids, and reads the schema once", async () => {
  const { value, calls } = await notion(async () => {
    const run = async (args) => dryRun(env, await prepareRequest(env, args));
    await run({ method: "POST", path: "/v1/pages", body: { parent: { data_source_id: DS }, properties: { Name: { title: title("x") }, Due: { date: null } } } });
    return run({
      method: "POST",
      path: `/v1/data_sources/${DS}/query`,
      query: { filter_properties: ["Name", "s%3Ax", "title"] },
      body: { filter: { or: [{ property: "Status", status: { equals: "Done" } }, { property: "d", date: { is_empty: true } }] }, sorts: [{ property: "Due", direction: "ascending" }] },
    });
  });
  assert.deepEqual(value.warnings, []);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [`GET /v1/data_sources/${DS}`]);
});

test("dry_run warns for unknown property names in a page update, reusing its page read", async () => {
  const { value, calls } = await preview({
    method: "PATCH",
    path: `/v1/pages/${ROW}`,
    body: { in_trash: true, properties: { Name: { title: title("x") }, Stauts: { status: { name: "Done" } } } },
  });
  assert.deepEqual(writes(calls), []);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [`GET /v1/pages/${ROW}`, `GET /v1/data_sources/${DS}`], "one page read, shared");
  assert.deepEqual(value.warnings, [
    "in_trash: true moves the target to the trash",
    "Properties in this data source: Name, Status, Due.",
    'body.properties: "Stauts" is not a property in this data source. Closest to "Stauts": Status.',
  ]);
});

test("dry_run: a page update with valid names and ids, or under a non-data-source parent, has no property warning", async () => {
  const valid = await preview({ method: "PATCH", path: `/v1/pages/${ROW}`, body: { properties: { Name: { title: title("x") }, "s%3Ax": { status: { name: "Done" } }, d: { date: null } } } });
  assert.deepEqual(valid.value.warnings, []);
  const plain = await preview({ method: "PATCH", path: `/v1/pages/${PAGE}`, body: { properties: { Nmae: { title: title("x") } } } });
  assert.deepEqual(plain.value.warnings, []);
  assert.deepEqual(plain.calls.map((c) => `${c.method} ${c.path}`), [`GET /v1/pages/${PAGE}`]);
});

test("dry_run: a page update whose page can't be read isn't property-checked, and says the page couldn't be read", async () => {
  const { value, calls } = await notion(async () => dryRun(env, await prepareRequest(env, { method: "PATCH", path: `/v1/pages/${ROW}`, body: { properties: { Stauts: {} } } })), { failReads: true });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [`GET /v1/pages/${ROW}`]);
  assert.equal(value.warnings.length, 1);
  assert.match(value.warnings[0], /^the target couldn't be read/);
});

test("dry_run warns for unknown property names in a page create under a database_id parent", async () => {
  const { value } = await preview({ method: "POST", path: "/v1/pages", body: { parent: { database_id: DB }, properties: { Dew: { date: null } } } });
  assert.deepEqual(value.warnings, ["Properties in this data source: Name, Status, Due.", 'body.properties: "Dew" is not a property in this data source. Closest to "Dew": Due.']);
});

test("dry_run: an unreadable schema is one warning, not a refusal", async () => {
  const { value } = await notion(async () => dryRun(env, await prepareRequest(env, { method: "POST", path: `/v1/data_sources/${DS}/query`, body: { sorts: [{ property: "X" }] } })), { failReads: true });
  assert.equal(value.dry_run, true);
  assert.equal(value.warnings.length, 1);
  assert.match(value.warnings[0], /^property names not checked/);
});

test("dry_run: a 5,000-character unknown name and 200 unknown names come back quickly, capped", async () => {
  const long = "S".repeat(5000);
  const started = Date.now();
  const one = await preview({ method: "POST", path: `/v1/data_sources/${DS}/query`, body: { sorts: [{ property: long }] } });
  assert.equal(one.value.warnings.length, 2);
  assert.match(one.value.warnings[0], /^Properties in this data source/);
  assert.doesNotMatch(one.value.warnings[1], /Closest/, "no suggestion for a name over 100 characters");
  const many = await preview({
    method: "POST",
    path: `/v1/data_sources/${DS}/query`,
    body: { filter: { or: Array.from({ length: 200 }, (_, i) => ({ property: `Statu${i}${"x".repeat(60)}`, status: { equals: "x" } })) } },
  });
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  assert.equal(many.value.warnings.length, 41, "40 warnings and a count");
  assert.equal(many.value.warnings[40], "…and 161 more");
  assert.deepEqual(writes(many.calls), []);
});

test("dry_run: past the warning budget no Closest is worked out", async () => {
  const { value } = await preview({
    method: "POST",
    path: `/v1/data_sources/${DS}/query`,
    body: { filter: { or: Array.from({ length: 45 }, () => ({ property: "Statuss", status: { equals: "x" } })) } },
  });
  assert.equal(value.warnings.length, 41);
  assert.equal(value.warnings[0], "Properties in this data source: Name, Status, Due.", "the list comes first, so a cut never drops it");
  assert.ok(value.warnings.slice(1, 40).every((w) => w.endsWith('Closest to "Statuss": Status.')));
  assert.equal(value.warnings[40], "…and 6 more");
});

test("dry_run: past the warning budget the property list and the first unknown name are still shown", async () => {
  const query = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`bogus_parameter_${i}`, "x"]));
  const { value } = await preview({
    method: "POST",
    path: "/v1/pages",
    query,
    body: { parent: { data_source_id: DS }, properties: { Name: { title: [] }, Statuss: { status: { name: "x" } } } },
  });
  assert.equal(value.warnings.length, 41, "40 warnings and a count");
  assert.ok(value.warnings.includes("Properties in this data source: Name, Status, Due."), value.warnings.join("\n"));
  assert.ok(value.warnings.some((w) => /"Statuss" is not a property in this data source\.\s*Closest to "Statuss": Status\./.test(w)), value.warnings.join("\n"));
  assert.match(value.warnings[40], /^…and \d+ more$/);
});

test("dry_run: filter_properties in the path's own query string is checked, merged with query", async () => {
  const { value } = await preview({ method: "POST", path: `/v1/data_sources/${DS}/query?filter_properties=Nmae`, query: { filter_properties: ["Due"] } });
  assert.deepEqual(value.warnings, [
    "Properties in this data source: Name, Status, Due.",
    'query filter_properties: "Nmae" is not a property in this data source. Closest to "Nmae": Name.',
  ]);
  // A scalar replaces the path's value, as the sender does.
  const replaced = await preview({ method: "POST", path: `/v1/data_sources/${DS}/query?filter_properties=Nmae`, query: { filter_properties: "Name" } });
  assert.deepEqual(replaced.value.warnings, []);
});

test("dry_run: a path the sender refuses makes no schema read and gives the sender's refusal", async () => {
  const path = "https://example.com/v1/data_sources/x/query";
  const args = { method: "POST", path, body: { filter: { property: "Statuss", status: { equals: "x" } } } };
  let live;
  const { calls } = await notion(async () => {
    await assert.rejects(notionRequest(env, args), (e) => ((live = e.message), true));
    await assert.rejects(
      (async () => dryRun(env, await prepareRequest(env, args)))(),
      (e) => e.message === live,
    );
  });
  assert.equal(live, `Path must start with /v1/ (got "${path}")`);
  assert.deepEqual(calls, []);
});

test("dry_run refuses a Notion link as the whole path with notionRequest's reason, sending nothing", async () => {
  const hex = PAGE.replaceAll("-", "");
  for (const [path, want] of [
    [`https://app.notion.com/p/${hex}`, `That is a Notion link, not an API path. Read the page with GET /v1/pages/${PAGE}/markdown, or GET /v1/pages/${PAGE} for its properties. Nothing was sent.`],
    [encodeURIComponent(`https://app.notion.com/p/${hex}`), `That is a Notion link, not an API path. Read the page with GET /v1/pages/${PAGE}/markdown, or GET /v1/pages/${PAGE} for its properties. Nothing was sent.`],
    [`https://www.notion.so/Roadmap-${hex}#${BLOCK.replaceAll("-", "")}`, new RegExp(`GET /v1/blocks/${BLOCK}/children`)],
  ]) {
    const { calls } = await notion(async () => {
      await assert.rejects(prepareRequest(env, { method: "GET", path }), (e) => (typeof want === "string" ? e.message === want : want.test(e.message)));
      await assert.rejects(dryRun(env, { method: "GET", path }), (e) => (typeof want === "string" ? e.message === want : want.test(e.message)));
    });
    assert.deepEqual(calls, []);
  }
});

test("expect_last_edited_time: matching and stale are both reported, neither throws", async () => {
  const ok = await preview(CASES["PATCH page"], "2026-11-28T12:00:30.000Z");
  assert.equal(ok.value.checks.edit_guard, "would pass");
  const stale = await preview(CASES["PATCH page"], "2025-01-01T00:00:00.000Z");
  assert.match(stale.value.checks.edit_guard, /^would refuse: the page's last_edited_time is 2026-11-28T12:00:00.000Z/);
  assert.equal(stale.calls.length, 1, "the target read serves the guard too");
  const wrongPlace = await preview(CASES["DELETE block"], EDITED);
  assert.match(wrongPlace.value.checks.edit_guard, /^would refuse: expect_last_edited_time only works on PATCH/);
  for (const r of [ok, stale, wrongPlace]) assert.deepEqual(writes(r.calls), []);
});

test("a body too long for the reply is summarised, and the reply says so", async () => {
  const para = (i) => ({ object: "block", type: "paragraph", paragraph: { rich_text: title(`Paragraph ${i} ${"w".repeat(200)}`) } });
  const body = { parent: { page_id: PAGE }, properties: {}, children: Array.from({ length: 300 }, (_, i) => para(i)) };
  const { value } = await preview({ method: "POST", path: "/v1/pages", body });
  assert.deepEqual(value.request.body, { summarised: true, keys: ["parent", "properties", "children"], children: 300, chars: JSON.stringify(body).length });
  assert.match(value.note, /summarised to fit/);
  assert.ok(JSON.stringify(value).length <= MAX_TEXT);
});

test("the tool_call line marks a dry run, and only a dry run", async () => {
  const lines = [];
  const run = timed("notion_request", async () => ({ content: [] }), () => 0, (l) => lines.push(l));
  await run({ method: "POST", path: "/v1/pages", dry_run: true });
  await run({ method: "POST", path: "/v1/pages" });
  assert.equal(JSON.parse(lines[0]).dry_run, true);
  assert.equal("dry_run" in JSON.parse(lines[1]), false);
});

test("a database link where a data source id goes is previewed as its data source, with reads only", async () => {
  const link = `https://www.notion.so/Tasks-${DB.replaceAll("-", "")}`;
  const { value, calls } = await notion(async () =>
    dryRun(env, await prepareRequest(env, { method: "POST", path: `/v1/data_sources/${link}/query`, body: { page_size: 1 } })),
  );
  assert.equal(value.request.path, `/v1/data_sources/${DS}/query`);
  assert.equal(value.operation_id, "query-data-source");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [`GET /v1/databases/${DB}`]);
});

// --- review fixes -------------------------------------------------------------------------------

test("the preview reads the URL as the sender does: '..' and a query in the path", async () => {
  const { value, calls } = await notion(async () =>
    dryRun(env, await prepareRequest(env, { method: "PATCH", path: `/v1/pages/other/../${PAGE}?bogus=1`, body: { properties: {} } })),
  );
  assert.equal(value.request.path, `/v1/pages/${PAGE}?bogus=1`);
  assert.equal(value.target.id, PAGE);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [`GET /v1/pages/${PAGE}`]);
  assert.ok(value.warnings.some((w) => w.includes('query parameter "bogus"')));
});

test("a GET's body is left out of the previewed request, with the warning kept", async () => {
  const { value } = await notion(async () => dryRun(env, await prepareRequest(env, { method: "GET", path: `/v1/pages/${PAGE}`, body: { a: 1 } })));
  assert.equal(value.request.body, undefined);
  assert.ok(value.warnings.some((w) => /GET sends no body/.test(w)));
});

test("a multipart-only endpoint is flagged, with or without a body", async () => {
  for (const body of [undefined, { file: "x" }]) {
    const { value } = await notion(async () => dryRun(env, await prepareRequest(env, { method: "POST", path: "/v1/file_uploads/abc/send", body })));
    assert.ok(value.warnings.some((w) => /multipart\/form-data/.test(w)), JSON.stringify(value.warnings));
  }
});

test("an oversized preview stays whole JSON within the cap, with a note", async () => {
  const query = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`bogus_parameter_${i}`, "x".repeat(40)]));
  const { value } = await notion(async () =>
    dryRun(env, await prepareRequest(env, { method: "POST", path: "/v1/pages", query, body: { children: Array.from({ length: 500 }, () => ({ paragraph: {} })) } }), undefined, 4000),
  );
  const text = JSON.stringify(value);
  assert.ok(text.length <= 4000, `${text.length}`);
  assert.equal(JSON.parse(text).dry_run, true);
  assert.match(value.note, /summarised/);
  assert.match(value.note, /request.query is summarised/);
});
