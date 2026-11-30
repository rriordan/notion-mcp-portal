// Run with: npm test
// Agents paste Notion links where an id goes, and Notion answers 400/404. normaliseIds turns
// them into dashed ids before the request is classified, cached or sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { normaliseIds } from "../src/ids.ts";
import { effectiveFormat, isReplayable } from "../src/shape.ts";

const HEX = "3fa1a413a9ab811492ccd378f1be8d27";
const ID = "3fa1a413-a9ab-8114-92cc-d378f1be8d27";
const HEX2 = "1111111122223333444455556666aaaa";
const ID2 = "11111111-2222-3333-4444-55556666aaaa";
const VIEW = "99999999999999999999999999999999";

const pathOf = (path, method = "GET") => normaliseIds({ method, path }).path;

test("an app.notion.com link with a title slug becomes the dashed id", () => {
  assert.equal(pathOf(`/v1/pages/https://app.notion.com/p/My-Page-Title-${HEX}`), `/v1/pages/${ID}`);
  assert.equal(pathOf(`/v1/pages/https://app.notion.com/p/${HEX}`), `/v1/pages/${ID}`);
});

test("a www.notion.so workspace link is accepted, on either scheme, and the id is lowercased", () => {
  assert.equal(pathOf(`/v1/pages/https://www.notion.so/workspace/Title-${HEX}`), `/v1/pages/${ID}`);
  assert.equal(pathOf(`/v1/pages/http://notion.so/Title-${HEX.toUpperCase()}`), `/v1/pages/${ID}`);
});

test("a peek link uses the p parameter, not the page behind it", () => {
  assert.equal(pathOf(`/v1/pages/https://www.notion.so/workspace/Db-${HEX}?v=${VIEW}&p=${HEX2}&pm=s`), `/v1/pages/${ID2}`);
  assert.equal(pathOf(`/v1/pages/https://www.notion.so/workspace?p=${HEX2}`), `/v1/pages/${ID2}`);
});

test("a database link ignores the view id in ?v=", () => {
  assert.equal(pathOf(`/v1/databases/https://www.notion.so/workspace/${HEX}?v=${VIEW}`), `/v1/databases/${ID}`);
});

test("a block link's #fragment wins under /v1/blocks/, with the path continuing after it", () => {
  const link = `https://www.notion.so/workspace/Title-${HEX}?pvs=4#${HEX2}`;
  assert.equal(pathOf(`/v1/blocks/${link}/children`), `/v1/blocks/${ID2}/children`);
  assert.equal(pathOf(`/v1/blocks/${link}`), `/v1/blocks/${ID2}`);
  // The fragment also beats p, which names the page the block is shown in.
  assert.equal(pathOf(`/v1/blocks/https://www.notion.so/ws/Db-${VIEW}?p=${HEX}#${HEX2}`), `/v1/blocks/${ID2}`);
});

test("outside /v1/blocks/ a #fragment is dropped", () => {
  assert.equal(pathOf(`/v1/pages/https://www.notion.so/Title-${HEX}#${HEX2}`), `/v1/pages/${ID}`);
});

test("a link in the middle of a path keeps what follows it", () => {
  const link = `https://app.notion.com/p/Title-${HEX}`;
  assert.equal(pathOf(`/v1/blocks/${link}/children`), `/v1/blocks/${ID}/children`);
  assert.equal(pathOf(`/v1/pages/${link}/properties/abc%3D`), `/v1/pages/${ID}/properties/abc%3D`);
  assert.equal(pathOf(`/v1/pages/${link}/markdown`), `/v1/pages/${ID}/markdown`);
  assert.equal(pathOf(`/v1/pages/${link}/`), `/v1/pages/${ID}/`);
});

const ambiguous = /this Notion link's query makes the path ambiguous; pass the bare id, or drop the link's \?query/;

test("a link followed by /query is a row query once normalised", () => {
  const path = pathOf(`/v1/data_sources/https://www.notion.so/ws/${HEX}/query`, "POST");
  assert.equal(path, `/v1/data_sources/${ID}/query`);
  assert.equal(isReplayable("POST", path), true);
  assert.equal(effectiveFormat("POST", path), "values");
});

test("a link with a ?query followed by more path is refused, not guessed", () => {
  // The link's query may hold a "/", so /query and /children could belong to it.
  assert.throws(() => pathOf(`/v1/data_sources/https://www.notion.so/ws/${HEX}?v=${VIEW}/query`, "POST"), ambiguous);
  assert.throws(() => pathOf(`/v1/blocks/https://app.notion.com/p/${HEX}?pvs=4/children?page_size=5`), ambiguous);
});

test("the request's own query string after a continued path is kept", () => {
  assert.equal(
    pathOf(`/v1/blocks/https://app.notion.com/p/${HEX}/children?page_size=5`),
    `/v1/blocks/${ID}/children?page_size=5`,
  );
});

test("a block link whose query holds '/children' before the #block id is refused, not read as the page's children", () => {
  const link = `https://www.notion.so/ws/Page-${HEX}?utm_campaign=team/children#${HEX2}`;
  assert.throws(() => pathOf(`/v1/blocks/${link}`), ambiguous);
});

test("a path link whose query has no '/' still works", () => {
  assert.equal(pathOf(`/v1/pages/https://www.notion.so/Title-${HEX}?pvs=4`), `/v1/pages/${ID}`);
  assert.equal(pathOf(`/v1/databases/https://www.notion.so/ws/${HEX}?v=x#frag`), `/v1/databases/${ID}`);
});

test("a link's query after a trailing slash doesn't reach the request", () => {
  assert.equal(pathOf(`/v1/pages/https://www.notion.so/Title-${HEX}/?pvs=4#${HEX2}`), `/v1/pages/${ID}`);
});

test("a link ending in a dashed id is accepted, alone or after the title slug", () => {
  assert.equal(pathOf(`/v1/pages/https://www.notion.so/Title-${ID}`), `/v1/pages/${ID}`);
  assert.equal(pathOf(`/v1/pages/https://app.notion.com/p/${ID.toUpperCase()}`), `/v1/pages/${ID}`);
  assert.equal(pathOf(`/v1/blocks/https://www.notion.so/Title-${ID}/children`), `/v1/blocks/${ID}/children`);
});

test("a dashed #fragment targets the block, not the page holding it", () => {
  assert.equal(pathOf(`/v1/blocks/https://www.notion.so/Title-${HEX}#${ID2}/children`), `/v1/blocks/${ID2}/children`);
  const body = { block_id: `https://www.notion.so/Title-${HEX}#${ID2}` };
  assert.deepEqual(normaliseIds({ method: "POST", path: "/v1/comments", body }).body, { block_id: ID2 });
});

test("a path link whose query contains '/' is refused as ambiguous", () => {
  assert.throws(() => pathOf(`/v1/pages/https://www.notion.so/Db-${HEX}?utm_campaign=team/docs&p=${HEX2}`), ambiguous);
  assert.throws(() => pathOf(`/v1/blocks/https://www.notion.so/Db-${HEX}?a=b/c=d/children`), ambiguous);
});

test("a body link's query may contain '/' and is parsed whole", () => {
  const body = { parent: { page_id: `https://www.notion.so/Db-${HEX}?utm_campaign=team/docs&p=${HEX2}` } };
  assert.deepEqual(normaliseIds({ method: "POST", path: "/v1/pages", body }).body, { parent: { page_id: ID2 } });
});

test("two links in one path are both replaced", () => {
  assert.equal(
    pathOf(`/v1/pages/https://app.notion.com/p/${HEX}/properties/https://app.notion.com/p/${HEX2}`),
    `/v1/pages/${ID}/properties/${ID2}`,
  );
});

test("a link in parent.page_id is replaced, leaving the rest of the body alone", () => {
  const body = { parent: { page_id: `https://app.notion.com/p/Title-${HEX}` }, properties: { title: [] } };
  const out = normaliseIds({ method: "POST", path: "/v1/pages", body });
  assert.deepEqual(out.body, { parent: { page_id: ID }, properties: { title: [] } });
  assert.equal(body.parent.page_id, `https://app.notion.com/p/Title-${HEX}`); // input not mutated
});

test("all id keys are replaced at any depth, and block_id takes the #fragment", () => {
  const link = `https://www.notion.so/Title-${HEX}#${HEX2}`;
  const body = { a: [{ b: { page_id: link, database_id: link, data_source_id: link, block_id: link } }] };
  assert.deepEqual(normaliseIds({ method: "POST", path: "/v1/comments", body }).body, {
    a: [{ b: { page_id: ID, database_id: ID, data_source_id: ID, block_id: ID2 } }],
  });
});

test("a link under any other body key is left alone", () => {
  const body = { url: `https://www.notion.so/Title-${HEX}`, query: `https://www.notion.so/Title-${HEX}` };
  const req = { method: "POST", path: "/v1/search", body };
  assert.equal(normaliseIds(req), req);
});

test("a *.notion.site link is accepted", () => {
  assert.equal(pathOf(`/v1/pages/https://acme.notion.site/Title-${HEX}`), `/v1/pages/${ID}`);
  assert.equal(pathOf(`/v1/pages/https://notion.site/${HEX}`), `/v1/pages/${ID}`);
});

test("a non-Notion URL is left untouched", () => {
  for (const url of [
    `https://example.com/Title-${HEX}`,
    `https://notion.so.example.com/${HEX}`,
    `https://evilnotion.site/${HEX}`,
    `https://www.notion.so@example.com/${HEX}`,
    `https://example.com/https://www.notion.so/${HEX}`,
  ]) {
    const req = { method: "POST", path: `/v1/pages/${url}`, body: { page_id: url } };
    assert.equal(normaliseIds(req), req, url);
  }
});

test("a link inside the request's own query string is left alone", () => {
  const req = { method: "GET", path: `/v1/comments?block_id=https://www.notion.so/${HEX}` };
  assert.equal(normaliseIds(req), req);
});

test("raw dashed and undashed ids pass unchanged", () => {
  for (const id of [ID, HEX]) {
    const req = { method: "POST", path: `/v1/blocks/${id}/children`, body: { parent: { page_id: id } } };
    assert.equal(normaliseIds(req), req);
  }
  const bare = { method: "GET", path: "/v1/users" };
  assert.equal(normaliseIds(bare), bare);
});

test("a Notion link without a page id is rejected with a clear message", () => {
  const bad = /looks like a Notion link but has no page id/;
  assert.throws(() => pathOf("/v1/pages/https://www.notion.so/workspace/Just-A-Title"), bad);
  assert.throws(() => pathOf("/v1/blocks/https://www.notion.so/workspace/children"), bad);
  assert.throws(() => pathOf(`/v1/pages/https://www.notion.so/Title-${HEX}0`), bad);
  assert.throws(() => normaliseIds({ path: "/v1/pages", body: { parent: { page_id: "https://app.notion.com/p/" } } }), bad);
  // A peek link whose p isn't an id must not fall back to the page behind the peek.
  assert.throws(() => pathOf(`/v1/pages/https://www.notion.so/Db-${HEX}?p=nope`), bad);
});

test("a block link whose #fragment isn't an id is refused, not sent to the page", () => {
  const short = HEX2.slice(0, 31);
  assert.throws(() => pathOf(`/v1/blocks/https://www.notion.so/Page-${HEX}#${short}`, "DELETE"), /#fragment isn't a block id/);
  assert.throws(() => normaliseIds({ method: "POST", path: "/v1/comments", body: { block_id: `https://www.notion.so/Page-${HEX}#x` } }), /#fragment/);
  // A page target ignores the fragment.
  assert.equal(pathOf(`/v1/pages/https://www.notion.so/Page-${HEX}#${short}`), `/v1/pages/${ID}`);
});

test("a workspace slug that ends in an id is skipped for the page segment after it", () => {
  assert.equal(pathOf(`/v1/blocks/https://www.notion.so/team-${HEX2}/Page-${HEX}/children`), `/v1/blocks/${ID}/children`);
});

test("a non-Notion URL in the path passes through even with a slash in its query", () => {
  assert.equal(pathOf("/v1/pages/https://example.com/?utm=team/docs"), "/v1/pages/https://example.com/?utm=team/docs");
});

test("a fragment that runs into a ?query, or an API parameter in a link's query, is refused", () => {
  assert.throws(() => pathOf(`/v1/blocks/https://www.notion.so/Page-${HEX}#${HEX2}?section=summary`, "DELETE"), /#fragment runs into a \?query/);
  assert.throws(() => pathOf(`/v1/pages/https://www.notion.so/Page-${HEX}?filter_properties=title`), /API parameter/);
  assert.equal(pathOf(`/v1/pages/https://www.notion.so/Page-${HEX}?pvs=4`), `/v1/pages/${ID}`);
});

test("metadata values are left as the caller sent them", () => {
  const link = `https://www.notion.so/Page-${HEX}`;
  const req = { method: "POST", path: "/v1/sessions", body: { metadata: { page_id: link, block_id: "https://www.notion.so/no-id" } } };
  assert.equal(normaliseIds(req), req);
});
