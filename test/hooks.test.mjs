// Webhook receiver: verification capture, signature checks, storage, limits, retention.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_BODY, MAX_CANDIDATES, handleHook, purgeOld, signatureMatches } from "../src/hooks.ts";
import { event, memoryStore, sign } from "./fixtures/changes.ts";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const TOKEN = "secret_abc123";
const SECRET = "path-secret-123";
const ENV = { HOOK_PATH_SECRET: SECRET };
const post = (body, headers = {}, path = `/notion/${SECRET}`, method = "POST") =>
  new Request(`https://hooks.example.com${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: method === "GET" ? undefined : body });
const signed = async (obj, token = TOKEN) => {
  const body = JSON.stringify(obj);
  return post(body, { "x-notion-signature": await sign(body, token) });
};
const verified = async () => {
  const store = memoryStore();
  assert.equal((await handleHook(ENV, post(JSON.stringify({ verification_token: TOKEN })), store, NOW)).status, 200);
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
  const enc = (t) => new TextEncoder().encode(t);
  assert.equal(await signatureMatches(enc(body), header, TOKEN), true);
  assert.equal(await signatureMatches(enc(body), header, "other"), false);
  assert.equal(await signatureMatches(enc('{"a":2}'), header, TOKEN), false);
  assert.equal(await signatureMatches(enc(body), null, TOKEN), false);
  assert.equal(await signatureMatches(enc(body), "sha256=zz", TOKEN), false);
  assert.equal(await signatureMatches(enc(body), header.replace("sha256=", "md5="), TOKEN), false);
});

test("the unsigned verification post is stored as a candidate; extra fields are refused", async () => {
  const store = await verified();
  assert.deepEqual(await store.tokens(), [{ token: TOKEN, confirmed: false }]);
  const res = await handleHook(ENV, post(JSON.stringify({ verification_token: "x", extra: 1 })), store, NOW);
  assert.equal(res.status, 401);
});

test("candidates are capped", async () => {
  const store = memoryStore();
  for (let i = 0; i < MAX_CANDIDATES; i++) {
    assert.equal((await handleHook(ENV, post(JSON.stringify({ verification_token: `t${i}` })), store, NOW)).status, 200);
  }
  assert.equal((await handleHook(ENV, post(JSON.stringify({ verification_token: "one-more" })), store, NOW)).status, 409);
});

test("Notion's setup call carries an X-Notion-Signature header and is still kept as a candidate", async () => {
  const store = memoryStore();
  const body = JSON.stringify({ verification_token: TOKEN });
  assert.equal((await handleHook(ENV, post(body, { "x-notion-signature": await sign(body, TOKEN) }), store, NOW)).status, 200);
  assert.deepEqual((await store.tokens()).map((t) => t.token), [TOKEN]);
  // A bad header on a non-setup body is still refused.
  assert.equal((await handleHook(ENV, post(JSON.stringify({ type: "x" }), { "x-notion-signature": "nope" }), store, NOW)).status, 401);
});

test("only a token Robert confirmed can sign: a planted candidate can't take over", async () => {
  const store = await verified();
  await handleHook(ENV, post(JSON.stringify({ verification_token: "planted" })), store, NOW);
  // Before confirmation, even the real token's signature is refused, and so is the planted one's.
  const e = event("e1", "page.content_updated", "p1", "page", "2026-12-10T11:00:00.000Z");
  assert.equal((await handleHook(ENV, await signed(e), store, NOW)).status, 401);
  assert.equal((await handleHook(ENV, await signed(e, "planted"), store, NOW)).status, 401);
  assert.equal(store.events.length, 0);
  // Robert confirms the one he pasted into Notion (one SQL line); the planted one is dropped.
  await store.confirm(TOKEN);
  assert.equal((await handleHook(ENV, await signed(e, "planted"), store, NOW)).status, 401);
  const res = await handleHook(ENV, await signed(e), store, NOW);
  assert.equal(res.status, 200);
  assert.deepEqual(await store.tokens(), [{ token: TOKEN, confirmed: true }]);
  assert.deepEqual(store.events, [{ event_id: "e1", type: "page.content_updated", entity_id: "p1", entity_type: "page", ts: "2026-12-10T11:00:00.000Z" }]);
  // Once a token is confirmed, another verification post is refused.
  assert.equal((await handleHook(ENV, post(JSON.stringify({ verification_token: "late" })), store, NOW)).status, 401);
});

test("unsigned, wrongly signed and tampered events are refused and store nothing", async () => {
  const store = await confirmed();
  const body = JSON.stringify(event("e1", "page.created", "p1", "page", "2026-12-10T11:00:00Z"));
  assert.equal((await handleHook(ENV, post(body), store, NOW)).status, 401);
  assert.equal((await handleHook(ENV, post(body, { "x-notion-signature": await sign(body, "wrong") }), store, NOW)).status, 401);
  assert.equal((await handleHook(ENV, post(body + " ", { "x-notion-signature": await sign(body, TOKEN) }), store, NOW)).status, 401);
  assert.equal(store.events.length, 0);
});

test("a redelivered event id is stored once", async () => {
  const store = await confirmed();
  const e = event("e1", "page.created", "p1", "page", "2026-12-10T11:00:00Z");
  assert.equal((await handleHook(ENV, await signed(e), store, NOW)).status, 200);
  assert.equal((await handleHook(ENV, await signed(e), store, NOW)).status, 200);
  assert.equal(store.events.length, 1);
});

test("limits: wrong path or method 404, body over 64 KB 413, bad JSON 400, malformed event 400", async () => {
  const store = await confirmed();
  assert.equal((await handleHook(ENV, post("{}", {}, "/other"), store, NOW)).status, 404);
  assert.equal((await handleHook(ENV, post("{}", {}, "/notion"), store, NOW)).status, 404);
  assert.equal((await handleHook(ENV, post("{}", {}, "/notion/wrong-secret"), store, NOW)).status, 404);
  assert.equal((await handleHook(ENV, post("", {}, `/notion/${SECRET}`, "GET"), store, NOW)).status, 404);
  assert.equal((await handleHook(ENV, post("x".repeat(MAX_BODY + 1)), store, NOW)).status, 413);
  const bad = "{not json";
  assert.equal((await handleHook(ENV, post(bad, { "x-notion-signature": await sign(bad, TOKEN) }), store, NOW)).status, 400);
  assert.equal((await handleHook(ENV, await signed({ id: "e2", type: "page.created" }), store, NOW)).status, 400);
});

test("purgeOld deletes events older than 30 days", async () => {
  const store = memoryStore();
  await store.insertEvent({ event_id: "old", type: "page.created", entity_id: "p", entity_type: "page", ts: "2026-11-01T00:00:00.000Z" });
  await store.insertEvent({ event_id: "new", type: "page.created", entity_id: "p", entity_type: "page", ts: "2026-12-01T00:00:00.000Z" });
  assert.equal(await purgeOld(store, NOW), 1);
  assert.deepEqual(store.events.map((e) => e.event_id), ["new"]);
});

test("no HOOK_PATH_SECRET: every request is 404 (fail closed)", async () => {
  const store = memoryStore();
  const res = await handleHook({}, new Request("https://h/notion/", { method: "POST", body: JSON.stringify({ verification_token: "x" }) }), store, NOW);
  assert.equal(res.status, 404);
  assert.equal(store.tokenRows.length, 0);
});

test("a chunked body over 64 KB is refused without reading it all", async () => {
  const store = await confirmed();
  let sent = 0;
  const stream = new ReadableStream({
    pull(c) {
      if (sent > MAX_BODY * 4) return c.close();
      sent += 16_384;
      c.enqueue(new Uint8Array(16_384));
    },
  });
  const req = new Request(`https://h/notion/${SECRET}`, { method: "POST", body: stream, duplex: "half" });
  assert.equal((await handleHook(ENV, req, store, NOW)).status, 413);
  assert.ok(sent <= MAX_BODY + 3 * 16_384, `read ${sent} bytes`);
});

test("a malformed signature header is refused before any store call; 401s don't say why", async () => {
  const store = await confirmed();
  let calls = 0;
  const spy = { ...store, tokens: async () => (calls++, store.tokens()) };
  const body = JSON.stringify(event("e9", "page.created", "p", "page", "2026-12-10T11:00:00Z"));
  const res = await handleHook(ENV, post(body, { "x-notion-signature": "nonsense" }), spy, NOW);
  assert.equal(res.status, 401);
  assert.equal(calls, 0);
  const wrong = await handleHook(ENV, post(body, { "x-notion-signature": await sign(body, "nope") }), spy, NOW);
  assert.equal(await res.text(), await wrong.text());
});

test("verification tokens with control characters or spaces are refused", async () => {
  const store = memoryStore();
  for (const t of ["secret_\u001b[2J", "has space", "x".repeat(201)]) {
    assert.equal((await handleHook(ENV, post(JSON.stringify({ verification_token: t })), store, NOW)).status, 401, t);
  }
  assert.equal(store.tokenRows.length, 0);
});

test("the signature is checked over the raw bytes, a BOM included", async () => {
  const store = await confirmed();
  const json = JSON.stringify(event("e10", "page.created", "p", "page", "2026-12-10T11:00:00Z"));
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(json)]);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
  const header = "sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  const req = new Request(`https://h/notion/${SECRET}`, { method: "POST", headers: { "x-notion-signature": header }, body: bytes });
  assert.equal((await handleHook(ENV, req, store, NOW)).status, 200);
  // The same JSON signed without the BOM doesn't match those bytes.
  const req2 = new Request(`https://h/notion/${SECRET}`, { method: "POST", headers: { "x-notion-signature": await sign(json, TOKEN) }, body: bytes });
  assert.equal((await handleHook(ENV, req2, store, NOW)).status, 401);
});
