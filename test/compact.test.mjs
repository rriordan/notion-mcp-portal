// Run with: npm test
// compactNotion trims Notion's response bloat while keeping every value a model needs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { compactNotion, withHint } from "../src/compact.ts";

const richText = (content, href = null) => ({
  type: "text",
  text: { content, link: href ? { url: href } : null },
  annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" },
  plain_text: content,
  href,
});

const page = {
  object: "page",
  id: "p1",
  created_by: { object: "user", id: "u1" },
  cover: null,
  icon: null,
  in_trash: false,
  is_archived: false,
  is_locked: false,
  public_url: null,
  url: "https://www.notion.so/p1",
  parent: { type: "data_source_id", data_source_id: "ds1" },
  properties: {
    Name: { id: "title", type: "title", title: [richText("Hello "), richText("world", "https://x.y")] },
    Status: { id: "a%3Fb", type: "select", select: { id: "s1", name: "To Process", color: "yellow" } },
    Tags: { id: "c", type: "multi_select", multi_select: [{ id: "t1", name: "AI", color: "red" }] },
    Done: { id: "d", type: "checkbox", checkbox: false },
    Due: { id: "e", type: "date", date: null },
    Links: { id: "f", type: "relation", relation: [], has_more: false },
    Owner: { id: "g", type: "people", people: [{ object: "user", id: "u2" }] },
  },
  request_id: "r1",
};

test("a page keeps its values and loses the bloat", () => {
  assert.deepEqual(compactNotion(page), {
    object: "page",
    id: "p1",
    created_by: "u1",
    url: "https://www.notion.so/p1",
    parent: { type: "data_source_id", data_source_id: "ds1" },
    properties: {
      Name: { type: "title", title: "Hello [world](https://x.y)" },
      Status: { type: "select", select: "To Process" },
      Tags: { type: "multi_select", multi_select: ["AI"] },
      Done: { type: "checkbox", checkbox: false },
      Due: { type: "date" },
      Links: { type: "relation", relation: [], has_more: false },
      Owner: { type: "people", people: ["u2"] },
    },
  });
});

test("true flags are kept", () => {
  assert.equal(compactNotion({ in_trash: true }).in_trash, true);
});

test("an empty rich-text array becomes an empty string", () => {
  assert.deepEqual(compactNotion({ type: "rich_text", rich_text: [] }), { type: "rich_text", rich_text: "" });
});

const code = (content, href = null) => {
  const span = richText(content, href);
  span.annotations = { ...span.annotations, code: true, bold: true };
  return span;
};
const rt = (...spans) => compactNotion({ type: "rich_text", rich_text: spans }).rich_text;

test("a code span keeps its backticks; other annotations are dropped", () => {
  assert.equal(rt(code("npm test")), "`npm test`");
});

test("a linked code span becomes [`text`](url)", () => {
  assert.equal(rt(code("x.ts", "https://x.y")), "[`x.ts`](https://x.y)");
});

test("plain text is unchanged", () => {
  assert.equal(rt(richText("just words")), "just words");
});

test("mixed plain and code spans keep their order, and adjacent code spans join into one", () => {
  assert.equal(rt(richText("Run "), code("a"), code("b"), richText(" now")), "Run `ab` now");
  assert.equal(rt(code("a", "https://x.y"), code("b", "https://x.y")), "[`ab`](https://x.y)");
  assert.equal(rt(code("a", "https://x.y"), code("b", "https://z.y")), "[`a`](https://x.y)[`b`](https://z.y)");
  assert.equal(rt(code("a"), code("b", "https://x.y")), "`a`[`b`](https://x.y)");
});

test("a code span that starts and ends with a space keeps both spaces", () => {
  assert.equal(rt(code(" x ")), "`  x  `");
  assert.equal(rt(code("  ")), "`  `");
  assert.equal(rt(code(" x")), "` x`");
});

test("a code span containing a backtick gets a longer fence with spaces", () => {
  assert.equal(rt(code("a`b")), "`` a`b ``");
  assert.equal(rt(code("x``y")), "``` x``y ```");
});

test("equations and mentions keep their plain text even when marked code", () => {
  const eq = { type: "equation", equation: { expression: "E=mc^2" }, annotations: { code: true }, plain_text: "E=mc^2", href: null };
  const mention = { type: "mention", mention: { type: "user" }, annotations: { code: true }, plain_text: "@Ann", href: null };
  assert.equal(rt(eq, mention), "E=mc^2@Ann");
});

test("lists and scalars pass through", () => {
  assert.deepEqual(compactNotion({ object: "list", results: [page], has_more: false }).results[0].created_by, "u1");
  assert.equal(compactNotion("text"), "text");
});

test("reading block children adds a hint toward the Markdown endpoint", () => {
  const out = withHint("GET", "/v1/blocks/abc/children", { object: "list", results: [] });
  assert.match(out.hint, /GET \/v1\/pages\/abc\/markdown/);
  assert.deepEqual(withHint("GET", "/v1/pages/abc", { id: "abc" }), { id: "abc" });
  assert.deepEqual(withHint("PATCH", "/v1/blocks/abc/children", { id: "abc" }), { id: "abc" });
});
