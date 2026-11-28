// Run with: npm test
// Row queries default to format "values"; everything else to compact. Compact replaces a
// Notion-hosted file's signed link with a marker.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FILE_MARKER, compactNotion } from "../src/compact.ts";
import { fetchFitted } from "../src/paging.ts";
import { effectiveFormat, fitKey, shape } from "../src/shape.ts";
import { MAX_TEXT } from "../src/text.ts";

const rt = (s) => [{ type: "text", text: { content: s }, plain_text: s }];
const page = (i, width = 10, props = 1) => ({
  object: "page",
  id: `p${i}`,
  url: `https://www.notion.so/p${i}`,
  created_time: "2026-01-01T00:00:00.000Z",
  last_edited_time: "2026-01-02T00:00:00.000Z",
  in_trash: false,
  properties: Object.fromEntries(
    Array.from({ length: props }, (_, k) => [`Field ${k}`, { id: `f${k}`, type: "rich_text", rich_text: rt("y".repeat(width)) }]),
  ),
});
const list = (rows, more = false) => ({ object: "list", results: rows, has_more: more, next_cursor: more ? "c" : null, type: "page_or_data_source", page_or_data_source: {} });

// --- default format -------------------------------------------------------------------------

test("a data source query defaults to values", () => {
  assert.equal(effectiveFormat("POST", "/v1/data_sources/ds1/query"), "values");
  assert.equal(effectiveFormat("POST", "/v1/data_sources/ds1/query?filter_properties=abc"), "values");
  const out = shape("POST", "/v1/data_sources/ds1/query", list([page(1)]));
  assert.deepEqual(out.results[0], { id: "p1", url: "https://www.notion.so/p1", last_edited_time: "2026-01-02T00:00:00.000Z", props: { "Field 0": "yyyyyyyyyy" } });
});

test("a database query defaults to values", () => {
  assert.equal(effectiveFormat("POST", "/v1/databases/db1/query"), "values");
  assert.ok(shape("POST", "/v1/databases/db1/query/", list([page(1)])).results[0].props);
});

test("an explicit compact on a query keeps the page objects", () => {
  assert.equal(effectiveFormat("POST", "/v1/data_sources/ds1/query", "compact"), "compact");
  const row = shape("POST", "/v1/data_sources/ds1/query", list([page(1)]), "compact").results[0];
  assert.equal(row.object, "page");
  assert.equal(row.properties["Field 0"].rich_text, "yyyyyyyyyy");
});

test("an explicit raw on a query returns Notion's JSON", () => {
  const data = list([page(1)]);
  assert.equal(shape("POST", "/v1/data_sources/ds1/query", data, "raw"), data);
});

test("search stays compact by default", () => {
  assert.equal(effectiveFormat("POST", "/v1/search"), "compact");
  assert.equal(shape("POST", "/v1/search", list([page(1)])).results[0].object, "page");
});

test("a page read and a write stay compact by default", () => {
  assert.equal(effectiveFormat("GET", "/v1/pages/p1"), "compact");
  assert.equal(effectiveFormat("PATCH", "/v1/pages/p1"), "compact");
  assert.equal(effectiveFormat("POST", "/v1/pages"), "compact");
  // A GET on a query path is not a row query.
  assert.equal(effectiveFormat("GET", "/v1/data_sources/ds1/query"), "compact");
  assert.equal(shape("GET", "/v1/pages/p1", page(1)).object, "page");
  assert.equal(shape("PATCH", "/v1/pages/p1", page(1)).object, "page");
});

test("the fitHints key uses the effective format", () => {
  const q = "/v1/data_sources/ds1/query";
  assert.equal(fitKey("POST", q), `POST ${q} values`);
  assert.equal(fitKey("POST", q, undefined), fitKey("POST", q, "values"));
  assert.notEqual(fitKey("POST", q), fitKey("POST", q, "compact"));
  assert.equal(fitKey("POST", "/v1/search"), "POST /v1/search compact");
  assert.equal(fitKey("POST", `${q}?x=1`, undefined, ["b1"]), `POST ${q} values b1`);
});

test("an over-cap default query is re-fetched with a page_size computed from values rows", async () => {
  const path = "/v1/data_sources/ds1/query";
  const fake = () => {
    const calls = [];
    const fetchPage = async (n) => {
      calls.push(n);
      const size = n ?? 100;
      return list(Array.from({ length: size }, (_, i) => page(i, 30, 10)), true);
    };
    return { fetchPage, calls };
  };
  const first = await fake().fetchPage();
  const valuesLen = JSON.stringify(shape("POST", path, first)).length;
  const compactLen = JSON.stringify(shape("POST", path, first, "compact")).length;
  assert.ok(valuesLen > MAX_TEXT && compactLen > valuesLen);

  const v = fake();
  const out = await fetchFitted(v.fetchPage, (d) => shape("POST", path, d));
  const expected = Math.floor(((100 * (MAX_TEXT - 500)) / valuesLen) * 0.9);
  assert.deepEqual(v.calls, [undefined, expected]);
  assert.equal(out.reissued, expected);
  assert.ok(out.value.results[0].props);
  assert.ok(JSON.stringify(out.value).length <= MAX_TEXT);

  const c = fake();
  const old = await fetchFitted(c.fetchPage, (d) => shape("POST", path, d, "compact"));
  assert.ok(out.reissued > old.reissued, `values fits more rows: ${out.reissued} vs ${old.reissued}`);
});

// --- file-link marker -------------------------------------------------------------------------

const hosted = (extra = {}) => ({ type: "file", file: { url: "https://prod-files-secure.s3.us-west-2.amazonaws.com/x.png?X-Amz-Signature=abc", expiry_time: "2026-11-28T12:00:00.000Z" }, ...extra });
const external = { type: "external", external: { url: "https://example.com/a.png" } };
const upload = { type: "file_upload", file_upload: { id: "fu1" } };

test("a page icon and cover get the marker", () => {
  const out = compactNotion({ object: "page", id: "p1", icon: hosted(), cover: hosted() });
  assert.deepEqual(out.icon, { type: "file", file: FILE_MARKER });
  assert.deepEqual(out.cover, { type: "file", file: FILE_MARKER });
});

test("a files property item keeps its name", () => {
  const prop = { id: "f", type: "files", files: [hosted({ name: "report.pdf" }), { name: "logo", ...external }] };
  const out = compactNotion({ object: "page", properties: { Files: prop } });
  assert.deepEqual(out.properties.Files.files, [{ type: "file", file: FILE_MARKER, name: "report.pdf" }, { name: "logo", ...external }]);
});

test("an image block keeps its caption", () => {
  const block = { object: "block", id: "b1", type: "image", image: hosted({ caption: rt("A chart") }) };
  assert.deepEqual(compactNotion(block).image, { type: "file", file: FILE_MARKER, caption: "A chart" });
});

test("a file block keeps name and caption", () => {
  const block = { object: "block", type: "file", file: hosted({ name: "deck.pdf", caption: [] }) };
  assert.deepEqual(compactNotion(block).file, { type: "file", file: FILE_MARKER, name: "deck.pdf", caption: "" });
});

test("external and file_upload objects are unchanged", () => {
  assert.deepEqual(compactNotion({ icon: external }).icon, external);
  assert.deepEqual(compactNotion({ cover: upload }).cover, upload);
  assert.deepEqual(compactNotion({ type: "image", image: { ...external, caption: [] } }).image, { ...external, caption: "" });
});

test("the marker carries no url or expiry_time", () => {
  const s = JSON.stringify(compactNotion({ icon: hosted() }));
  assert.doesNotMatch(s, /"url"|"expiry_time"|X-Amz|https?:/);
  assert.doesNotMatch(FILE_MARKER, /https?:/);
});

test("raw keeps the url", () => {
  const data = { object: "page", id: "p1", icon: hosted(), properties: {} };
  assert.equal(shape("GET", "/v1/pages/p1", data, "raw").icon.file.url, hosted().file.url);
  assert.equal(shape("GET", "/v1/pages/p1", data).icon.file, FILE_MARKER);
});

test("page Markdown is left alone", () => {
  const md = "![x](https://prod-files-secure.s3.us-west-2.amazonaws.com/x.png?X-Amz-Signature=abc)";
  assert.equal(shape("GET", "/v1/pages/p1/markdown", { object: "page_markdown", markdown: md }), md);
});
