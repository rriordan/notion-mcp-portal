// governance_bundle pieces: compact field lists, Scope options, the Preferences query.
import assert from "node:assert/strict";
import { test } from "node:test";
import { preferencesRequest, scopeOptions } from "../src/governance.ts";
import { compactFields } from "../src/shape.ts";
import { AL_DS, PREFS_DS } from "./fixtures/datasources.ts";
import { AL_ID, PREFS_ID } from "./fixtures/readme.ts";

test("compactFields keeps name, type, options, description", () => {
  assert.deepEqual(compactFields(AL_DS), {
    data_source_id: AL_ID,
    fields: [
      { name: "Result", type: "select", options: ["Success", "Failed"] },
      { name: "Summary", type: "rich_text", description: "One line, past tense." },
      { name: "Task", type: "title" },
    ],
  });
});

test("scopeOptions reads the Scope options", () => {
  assert.deepEqual(scopeOptions(PREFS_DS), ["Whole workspace", "Team A"]);
  const { Scope, ...rest } = PREFS_DS.properties;
  assert.equal(scopeOptions({ ...PREFS_DS, properties: rest }), null);
});

test("preferencesRequest with and without scope", () => {
  const adopted = { property: "Status", select: { equals: "Adopted" } };
  const whole = { property: "Scope", multi_select: { contains: "Whole workspace" } };
  const team = { property: "Scope", multi_select: { contains: "Team A" } };

  const withScope = preferencesRequest(PREFS_ID, "Team A");
  assert.equal(withScope.method, "POST");
  assert.equal(withScope.path, `/v1/data_sources/${PREFS_ID}/query`);
  assert.deepEqual(withScope.query, { filter_properties: ["Preference", "Strength", "Scope"] });
  assert.equal(withScope.noCache, true);
  assert.deepEqual(withScope.body, { page_size: 100, filter: { and: [adopted, { or: [team, whole] }] } });

  const noScope = preferencesRequest(PREFS_ID, null, "c2");
  assert.deepEqual(noScope.body, { page_size: 100, start_cursor: "c2", filter: { and: [adopted, whole] } });
  assert.equal(noScope.noCache, true);
});

// ---------------------------------------------------------------------------
// buildBundle, against a fake Notion keyed on "METHOD path"
// ---------------------------------------------------------------------------
import { buildBundle } from "../src/governance.ts";
import { GUIDE_ID, README_MD } from "./fixtures/readme.ts";

const page = (pref, strength, scopes) => ({
  object: "page",
  id: `p-${pref}`,
  properties: {
    Preference: { type: "title", title: [{ type: "text", plain_text: pref }] },
    Strength: { type: "select", select: { name: strength } },
    Scope: { type: "multi_select", multi_select: scopes.map((name) => ({ name })) },
  },
});

function fakeNotion(overrides = {}) {
  const calls = [];
  const routes = {
    "GET /v1/pages/readme/markdown": { object: "page_markdown", markdown: README_MD, truncated: false, unknown_block_ids: [] },
    [`GET /v1/data_sources/${AL_ID}`]: AL_DS,
    [`GET /v1/data_sources/${PREFS_ID}`]: PREFS_DS,
    [`POST /v1/data_sources/${PREFS_ID}/query`]: {
      object: "list",
      results: [page("Be brief", "Guardrail", ["Whole workspace"])],
      has_more: false,
      next_cursor: null,
    },
    [`GET /v1/pages/${GUIDE_ID}/markdown`]: { object: "page_markdown", markdown: "# Tool Guide", truncated: false },
    ...overrides,
  };
  const request = async (r) => {
    calls.push(r);
    const route = routes[`${r.method} ${r.path}`];
    if (route === undefined) throw new Error(`Notion API 404 object_not_found: ${r.path}`);
    return typeof route === "function" ? route(r) : route;
  };
  return { calls, request };
}

test("clean bundle", async () => {
  const { calls, request } = fakeNotion();
  const b = await buildBundle("readme", { scope: "Team A" }, request);
  assert.deepEqual(b.errors, []);
  assert.equal(Object.keys(b)[0], "errors");
  assert.equal(b.readme.id, "readme");
  assert.match(b.readme.markdown, /## Where things go/);
  assert.equal(b.activity_log_fields.data_source_id, AL_ID);
  assert.ok(b.activity_log_fields.fields.some((f) => f.description));
  assert.equal(b.preferences.scope, "Team A");
  assert.deepEqual(b.preferences.rows[0], { Preference: "Be brief", Strength: "Guardrail", Scope: ["Whole workspace"] });
  assert.ok(!("Evidence" in b.preferences.rows[0]));
  assert.ok(!("schemas" in b) && !("guides" in b));
  assert.ok(calls.length >= 4);
  // Rules (Markdown) and the Preferences query are live; store schemas may come from the cache.
  const schemaReads = calls.filter((r) => r.method === "GET" && r.path.startsWith("/v1/data_sources/"));
  assert.equal(schemaReads.length, 2);
  assert.ok(schemaReads.every((r) => !r.noCache));
  assert.ok(calls.filter((r) => !schemaReads.includes(r)).every((r) => r.noCache === true));
});

const schemaGets = (calls, id) => calls.filter((r) => r.method === "GET" && r.path === `/v1/data_sources/${id}`);

test("schemas naming the core stores reads each schema once", async () => {
  const { calls, request } = fakeNotion();
  const b = await buildBundle("readme", { schemas: ["Preferences", "Activity Log"] }, request);
  assert.deepEqual(b.errors, []);
  assert.equal(b.schemas.Preferences.data_source_id, PREFS_ID);
  assert.deepEqual(b.schemas["Activity Log"], b.activity_log_fields);
  assert.equal(schemaGets(calls, PREFS_ID).length, 1);
  assert.equal(schemaGets(calls, AL_ID).length, 1);
});

test("fresh: true reads schemas with noCache", async () => {
  const { calls, request } = fakeNotion();
  const b = await buildBundle("readme", { fresh: true, schemas: ["Preferences"] }, request);
  assert.deepEqual(b.errors, []);
  assert.ok(calls.length >= 4);
  assert.ok(calls.every((r) => r.noCache === true));
});

test("a cached schema that rejects the scope is re-read once fresh", async () => {
  // The cached copy predates the "Team A" option.
  const stale = { ...PREFS_DS, properties: { ...PREFS_DS.properties, Scope: { type: "multi_select", multi_select: { options: [{ name: "Whole workspace" }] } } } };
  let n = 0;
  const { calls, request } = fakeNotion({ [`GET /v1/data_sources/${PREFS_ID}`]: () => (n++ === 0 ? stale : PREFS_DS) });
  const b = await buildBundle("readme", { scope: "Team A" }, request);
  assert.deepEqual(b.errors, []);
  assert.equal(b.preferences.scope, "Team A");
  const reads = schemaGets(calls, PREFS_ID);
  assert.equal(reads.length, 2);
  assert.deepEqual(
    reads.map((r) => r.noCache === true),
    [false, true],
  );
});

test("a schema that is still wrong after the fresh read errors as before", async () => {
  const { calls, request } = fakeNotion();
  const b = await buildBundle("readme", { scope: "Nope" }, request);
  assert.equal(b.preferences, null);
  assert.match(b.errors.find((x) => x.section === "preferences").message, /Unknown scope "Nope"/);
  assert.equal(schemaGets(calls, PREFS_ID).length, 2);
});

test("with fresh: true a rejected scope is not re-read", async () => {
  const { calls, request } = fakeNotion();
  const b = await buildBundle("readme", { scope: "Nope", fresh: true }, request);
  assert.equal(b.preferences, null);
  assert.equal(schemaGets(calls, PREFS_ID).length, 1);
});

test("no scope means Whole workspace only", async () => {
  const { calls, request } = fakeNotion();
  const b = await buildBundle("readme", {}, request);
  assert.equal(b.preferences.scope, null);
  const q = calls.find((r) => r.method === "POST");
  assert.deepEqual(q.body.filter.and[1], { property: "Scope", multi_select: { contains: "Whole workspace" } });
});

test("unknown scope errors with the options", async () => {
  const { request } = fakeNotion();
  const b = await buildBundle("readme", { scope: "Nope" }, request);
  assert.equal(b.preferences, null);
  const e = b.errors.find((x) => x.section === "preferences");
  assert.match(e.message, /Nope/);
  assert.match(e.message, /Team A/);
  assert.ok(b.readme.markdown);
  assert.ok(b.activity_log_fields.fields.length);
});

test("unknown guide or schema errors by name", async () => {
  const { request } = fakeNotion();
  const b = await buildBundle("readme", { guides: ["Nope", "Tool Guide"], schemas: ["Nada", "Preferences"] }, request);
  assert.equal(b.guides.Nope, null);
  assert.deepEqual(b.guides["Tool Guide"], { id: GUIDE_ID, markdown: "# Tool Guide" });
  assert.equal(b.schemas.Nada, null);
  assert.equal(b.schemas.Preferences.data_source_id, PREFS_ID);
  assert.ok(b.errors.some((x) => x.section === "guides.Nope" && /Nope/.test(x.message) && /Tool Guide/.test(x.message)));
  assert.ok(b.errors.some((x) => x.section === "schemas.Nada" && /Nada/.test(x.message)));
  assert.equal(b.errors.length, 2);
});

test("wave-2 failure is isolated", async () => {
  const { request } = fakeNotion({
    [`GET /v1/data_sources/${AL_ID}`]: () => {
      throw new Error("Notion API 404 object_not_found: gone");
    },
  });
  const b = await buildBundle("readme", {}, request);
  assert.equal(b.activity_log_fields, null);
  assert.match(b.errors.find((x) => x.section === "activity_log_fields").message, /Notion API 404/);
  assert.equal(b.preferences.rows.length, 1);
});

test("truncated README is reported as truncated", async () => {
  const cut = README_MD.slice(0, README_MD.indexOf("## Guides"));
  const { request } = fakeNotion({
    "GET /v1/pages/readme/markdown": { object: "page_markdown", markdown: cut, truncated: true, unknown_block_ids: [] },
  });
  const b = await buildBundle("readme", { guides: ["Tool Guide"] }, request);
  assert.ok(
    b.errors.some(
      (x) => x.section === "readme" && x.message === "Notion marked the README truncated; tables past the cut can't be read",
    ),
  );
  assert.equal(b.guides["Tool Guide"], null);
  assert.match(b.errors.find((x) => x.section === "guides.Tool Guide").message, /truncated/);
});

test("preferences follow next_cursor", async () => {
  const { calls, request } = fakeNotion({
    [`POST /v1/data_sources/${PREFS_ID}/query`]: (r) =>
      r.body.start_cursor === "c2"
        ? { object: "list", results: [page("Two", "Default", ["Whole workspace"])], has_more: false, next_cursor: null }
        : { object: "list", results: [page("One", "Taste", ["Whole workspace"])], has_more: true, next_cursor: "c2" },
  });
  const b = await buildBundle("readme", {}, request);
  assert.deepEqual(
    b.preferences.rows.map((r) => r.Preference),
    ["One", "Two"],
  );
  const queries = calls.filter((r) => r.method === "POST");
  assert.equal(queries.length, 2);
  assert.equal(queries[1].body.start_cursor, "c2");
});

test("README failure throws", async () => {
  const { request } = fakeNotion({
    "GET /v1/pages/readme/markdown": () => {
      throw new Error("Notion API 404 object_not_found: no README");
    },
  });
  await assert.rejects(buildBundle("readme", {}, request), /readme.*Notion API 404|Notion API 404.*readme/i);
});

// ---------------------------------------------------------------------------
// Final-review fixes: no quietly empty sections
// ---------------------------------------------------------------------------
const withOptions = (prop, type, names) => ({
  ...PREFS_DS,
  properties: {
    ...PREFS_DS.properties,
    [prop]: { ...PREFS_DS.properties[prop], type, [type]: { options: names.map((name) => ({ name })) } },
  },
});

test("a missing Whole workspace option errors by name", async () => {
  const { request } = fakeNotion({
    [`GET /v1/data_sources/${PREFS_ID}`]: withOptions("Scope", "multi_select", ["Workspace-wide", "Team A"]),
    [`POST /v1/data_sources/${PREFS_ID}/query`]: { object: "list", results: [], has_more: false, next_cursor: null },
  });
  const b = await buildBundle("readme", {}, request);
  assert.equal(b.preferences, null);
  assert.match(b.errors.find((x) => x.section === "preferences").message, /Whole workspace/);
});

test("a missing Adopted option, or a Status that isn't a select, errors by name", async () => {
  const renamed = fakeNotion({
    [`GET /v1/data_sources/${PREFS_ID}`]: withOptions("Status", "select", ["Proposed", "Accepted"]),
  });
  const a = await buildBundle("readme", {}, renamed.request);
  assert.equal(a.preferences, null);
  assert.match(a.errors.find((x) => x.section === "preferences").message, /Adopted/);

  const statusType = fakeNotion({
    [`GET /v1/data_sources/${PREFS_ID}`]: withOptions("Status", "status", ["Proposed", "Adopted"]),
  });
  const s = await buildBundle("readme", {}, statusType.request);
  assert.equal(s.preferences, null);
  assert.match(s.errors.find((x) => x.section === "preferences").message, /select/);
});

test("unrendered README blocks are not reported as truncation", async () => {
  const { request } = fakeNotion({
    "GET /v1/pages/readme/markdown": { object: "page_markdown", markdown: README_MD, truncated: false, unknown_block_ids: ["blk-1"] },
  });
  const b = await buildBundle("readme", { guides: ["Nope"] }, request);
  const readmeErrors = b.errors.filter((x) => x.section === "readme");
  assert.equal(readmeErrors.length, 1);
  assert.doesNotMatch(readmeErrors[0].message, /truncated/);
  assert.match(readmeErrors[0].message, /blk-1/);
  assert.doesNotMatch(b.errors.find((x) => x.section === "guides.Nope").message, /truncated/);
  assert.ok(b.activity_log_fields && b.preferences);
});

test("a guide with no markdown errors instead of returning empty", async () => {
  const { request } = fakeNotion({ [`GET /v1/pages/${GUIDE_ID}/markdown`]: { object: "page" } });
  const b = await buildBundle("readme", { guides: ["Tool Guide"] }, request);
  assert.equal(b.guides["Tool Guide"], null);
  assert.match(b.errors.find((x) => x.section === "guides.Tool Guide").message, /markdown/);
});

// ---------------------------------------------------------------------------
// sections: a follow-up call that leaves the core out
// ---------------------------------------------------------------------------
test("sections: [] returns only the named guides and skips the core reads", async () => {
  const { calls, request } = fakeNotion();
  const b = await buildBundle("readme", { sections: [], guides: ["Tool Guide"] }, request);
  assert.deepEqual(Object.keys(b), ["errors", "guides"]);
  assert.deepEqual(b.guides["Tool Guide"], { id: GUIDE_ID, markdown: "# Tool Guide" });
  // The README is still read (it resolves the guide), but neither store is.
  assert.deepEqual(calls.map((r) => `${r.method} ${r.path}`).sort(), [`GET /v1/pages/${GUIDE_ID}/markdown`, "GET /v1/pages/readme/markdown"]);
});

test("sections picks core sections one by one", async () => {
  const { calls, request } = fakeNotion();
  const b = await buildBundle("readme", { sections: ["preferences"], scope: "Team A" }, request);
  assert.deepEqual(Object.keys(b), ["errors", "preferences"]);
  assert.equal(b.preferences.rows.length, 1);
  assert.ok(!calls.some((r) => r.path === `/v1/data_sources/${AL_ID}`));
});

// ---------------------------------------------------------------------------
// fitBundle: a bundle over the reply cap keeps whole sections and lists the rest in `pending`
// ---------------------------------------------------------------------------
import { fitBundle } from "../src/governance.ts";

const x = (n) => "x".repeat(n);
const guide = (n) => ({ id: `g${n}`, markdown: x(n) });
const core = () => ({
  errors: [],
  readme: { id: "r", markdown: x(1000) },
  activity_log_fields: { data_source_id: "al", fields: [] },
  preferences: { scope: "Team A", rows: [] },
});
const BUDGET = 5000;
const fits = (b) => JSON.stringify(b).length <= BUDGET;

test("fitBundle leaves a bundle under the cap alone", () => {
  const b = { ...core(), guides: { A: guide(3000) } };
  assert.equal(fitBundle(b, "Team A", undefined, BUDGET), b);
});

test("fitBundle keeps the core and moves guides that don't fit to pending", () => {
  const out = fitBundle({ ...core(), guides: { A: guide(3000), B: guide(3000) } }, "Team A", undefined, BUDGET);
  assert.ok(fits(out));
  assert.equal(Object.keys(out)[0], "errors");
  assert.equal(out.readme.markdown.length, 1000);
  assert.ok(out.activity_log_fields && out.preferences);
  assert.deepEqual(Object.keys(out.guides), ["A"]);
  assert.deepEqual(out.pending, { sections: [], guides: ["B"] });
});

test("fitBundle skips what doesn't fit and still takes later, smaller items", () => {
  const big = { data_source_id: "s", fields: [{ name: x(3000), type: "title" }] };
  const out = fitBundle(
    { ...core(), schemas: { Big: big, Small: { data_source_id: "t", fields: [] } }, guides: { A: guide(3000), B: guide(3000), C: guide(50) } },
    undefined,
    undefined,
    BUDGET,
  );
  assert.ok(fits(out));
  assert.deepEqual(Object.keys(out.schemas), ["Big", "Small"]);
  assert.deepEqual(Object.keys(out.guides), ["C"]);
  assert.deepEqual(out.pending, { sections: [], guides: ["A", "B"] });
});

test("fitBundle: a guide too long for any reply is nulled with the call that reads it", () => {
  const out = fitBundle({ ...core(), guides: { A: guide(6000), B: guide(50) } }, undefined, undefined, BUDGET);
  assert.ok(fits(out));
  assert.equal(out.guides.A, null);
  assert.equal(out.guides.B.markdown.length, 50);
  const e = out.errors.find((r) => r.section === "guides.A");
  assert.match(e.message, /GET \/v1\/pages\/g6000\/markdown/);
  assert.ok(!("pending" in out));
});

test("fitBundle: a core that is itself over the cap sheds sections to pending, with the scope", () => {
  const b = core();
  b.activity_log_fields.fields = [{ name: x(2500), type: "title" }];
  b.preferences.rows = [{ Preference: x(2500) }];
  const out = fitBundle(b, "Team A", undefined, BUDGET);
  assert.ok(fits(out));
  assert.ok(out.readme && out.activity_log_fields);
  assert.ok(!("preferences" in out));
  assert.deepEqual(out.pending, { sections: ["preferences"], scope: "Team A" });
});

test("fitBundle: a README too long for any reply is nulled with the call that reads it", () => {
  const b = core();
  b.readme.markdown = x(6000);
  const out = fitBundle(b, undefined, undefined, BUDGET);
  assert.ok(fits(out));
  assert.deepEqual(out.readme, { id: "r", markdown: null });
  assert.match(out.errors.find((r) => r.section === "readme").message, /GET \/v1\/pages\/r\/markdown/);
  assert.ok(out.activity_log_fields && out.preferences);
});

test("following pending returns the rest", async () => {
  const long = "g".repeat(3200);
  const { request } = fakeNotion({ [`GET /v1/pages/${GUIDE_ID}/markdown`]: { object: "page_markdown", markdown: long, truncated: false } });
  const args = { scope: "Team A", guides: ["Tool Guide"] };
  const budget = JSON.stringify(await buildBundle("readme", { scope: "Team A" }, request)).length + 3000;
  const first = fitBundle(await buildBundle("readme", args, request), args.scope, undefined, budget);
  assert.deepEqual(first.pending, { sections: [], guides: ["Tool Guide"] });
  const rest = fitBundle(await buildBundle("readme", first.pending, request), first.pending.scope, undefined, budget);
  assert.deepEqual(Object.keys(rest), ["errors", "guides"]);
  assert.equal(rest.guides["Tool Guide"].markdown, long);
});

test("fitBundle keeps fresh: true in pending, and adds no fresh key otherwise", () => {
  const b = () => ({ ...core(), guides: { A: guide(3000), B: guide(3000) } });
  assert.deepEqual(fitBundle(b(), "Team A", true, BUDGET).pending, { sections: [], guides: ["B"], fresh: true });
  const plain = fitBundle(b(), "Team A", undefined, BUDGET).pending;
  assert.deepEqual(plain, { sections: [], guides: ["B"] });
  assert.ok(!("fresh" in plain));
  assert.ok(!("fresh" in fitBundle(b(), "Team A", false, BUDGET).pending));
});

// ---------------------------------------------------------------------------
// One Preferences schema per reply, and the refreshed copy reaches the cache
// ---------------------------------------------------------------------------
import { notionRequest, schemaCache } from "../src/notion.ts";

test("a stale cached Preferences schema is refreshed for every section of the reply and for the next call", async () => {
  // The cached copy predates the "Team A" option.
  const stale = withOptions("Scope", "multi_select", ["Whole workspace"]);
  const routes = {
    "GET /v1/pages/readme/markdown": { object: "page_markdown", markdown: README_MD, truncated: false, unknown_block_ids: [] },
    [`GET /v1/data_sources/${AL_ID}`]: AL_DS,
    [`GET /v1/data_sources/${PREFS_ID}`]: PREFS_DS,
    [`POST /v1/data_sources/${PREFS_ID}/query`]: { object: "list", results: [], has_more: false, next_cursor: null },
  };
  const fetched = [];
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  globalThis.fetch = async (url, init) => {
    const key = `${init?.method ?? "GET"} ${new URL(url).pathname}`;
    fetched.push(key);
    const body = routes[key];
    return new Response(JSON.stringify(body ?? { object: "error", code: "object_not_found", message: key }), { status: body ? 200 : 404 });
  };
  console.log = () => {};
  schemaCache.clear();
  try {
    const env = { NOTION_TOKEN: "t" };
    const request = (r) => notionRequest(env, r);
    schemaCache.set(`/v1/data_sources/${PREFS_ID}`, { data: stale, expires: Date.now() + 60_000 });
    const prefsReads = () => fetched.filter((k) => k === `GET /v1/data_sources/${PREFS_ID}`).length;

    const b = await buildBundle("readme", { scope: "Team A", schemas: ["Preferences"] }, request);
    assert.deepEqual(b.errors, []);
    assert.equal(b.preferences.scope, "Team A");
    const scopeField = b.schemas.Preferences.fields.find((f) => f.name === "Scope");
    assert.ok(scopeField.options.includes("Team A"), "the named schema is the live copy");
    assert.equal(prefsReads(), 1, "one live re-read, shared by both sections");

    const again = await buildBundle("readme", { scope: "Team A", schemas: ["Preferences"] }, request);
    assert.deepEqual(again.errors, []);
    assert.ok(again.schemas.Preferences.fields.find((f) => f.name === "Scope").options.includes("Team A"));
    assert.equal(prefsReads(), 1, "the second call is served the refreshed copy from the cache");
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    schemaCache.clear();
  }
});

// ---------------------------------------------------------------------------
// Tail protection: bounded fan-out and a bounded Preferences cursor walk
// ---------------------------------------------------------------------------
import { MAX_IN_FLIGHT, MAX_PREFERENCE_PAGES } from "../src/governance.ts";
import { LONG_A_ID, LONG_B_ID } from "./fixtures/readme.ts";

const EXTRA = {
  Projects: "55555555-5555-5555-5555-555555555555",
  Tasks: "66666666-6666-6666-6666-666666666666",
  Notes: "77777777-7777-7777-7777-777777777777",
};
const storeRow = ([name, id]) =>
  `<tr>\n<td>${name}</td>\n<td>[${name}](https://app.notion.com/p/${id.replaceAll("-", "")})</td>\n<td>\`collection://${id}\`</td>\n<td></td>\n</tr>\n`;
// The README with three more stores, so a call can ask for 3 schemas beyond the core two.
const WIDE_MD = README_MD.replace("</table>\n\n## Guides", `${Object.entries(EXTRA).map(storeRow).join("")}</table>\n\n## Guides`);
const GUIDES = { "Tool Guide": GUIDE_ID, "Long Guide A": LONG_A_ID, "Long Guide B": LONG_B_ID };
const extraDs = (id) => ({ object: "data_source", id, properties: { Name: { type: "title", title: {} } } });
const wideRoutes = (overrides = {}) => ({
  "GET /v1/pages/readme/markdown": { object: "page_markdown", markdown: WIDE_MD, truncated: false, unknown_block_ids: [] },
  ...Object.fromEntries(Object.values(EXTRA).map((id) => [`GET /v1/data_sources/${id}`, extraDs(id)])),
  ...Object.fromEntries(
    Object.entries(GUIDES).map(([n, id]) => [`GET /v1/pages/${id}/markdown`, { object: "page_markdown", markdown: `# ${n}`, truncated: false }]),
  ),
  ...overrides,
});
const wideArgs = { scope: "Team A", schemas: Object.keys(EXTRA), guides: Object.keys(GUIDES) };

/** Wraps a fake request so each call stays open for a few macrotasks; records the most open at once. */
function tracked(request) {
  const seen = { now: 0, peak: 0 };
  const wrapped = async (r) => {
    seen.peak = Math.max(seen.peak, ++seen.now);
    try {
      // Uneven delays, so calls finish out of order.
      for (let i = 0; i <= r.path.length % 3; i++) await new Promise((done) => setImmediate(done));
      return await request(r);
    } finally {
      seen.now--;
    }
  };
  return { seen, request: wrapped };
}

test("at most MAX_IN_FLIGHT calls run at once, and the bundle is the same", async () => {
  assert.equal(MAX_IN_FLIGHT, 4);
  const fake = fakeNotion(wideRoutes());
  const { seen, request } = tracked(fake.request);
  const b = await buildBundle("readme", wideArgs, request);
  assert.equal(seen.peak, MAX_IN_FLIGHT);
  assert.equal(fake.calls.length, 10);
  const expected = {
    errors: [],
    readme: { id: "readme", markdown: WIDE_MD },
    activity_log_fields: compactFields(AL_DS),
    preferences: { scope: "Team A", rows: [{ Preference: "Be brief", Strength: "Guardrail", Scope: ["Whole workspace"] }] },
    schemas: Object.fromEntries(Object.entries(EXTRA).map(([n, id]) => [n, compactFields(extraDs(id))])),
    guides: Object.fromEntries(Object.entries(GUIDES).map(([n, id]) => [n, { id, markdown: `# ${n}` }])),
  };
  assert.deepEqual(b, expected);
  // Compared as JSON too: key order (sections, names) is part of the output.
  assert.equal(JSON.stringify(b), JSON.stringify(expected));
});

test("failed calls give their slot back and stay isolated to their section", async () => {
  const gone = () => {
    throw new Error("Notion API 404 object_not_found: gone");
  };
  const failing = Object.fromEntries([AL_ID, ...Object.values(EXTRA)].map((id) => [`GET /v1/data_sources/${id}`, gone]));
  const { seen, request } = tracked(fakeNotion(wideRoutes(failing)).request);
  const b = await buildBundle("readme", wideArgs, request);
  assert.ok(seen.peak <= MAX_IN_FLIGHT);
  assert.deepEqual(b.errors.map((e) => e.section).sort(), ["activity_log_fields", "schemas.Notes", "schemas.Projects", "schemas.Tasks"]);
  assert.equal(b.preferences.rows.length, 1);
  assert.deepEqual(
    Object.values(b.guides).map((g) => g.markdown),
    ["# Tool Guide", "# Long Guide A", "# Long Guide B"],
  );
});

test("the stale-cache schema retry succeeds under the limiter", async () => {
  const stale = withOptions("Scope", "multi_select", ["Whole workspace"]);
  const fake = fakeNotion(wideRoutes({ [`GET /v1/data_sources/${PREFS_ID}`]: (r) => (r.noCache ? PREFS_DS : stale) }));
  const { seen, request } = tracked(fake.request);
  const b = await buildBundle("readme", wideArgs, request);
  assert.deepEqual(b.errors, []);
  assert.equal(b.preferences.scope, "Team A");
  assert.equal(schemaGets(fake.calls, PREFS_ID).length, 2);
  assert.ok(seen.peak <= MAX_IN_FLIGHT);
});

const queryRoute = `POST /v1/data_sources/${PREFS_ID}/query`;
const rowPage = (name, next) => ({
  object: "list",
  results: [page(name, "Default", ["Whole workspace"])],
  has_more: next !== null,
  next_cursor: next,
});

test("a repeated cursor stops the walk, keeps the rows and says so", async () => {
  let n = 0;
  const { request } = fakeNotion({
    [queryRoute]: () => {
      if (++n > 5) throw new Error("the walk did not stop");
      return rowPage(`Row ${n}`, "same");
    },
  });
  const b = await buildBundle("readme", {}, request);
  assert.equal(n, 2);
  assert.deepEqual(
    b.preferences.rows.map((r) => r.Preference),
    ["Row 1", "Row 2"],
  );
  assert.deepEqual(b.errors, [
    { section: "preferences", message: "Preferences paging stopped: Notion repeated a cursor after reading 2 rows; returned the 2 rows read" },
  ]);
  // A reply under the cap is untouched by fitBundle, so the message stays true.
  assert.deepEqual(fitBundle(b).errors, b.errors);
});

test("endless pages stop at MAX_PREFERENCE_PAGES and the errors entry says so", async () => {
  assert.equal(MAX_PREFERENCE_PAGES, 20);
  let n = 0;
  const { request } = fakeNotion({
    [queryRoute]: () => {
      if (++n > 50) throw new Error("the walk did not stop");
      return rowPage(`Row ${n}`, `c${n}`);
    },
  });
  const b = await buildBundle("readme", {}, request);
  assert.equal(n, 20);
  assert.equal(b.preferences.rows.length, 20);
  assert.deepEqual(b.errors, [
    { section: "preferences", message: "Preferences paging stopped: reached the 20-page cap after reading 20 rows; returned the 20 rows read" },
  ]);
});

const fullPage = (n, next) => ({
  object: "list",
  results: Array.from({ length: 100 }, (_, i) => page(`Preference ${n}.${i} ${"x".repeat(40)}`, "Default", ["Whole workspace"])),
  has_more: next !== null,
  next_cursor: next,
});

test("capped rows too long for any reply: the paging entry says they were left out", async () => {
  let n = 0;
  const { request } = fakeNotion({ [queryRoute]: () => (++n, fullPage(n, `c${n}`)) });
  const out = fitBundle(await buildBundle("readme", {}, request));
  assert.equal(n, 20);
  assert.equal(out.preferences, null);
  assert.equal(Object.keys(out)[0], "errors");
  assert.equal(
    out.errors[0].message,
    "Preferences paging stopped: reached the 20-page cap after reading 2,000 rows; the rows were left out because the reply was over its size cap",
  );
  assert.equal(out.errors[1].section, "preferences");
  assert.match(out.errors[1].message, /too long for one reply/);
  assert.equal(out.errors.length, 2);
});

test("capped rows moved to pending: the paging entry says they weren't in this reply", async () => {
  // 200 long rows: the section fits a reply on its own, but not alongside the rest.
  let n = 0;
  const { request } = fakeNotion({ [queryRoute]: () => (++n, fullPage(n, "same")) });
  const b = await buildBundle("readme", { scope: "Team A" }, request);
  const out = fitBundle(b, "Team A", undefined, JSON.stringify(b).length - 1);
  assert.ok(!("preferences" in out));
  assert.deepEqual(out.pending, { sections: ["preferences"], scope: "Team A" });
  assert.deepEqual(out.errors, [
    {
      section: "preferences",
      message:
        "Preferences paging stopped: Notion repeated a cursor after reading 200 rows; the rows were left out of this reply to keep it under its size cap (the call in pending returns them)",
    },
  ]);
});

// Codex's reproduction: Preferences alone fits the cap, but not with the README notes and the
// paging entry, and both come back on every replay. Pending would repeat itself forever.
const blockId = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const unrenderedReadme = (count) => ({
  "GET /v1/pages/readme/markdown": {
    object: "page_markdown",
    markdown: README_MD,
    truncated: false,
    unknown_block_ids: Array.from({ length: count }, (_, i) => blockId(i)),
  },
});

test("Preferences that can't fit beside the warnings that recur get the direct-query fallback, not pending", async () => {
  let n = 0;
  const { request } = fakeNotion({ ...unrenderedReadme(26), [queryRoute]: () => (++n, fullPage(n, "same")) });
  const args = { sections: ["preferences"], scope: "Team A" };
  const b = await buildBundle("readme", args, request);
  assert.equal(b.preferences.rows.length, 200);
  const budget = JSON.stringify(b).length - 1;
  // Precondition: the section alone passes the per-item check.
  assert.ok(JSON.stringify(b.preferences).length + 1_000 <= budget);
  const out = fitBundle(b, args.scope, undefined, budget);
  assert.ok(JSON.stringify(out).length <= budget);
  assert.ok(!("pending" in out), "no pending: the replay would be identical");
  assert.equal(out.preferences, null);
  const prefsErrors = out.errors.filter((e) => e.section === "preferences");
  assert.equal(
    prefsErrors[0].message,
    "Preferences paging stopped: Notion repeated a cursor after reading 200 rows; the rows were left out because the reply was over its size cap",
  );
  assert.match(prefsErrors[1].message, /Read it with notion_request on the Preferences store \(POST \/v1\/data_sources\/\{id\}\/query\)/);
  assert.equal(out.errors.filter((e) => e.section === "readme").length, 1, "the README note is still reported");
});

test("following pending never returns the same pending", async () => {
  // Every core section asked for, with the recurring README note and paging entry: each reply
  // either returns something new or gives up; it never hands back the arguments it was called with.
  for (const blocks of [0, 26, 60]) {
    let n = 0;
    const { request } = fakeNotion({ ...unrenderedReadme(blocks), [queryRoute]: () => (++n, fullPage(n, "same")) });
    const first = await buildBundle("readme", { scope: "Team A" }, request);
    const budget = JSON.stringify(first.preferences).length + 1_100;
    let args = { scope: "Team A" };
    for (let round = 0; ; round++) {
      assert.ok(round < 5, `blocks=${blocks}: pending did not converge`);
      n = 0;
      const out = fitBundle(await buildBundle("readme", args, request), args.scope, undefined, budget);
      assert.ok(JSON.stringify(out).length <= budget);
      if (!out.pending) break;
      assert.notDeepEqual(out.pending, args);
      args = out.pending;
    }
  }
});

test("a walk that ends on the last allowed page reports nothing", async () => {
  let n = 0;
  const { request } = fakeNotion({
    [queryRoute]: () => (++n, rowPage(`Row ${n}`, n < MAX_PREFERENCE_PAGES ? `c${n}` : null)),
  });
  const b = await buildBundle("readme", {}, request);
  assert.equal(b.preferences.rows.length, MAX_PREFERENCE_PAGES);
  assert.deepEqual(b.errors, []);
});

test("a failed preferences section does not also claim to return rows", async () => {
  const { request } = fakeNotion({ [queryRoute]: () => rowPage("Row", "same") });
  const b = await buildBundle("readme", { scope: "Nope" }, request);
  assert.equal(b.preferences, null);
  assert.equal(b.errors.length, 1);
  assert.match(b.errors[0].message, /Unknown scope/);
});

test("fitBundle: a reply of nulls and fallbacks still fits the cap", () => {
  const b = { ...core(), errors: [{ section: "readme", message: x(4700) }], guides: { A: guide(2000) } };
  const out = fitBundle(b, undefined, undefined, BUDGET);
  assert.ok(fits(out), `reply is ${JSON.stringify(out).length} chars`);
  assert.ok(out.errors.some((e) => e.message.endsWith("…")));
});

test("fitBundle: a pending that asks for fewer items than the call is kept", () => {
  // A falls back because its own warning recurs beside it; that fallback leaves no room for B now.
  const b = { errors: [{ section: "guides.A", message: x(2600) }], guides: { A: guide(2500), B: guide(2300) } };
  const out = fitBundle(b, undefined, undefined, BUDGET);
  assert.equal(out.guides.A, null);
  assert.deepEqual(out.pending, { sections: [], guides: ["B"] });
  const rest = fitBundle({ errors: [], guides: { B: guide(2300) } }, undefined, undefined, BUDGET);
  assert.equal(rest.guides.B.markdown.length, 2300);
});

test("fitBundle: a README fallback added while fitting doesn't count as a recurring warning", () => {
  // The README notes (950 chars) recur; the README's own size fallback is added only now.
  const b = { ...core(), errors: [{ section: "readme", message: x(950) }], readme: { id: "r", markdown: x(6000) }, guides: { A: guide(3900) } };
  const out = fitBundle(b, undefined, undefined, BUDGET);
  assert.equal(out.readme.markdown, null);
  assert.ok(out.guides?.A === undefined || out.guides.A !== null, "A is returned or pending, not given up");
});

test("fitBundle: shortening messages stops when it can't shrink the reply", () => {
  const name = x(5200);
  const b = { errors: [{ section: "readme", message: x(41) }], guides: { [name]: guide(10) } };
  const out = fitBundle(b, undefined, undefined, BUDGET);
  assert.ok(Array.isArray(out.errors));
});
