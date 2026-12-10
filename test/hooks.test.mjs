// Webhook receiver: verification capture, signature checks, storage, limits, retention.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_BODY, MAX_CANDIDATES, handleHook, purgeOld, signatureMatches } from "../src/hooks.ts";
import { event, memoryStore, sign } from "./fixtures/changes.ts";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const TOKEN = "secret_abc123";
const post = (body, headers = {}, path = "/notion", method = "POST") =>
  new Request(`https://hooks.example.com${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: method === "GET" ? undefined : body });
const signed = async (obj, token = TOKEN) => {
  const body = JSON.stringify(obj);
  return post(body, { "x-notion-signature": await sign(body, token) });
};
const verified = async () => {
  const store = memoryStore();
  assert.equal((await handleHook(post(JSON.stringify({ verification_token: TOKEN })), store, NOW)).status, 200);
  return store;
};
/** A store whose token Robert has confirmed. */
const confirmed = async () => {
  const store = await verified();
  await store.confirm(TOKEN);
  return store;
};

test("signatureMatches: right key, wrong key, tampered body, missing or malformed header", async () => {
  const body = '{"a":1}';
  const header = await sign(body, TOKEN);
  assert.equal(await signatureMatches(body, header, TOKEN), true);
  assert.equal(await signatureMatches(body, header, "other"), false);
  assert.equal(await signatureMatches('{"a":2}', header, TOKEN), false);
  assert.equal(await signatureMatches(body, null, TOKEN), false);
  assert.equal(await signatureMatches(body, "sha256=zz", TOKEN), false);
  assert.equal(await signatureMatches(body, header.replace("sha256=", "md5="), TOKEN), false);
});

test("the unsigned verification post is stored as a candidate; extra fields are refused", async () => {
  const store = await verified();
  assert.deepEqual(await store.tokens(), [{ token: TOKEN, confirmed: false }]);
  const res = await handleHook(post(JSON.stringify({ verification_token: "x", extra: 1 })), store, NOW);
  assert.equal(res.status, 401);
});

test("candidates are capped", async () => {
  const store = memoryStore();
  for (let i = 0; i < MAX_CANDIDATES; i++) {
    assert.equal((await handleHook(post(JSON.stringify({ verification_token: `t${i}` })), store, NOW)).status, 200);
  }
  assert.equal((await handleHook(post(JSON.stringify({ verification_token: "one-more" })), store, NOW)).status, 409);
});

test("only a token Robert confirmed can sign: a planted candidate can't take over", async () => {
  const store = await verified();
  await handleHook(post(JSON.stringify({ verification_token: "planted" })), store, NOW);
  // Before confirmation, even the real token's signature is refused, and so is the planted one's.
  const e = event("e1", "page.content_updated", "p1", "page", "2026-12-10T11:00:00.000Z");
  assert.equal((await handleHook(await signed(e), store, NOW)).status, 401);
  assert.equal((await handleHook(await signed(e, "planted"), store, NOW)).status, 401);
  assert.equal(store.events.length, 0);
  // Robert confirms the one he pasted into Notion (one SQL line); the planted one is dropped.
  await store.confirm(TOKEN);
  assert.equal((await handleHook(await signed(e, "planted"), store, NOW)).status, 401);
  const res = await handleHook(await signed(e), store, NOW);
  assert.equal(res.status, 200);
  assert.deepEqual(await store.tokens(), [{ token: TOKEN, confirmed: true }]);
  assert.deepEqual(store.events, [{ event_id: "e1", type: "page.content_updated", entity_id: "p1", entity_type: "page", ts: "2026-12-10T11:00:00.000Z" }]);
  // Once a token is confirmed, another verification post is refused.
  assert.equal((await handleHook(post(JSON.stringify({ verification_token: "late" })), store, NOW)).status, 401);
});

test("unsigned, wrongly signed and tampered events are refused and store nothing", async () => {
  const store = await confirmed();
  const body = JSON.stringify(event("e1", "page.created", "p1", "page", "2026-12-10T11:00:00Z"));
  assert.equal((await handleHook(post(body), store, NOW)).status, 401);
  assert.equal((await handleHook(post(body, { "x-notion-signature": await sign(body, "wrong") }), store, NOW)).status, 401);
  assert.equal((await handleHook(post(body + " ", { "x-notion-signature": await sign(body, TOKEN) }), store, NOW)).status, 401);
  assert.equal(store.events.length, 0);
});

test("a redelivered event id is stored once", async () => {
  const store = await confirmed();
  const e = event("e1", "page.created", "p1", "page", "2026-12-10T11:00:00Z");
  assert.equal((await handleHook(await signed(e), store, NOW)).status, 200);
  assert.equal((await handleHook(await signed(e), store, NOW)).status, 200);
  assert.equal(store.events.length, 1);
});

test("limits: wrong path or method 404, body over 64 KB 413, bad JSON 400, malformed event 400", async () => {
  const store = await confirmed();
  assert.equal((await handleHook(post("{}", {}, "/other"), store, NOW)).status, 404);
  assert.equal((await handleHook(post("", {}, "/notion", "GET"), store, NOW)).status, 404);
  assert.equal((await handleHook(post("x".repeat(MAX_BODY + 1)), store, NOW)).status, 413);
  const bad = "{not json";
  assert.equal((await handleHook(post(bad, { "x-notion-signature": await sign(bad, TOKEN) }), store, NOW)).status, 400);
  assert.equal((await handleHook(await signed({ id: "e2", type: "page.created" }), store, NOW)).status, 400);
});

test("purgeOld deletes events older than 30 days", async () => {
  const store = memoryStore();
  await store.insertEvent({ event_id: "old", type: "page.created", entity_id: "p", entity_type: "page", ts: "2026-11-01T00:00:00.000Z" });
  await store.insertEvent({ event_id: "new", type: "page.created", entity_id: "p", entity_type: "page", ts: "2026-12-01T00:00:00.000Z" });
  assert.equal(await purgeOld(store, NOW), 1);
  assert.deepEqual(store.events.map((e) => e.event_id), ["new"]);
});
