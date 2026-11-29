// Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { notionRequest, READ_TIMEOUT_MS, resetSchemaStateForTests, responseText, SCHEMA_TTL_MS, schemaCache, timedFetch, timeoutFor, WRITE_TIMEOUT_MS } from "../src/notion.ts";
import { classify, errorTag, fetchWithRetry, isUncertainStatus, MAX_RETRIES, retryAdvice, retryAfterSeconds } from "../src/retry.ts";

const res = (status, headers = {}) => new Response("{}", { status, headers });
/** doFetch that plays back `steps` (a Response or an Error each), and counts calls. */
function script(...steps) {
  const state = { calls: 0 };
  state.doFetch = async () => {
    const step = steps[Math.min(state.calls++, steps.length - 1)];
    if (step instanceof Error) throw step;
    return step;
  };
  return state;
}
const waits = [];
const sleep = async (ms) => void waits.push(ms);

test("429 waits for Retry-After and tries again, for a write too (Notion refused it unrun)", async () => {
  waits.length = 0;
  const s = script(res(429, { "Retry-After": "3" }), res(200));
  const out = await fetchWithRetry(s.doFetch, { idempotent: false, sleep });
  assert.equal(out.res.status, 200);
  assert.equal(out.retries, 1);
  assert.deepEqual(waits, [3000]);
});

test("a very long Retry-After is capped", () => {
  assert.equal(retryAfterSeconds("120"), 10);
  assert.equal(retryAfterSeconds(null), 1);
  assert.equal(retryAfterSeconds("abc"), 1);
});

test("429 gives up after MAX_RETRIES and returns the 429", async () => {
  const s = script(res(429, { "Retry-After": "1" }));
  const out = await fetchWithRetry(s.doFetch, { idempotent: true, sleep });
  assert.equal(out.res.status, 429);
  assert.equal(s.calls, MAX_RETRIES + 1);
});

test("a read is retried on 503; a write is not (it may have run)", async () => {
  const read = script(res(503), res(200));
  assert.equal((await fetchWithRetry(read.doFetch, { idempotent: true, sleep })).res.status, 200);
  const write = script(res(503), res(200));
  assert.equal((await fetchWithRetry(write.doFetch, { idempotent: false, sleep })).res.status, 503);
  assert.equal(write.calls, 1);
});

test("a network failure is retried for a read and reported, not re-sent, for a write", async () => {
  const read = script(new Error("boom"), res(200));
  assert.equal((await fetchWithRetry(read.doFetch, { idempotent: true, sleep })).res.status, 200);
  const write = script(new Error("boom"), res(200));
  await assert.rejects(fetchWithRetry(write.doFetch, { idempotent: false, sleep }), /class=network.*not repeated.*read it back/);
  assert.equal(write.calls, 1);
});

test("500 and 529 are retried for a read, and not re-sent for a write", async () => {
  for (const status of [500, 529]) {
    const read = script(res(status), res(200));
    const out = await fetchWithRetry(read.doFetch, { idempotent: true, sleep });
    assert.equal(out.res.status, 200, `read, ${status}`);
    assert.equal(out.retries, 1);
    const write = script(res(status), res(200));
    assert.equal((await fetchWithRetry(write.doFetch, { idempotent: false, sleep })).res.status, status);
    assert.equal(write.calls, 1, `write, ${status}`);
  }
});

test("a 501 is not retried", async () => {
  const s = script(res(501), res(200));
  assert.equal((await fetchWithRetry(s.doFetch, { idempotent: true, sleep })).res.status, 501);
  assert.equal(s.calls, 1);
});

/** A 429 whose error body asks for `retryAfter`. */
const limited = (retryAfter, headers = {}) =>
  new Response(JSON.stringify({ code: "rate_limited", additional_data: { retry_after: retryAfter } }), { status: 429, headers });

/** The waits (ms) before the retry after `first`, for a write. */
async function waitsAfter(first) {
  waits.length = 0;
  const s = script(first, res(200));
  assert.equal((await fetchWithRetry(s.doFetch, { idempotent: false, sleep, random: () => 0.5 })).res.status, 200);
  return [...waits];
}

test("a 429 without a usable Retry-After waits for the body's retry_after, exactly", async () => {
  assert.deepEqual(await waitsAfter(limited(4)), [4000]);
  assert.deepEqual(await waitsAfter(limited(4, { "Retry-After": "soon" })), [4000]);
  assert.deepEqual(await waitsAfter(limited(2.5, { "Retry-After": "" })), [2500]);
  assert.deepEqual(await waitsAfter(limited(2.5, { "Retry-After": "-1" })), [2500]);
});

test("a body retry_after given as a string of whole seconds (Notion's documented form) is waited out", async () => {
  assert.deepEqual(await waitsAfter(limited("7")), [7000]);
  assert.deepEqual(await waitsAfter(limited(" 7 ", { "Retry-After": "soon" })), [7000]);
  assert.equal(retryAfterSeconds(null, JSON.stringify({ additional_data: { retry_after: "7" } })), 7);
  assert.equal(retryAdvice(null, JSON.stringify({ additional_data: { retry_after: "7" } })), "7");
  assert.equal(retryAdvice(null, JSON.stringify({ additional_data: { retry_after: "soon" } })), null);
});

/** A 529 service_overload, with optional headers and body retry_after. */
const overloaded = (headers = {}, retryAfter) =>
  new Response(JSON.stringify({ code: "service_overload", ...(retryAfter === undefined ? {} : { additional_data: { retry_after: retryAfter } }) }), { status: 529, headers });

test("a 529 read with a usable Retry-After waits that long, like a 429", async () => {
  waits.length = 0;
  const s = script(overloaded({ "Retry-After": "7" }), res(200));
  const out = await fetchWithRetry(s.doFetch, { idempotent: true, sleep, random: () => 0.5 });
  assert.equal(out.res.status, 200);
  assert.deepEqual(waits, [7000]);
  waits.length = 0;
  const b = script(overloaded({}, "5"), res(200));
  assert.equal((await fetchWithRetry(b.doFetch, { idempotent: true, sleep, random: () => 0.5 })).res.status, 200);
  assert.deepEqual(waits, [5000], "body retry_after when the header is missing");
});

test("a 529 read without a usable Retry-After gets the jitter backoff", async () => {
  for (const r of [overloaded(), overloaded({ "Retry-After": "soon" }), overloaded({}, "soon")]) {
    waits.length = 0;
    const s = script(r, res(200));
    assert.equal((await fetchWithRetry(s.doFetch, { idempotent: true, sleep, random: () => 0.5 })).res.status, 200);
    assert.deepEqual(waits, [125]);
  }
});

test("a 529 read's Retry-After waits share the 429 budget", async () => {
  waits.length = 0;
  let calls = 0;
  const out = await fetchWithRetry(async () => (calls++, overloaded({ "Retry-After": "8" })), { idempotent: true, sleep });
  assert.equal(out.res.status, 529);
  assert.deepEqual(waits, [8000, 8000], "a third 8 s wait would pass 20 s");
  assert.equal(calls, 3);
});

test("a 529 write is not retried, even with Retry-After", async () => {
  waits.length = 0;
  const s = script(overloaded({ "Retry-After": "7" }), res(200));
  assert.equal((await fetchWithRetry(s.doFetch, { idempotent: false, sleep })).res.status, 529);
  assert.equal(s.calls, 1);
  assert.deepEqual(waits, []);
});

test("the Retry-After header wins over the body's retry_after", async () => {
  assert.deepEqual(await waitsAfter(limited(7, { "Retry-After": "2" })), [2000]);
});

test("Retry-After: 0 retries at once, wins over the body, and leaves the wait budget alone", async () => {
  assert.equal(retryAfterSeconds("0", JSON.stringify({ additional_data: { retry_after: 120 } })), 0);
  waits.length = 0;
  let calls = 0;
  const out = await fetchWithRetry(async () => (calls++, limited(120, { "Retry-After": "0" })), { idempotent: true, sleep });
  assert.equal(out.res.status, 429);
  assert.equal(calls, MAX_RETRIES + 1, "all retries used: a 0 wait never exhausts the 20 s budget");
  assert.deepEqual(waits, [0, 0, 0]);
});

test("retryAdvice: a usable header, else the body's retry_after, else the raw header", () => {
  const body = JSON.stringify({ additional_data: { retry_after: 6 } });
  assert.equal(retryAdvice("3", body), "3");
  assert.equal(retryAdvice("0", body), "0");
  assert.equal(retryAdvice(null, body), "6");
  assert.equal(retryAdvice("soon", body), "6");
  assert.equal(retryAdvice("soon", "{}"), "soon");
  assert.equal(retryAdvice(null, "not json"), null);
});

test("a missing or invalid body retry_after waits 1 s", async () => {
  for (const v of [undefined, null, "soon", "", "0", "4.5", "-3", 0, -3, true]) assert.deepEqual(await waitsAfter(limited(v)), [1000], `retry_after ${v}`);
  for (const body of ["", "not json", "null", "{}", '{"additional_data":null}']) {
    assert.deepEqual(await waitsAfter(new Response(body, { status: 429 })), [1000], `body ${body}`);
  }
});

test("the caps apply to the body's retry_after too", async () => {
  assert.deepEqual(await waitsAfter(limited(120)), [10_000]);
  waits.length = 0;
  let calls = 0;
  const out = await fetchWithRetry(async () => (calls++, limited(120)), { idempotent: true, sleep });
  assert.equal(out.res.status, 429);
  assert.deepEqual(waits, [10_000, 10_000], "20 s in all");
  assert.equal(calls, 3);
});

test("reading a 429 body leaves it for the caller", async () => {
  const out = await fetchWithRetry(async () => limited(120), { idempotent: true, sleep });
  assert.equal((await out.res.json()).additional_data.retry_after, 120);
});

test("a 429 body that stalls, in a reply nothing has read yet, falls back to 1 s", async () => {
  waits.length = 0;
  const s = script(new Response(new ReadableStream({ start() {} }), { status: 429 }), res(200));
  const out = await fetchWithRetry(s.doFetch, { idempotent: false, sleep, timeoutMs: 20 });
  assert.equal(out.res.status, 200);
  assert.deepEqual(waits, [1000]);
});

test("through timedFetch, the body's retry_after is used and the final error keeps its text", async () => {
  waits.length = 0;
  const url = new URL("https://api.notion.com/v1/pages");
  await withFetch(
    async () => limited(8),
    async () => {
      const out = await fetchWithRetry(timedFetch(url, { method: "POST" }, 40), { idempotent: false, sleep, timeoutMs: 40 });
      assert.equal(out.res.status, 429);
      assert.equal(JSON.parse(await responseText(out.res)).additional_data.retry_after, 8);
    },
  );
  assert.deepEqual(waits, [8000, 8000]);
});

test("5xx and network backoff has full jitter under a doubling cap", async () => {
  for (const failure of [res(503), new Error("boom")]) {
    for (const [r, want] of [[0, [0, 0, 0]], [0.5, [125, 250, 500]], [0.999, [249.75, 499.5, 999]]]) {
      waits.length = 0;
      const s = script(failure, failure, failure, res(200));
      await fetchWithRetry(s.doFetch, { idempotent: true, sleep, random: () => r });
      assert.deepEqual(waits, want, `random ${r}`);
    }
  }
});

test("a 4xx other than 429 is returned at once", async () => {
  const s = script(res(404));
  assert.equal((await fetchWithRetry(s.doFetch, { idempotent: true, sleep })).retries, 0);
  assert.equal(s.calls, 1);
});

/** A doFetch that never replies on its own: it rejects with the signal's reason once it aborts. */
const hang = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

test("a read that times out is retried once, then fails with class=timeout", async () => {
  let calls = 0;
  const doFetch = (signal) => (calls++, hang(signal));
  await assert.rejects(fetchWithRetry(doFetch, { idempotent: true, sleep, timeoutMs: 20 }), (e) => {
    assert.match(e.message, /timeout: no reply in 0\.02 s, tried twice \[class=timeout; retryable later\]/);
    assert.equal(e.cls, "timeout");
    return true;
  });
  assert.equal(calls, 2);
});

test("a write that times out is not re-sent and says it may have landed", async () => {
  let calls = 0;
  const doFetch = (signal) => (calls++, hang(signal));
  await assert.rejects(fetchWithRetry(doFetch, { idempotent: false, sleep, timeoutMs: 20 }), (e) => {
    assert.match(e.message, /class=timeout.*may have landed.*may still land after a delay/);
    assert.match(e.message, /stable identifier \(for a create, query for a unique property value\)/);
    assert.match(e.message, /don't resend just because a first read-back shows nothing/);
    return true;
  });
  assert.equal(calls, 1);
});

test("an attempt that ignores the signal still times out", async () => {
  let calls = 0;
  const doFetch = () => (calls++, new Promise(() => {}));
  await assert.rejects(fetchWithRetry(doFetch, { idempotent: true, sleep, timeoutMs: 20 }), /class=timeout/);
  assert.equal(calls, 2);
});

test("timeouts don't use up the network-failure retries", async () => {
  // One timeout, then MAX_RETRIES network errors, then success: all within budget.
  let calls = 0;
  const doFetch = (signal) => {
    calls++;
    if (calls === 1) return hang(signal);
    if (calls <= 1 + MAX_RETRIES) return Promise.reject(new Error("boom"));
    return Promise.resolve(res(200));
  };
  const out = await fetchWithRetry(doFetch, { idempotent: true, sleep, timeoutMs: 20 });
  assert.equal(out.res.status, 200);
  assert.equal(calls, MAX_RETRIES + 2);
  assert.equal(out.retries, MAX_RETRIES + 1);
});

test("a stalled body counts as the same attempt: retried for a read, logged as a timeout", async () => {
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const lines = [];
  let calls = 0;
  // Headers arrive at once; the body never ends.
  globalThis.fetch = async () => (calls++, new Response(new ReadableStream({ start() {} }), { status: 200 }));
  console.log = (x) => lines.push(x);
  try {
    await assert.rejects(
      notionRequest({ NOTION_TOKEN: "t", NOTION_TIMEOUT_MS: "20" }, { method: "GET", path: "/v1/pages/stall" }),
      /class=timeout; retryable later/,
    );
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
  assert.equal(calls, 2);
  const logged = lines.filter((l) => l?.event === "notion_call");
  assert.equal(logged.length, 1);
  assert.equal(logged[0].error, "timeout");
  assert.equal(logged[0].status, 0);
});

/** Headers at once, a body that never ends. */
const stalled = (status, headers = {}) => new Response(new ReadableStream({ start() {} }), { status, headers });

/** Swap globalThis.fetch (and capture notion_call log lines) for the length of `fn`. */
async function withFetch(fake, fn) {
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const lines = [];
  globalThis.fetch = fake;
  console.log = (x) => lines.push(x);
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
  }
  return lines.filter((l) => l?.event === "notion_call");
}

test("a 429 whose body stalls is retried as a 429 for a write, not reported as a timeout", async () => {
  waits.length = 0;
  let calls = 0;
  const url = new URL("https://api.notion.com/v1/pages");
  await withFetch(
    async () => (++calls === 1 ? stalled(429, { "Retry-After": "0" }) : new Response('{"ok":true}', { status: 200 })),
    async () => {
      const out = await fetchWithRetry(timedFetch(url, { method: "POST" }, 40), { idempotent: false, sleep, timeoutMs: 40 });
      assert.equal(out.res.status, 200);
      assert.equal(out.retries, 1);
      assert.deepEqual(JSON.parse(await responseText(out.res)), { ok: true });
    },
  );
  assert.equal(calls, 2);
  assert.deepEqual(waits, [0], "slept per Retry-After (0: at once), not a timeout");
});

test("a 503 whose body stalls is retried for a read and surfaces as upstream for a write", async () => {
  const url = new URL("https://api.notion.com/v1/pages/p");
  let calls = 0;
  await withFetch(
    async () => (++calls === 1 ? stalled(503) : new Response("{}", { status: 200 })),
    async () => {
      const out = await fetchWithRetry(timedFetch(url, { method: "GET" }, 40), { idempotent: true, sleep, timeoutMs: 40 });
      assert.equal(out.res.status, 200);
      assert.equal(out.retries, 1);
    },
  );
  assert.equal(calls, 2);
  // Through notionRequest: a write is not re-sent, and the error is the 503, not a timeout.
  calls = 0;
  const logged = await withFetch(
    async () => (calls++, stalled(503)),
    () =>
      assert.rejects(
        notionRequest({ NOTION_TOKEN: "t", NOTION_TIMEOUT_MS: "20" }, { method: "POST", path: "/v1/pages", body: {} }),
        (e) => {
          assert.match(e.message, /^Notion API 503/);
          assert.match(e.message, /class=upstream; not repeated/);
          assert.doesNotMatch(e.message, /timeout/);
          return true;
        },
      ),
  );
  assert.equal(calls, 1);
  assert.equal(logged[0].status, 503);
  assert.equal(logged[0].error, undefined);
});

test("a schema write that times out keeps the schema cache off for SCHEMA_TTL_MS", async () => {
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  const env = { NOTION_TOKEN: "t", NOTION_TIMEOUT_MS: "20" };
  const get = () => notionRequest(env, { method: "GET", path: "/v1/data_sources/ds" });
  let schema = "old";
  let gets = 0;
  resetSchemaStateForTests();
  try {
    const logged = await withFetch(
      (u, init) => {
        if (init.method === "PATCH") return hang(init.signal); // Notion never answers
        gets++;
        return Promise.resolve(new Response(JSON.stringify({ id: "ds", v: schema }), { status: 200 }));
      },
      async () => {
        await assert.rejects(
          notionRequest(env, { method: "PATCH", path: "/v1/data_sources/ds", body: { properties: { Tag: { select: {} } } } }),
          /class=timeout.*may have landed/,
        );
        assert.equal((await get()).v, "old"); // read back before Notion commits
        schema = "new"; // the write lands late
        assert.equal((await get()).v, "new", "fetched live, not the cached old schema");
        assert.equal(gets, 2);
        assert.equal(schemaCache.size, 0);
        now += SCHEMA_TTL_MS + 1; // window over: caching resumes
        assert.equal((await get()).v, "new");
        assert.equal((await get()).v, "new");
        assert.equal(gets, 3, "the last read was a cache hit");
      },
    );
    assert.deepEqual(
      logged.filter((l) => l.method === "GET").map((l) => l.cache),
      ["suspect", "suspect", "miss", "hit"],
    );
  } finally {
    Date.now = realNow;
    resetSchemaStateForTests();
  }
});

test("isUncertainStatus is the retried 5xx list", () => {
  for (const s of [500, 502, 503, 504, 529]) assert.equal(isUncertainStatus(s), true, String(s));
  for (const s of [501, 429, 400, 200, "500", undefined]) assert.equal(isUncertainStatus(s), false, String(s));
});

test("a schema write that gets a 500 or 529 starts the suspect window", async () => {
  const env = { NOTION_TOKEN: "t", NOTION_TIMEOUT_MS: "20" };
  for (const status of [500, 529]) {
    resetSchemaStateForTests();
    try {
      const logged = await withFetch(
        (u, init) =>
          Promise.resolve(
            init.method === "PATCH"
              ? new Response(JSON.stringify({ code: "internal_server_error", message: "oops" }), { status })
              : new Response(JSON.stringify({ id: "ds" }), { status: 200 }),
          ),
        async () => {
          await assert.rejects(
            notionRequest(env, { method: "PATCH", path: "/v1/data_sources/ds", body: { properties: { Tag: { select: {} } } } }),
            new RegExp(`^Error: Notion API ${status}`),
          );
          await notionRequest(env, { method: "GET", path: "/v1/data_sources/ds" });
          assert.equal(schemaCache.size, 0, `${status}: nothing cached`);
        },
      );
      assert.deepEqual(logged.filter((l) => l.method === "GET").map((l) => l.cache), ["suspect"], String(status));
    } finally {
      resetSchemaStateForTests();
    }
  }
});

test("a final 429 keeps the body's retry_after in its tag when the header is unusable", async () => {
  const env = { NOTION_TOKEN: "t", NOTION_TIMEOUT_MS: "200" };
  const realSetTimeout = globalThis.setTimeout;
  // Make fetchWithRetry's default sleep instant, so the test doesn't wait out the real seconds.
  globalThis.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms >= 1000 ? 0 : ms, ...a);
  try {
    for (const [v, headers] of [[4, {}], [4, { "Retry-After": "soon" }], ["7", {}]]) {
      await withFetch(
        async () => limited(v, headers),
        () =>
          assert.rejects(notionRequest(env, { method: "GET", path: "/v1/users" }), (e) => {
            assert.ok(e.message.includes(`class=rate_limited; retryable; retry_after=${v}s]`), e.message);
            return true;
          }),
      );
    }
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("a 429 whose body fails mid-way is retried as a 429 for a write, not a network error", async () => {
  waits.length = 0;
  let calls = 0;
  const url = new URL("https://api.notion.com/v1/pages");
  const broken = () => {
    let pulls = 0;
    const body = new ReadableStream({
      pull(c) {
        if (pulls++ === 0) c.enqueue(new TextEncoder().encode('{"code":"rate_'));
        else c.error(new Error("connection reset"));
      },
    });
    return new Response(body, { status: 429, headers: { "Retry-After": "0" } });
  };
  await withFetch(
    async () => (++calls === 1 ? broken() : new Response('{"ok":true}', { status: 200 })),
    async () => {
      const out = await fetchWithRetry(timedFetch(url, { method: "POST" }, 40), { idempotent: false, sleep, timeoutMs: 40 });
      assert.equal(out.res.status, 200);
      assert.equal(out.retries, 1);
    },
  );
  assert.equal(calls, 2);
  assert.deepEqual(waits, [0], "slept per Retry-After, not reported as network or timeout");
});

test("a noCache read in the suspect window doesn't store the old schema past the window", async () => {
  const realNow = Date.now;
  let now = 5_000_000;
  Date.now = () => now;
  const env = { NOTION_TOKEN: "t", NOTION_TIMEOUT_MS: "20" };
  let schema = "old";
  resetSchemaStateForTests();
  try {
    const logged = await withFetch(
      (u, init) => {
        if (init.method === "PATCH") return hang(init.signal);
        return Promise.resolve(new Response(JSON.stringify({ id: "ds", v: schema }), { status: 200 }));
      },
      async () => {
        await assert.rejects(
          notionRequest(env, { method: "PATCH", path: "/v1/data_sources/ds", body: { properties: { Tag: { select: {} } } } }),
          /class=timeout/,
        );
        now += SCHEMA_TTL_MS - 10; // late in the window, so a stored entry would outlive it
        const fresh = await notionRequest(env, { method: "GET", path: "/v1/data_sources/ds", noCache: true });
        assert.equal(fresh.v, "old");
        assert.equal(schemaCache.size, 0, "the noCache read stored nothing");
        schema = "new"; // the write lands late
        now += 11; // window over
        assert.equal((await notionRequest(env, { method: "GET", path: "/v1/data_sources/ds" })).v, "new");
      },
    );
    assert.deepEqual(
      logged.filter((l) => l.method === "GET").map((l) => l.cache),
      ["bypass", "miss"],
    );
  } finally {
    Date.now = realNow;
    resetSchemaStateForTests();
  }
});

test("a 503 body that never finishes is cancelled once the cap expires", async () => {
  let cancelled = 0;
  const body = new ReadableStream({ start() {}, cancel: () => void cancelled++ });
  const url = new URL("https://api.notion.com/v1/pages/p");
  await withFetch(
    async () => new Response(body, { status: 503, headers: { "Retry-After": "2" } }),
    async () => {
      const r = await timedFetch(url, { method: "GET" }, 40)(new AbortController().signal);
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("Retry-After"), "2");
      assert.equal(await r.text(), "");
    },
  );
  assert.equal(cancelled, 1, "the abandoned body was cancelled");
});

test("a non-2xx reply with no body still works", async () => {
  const url = new URL("https://api.notion.com/v1/pages/p");
  await withFetch(
    async () => new Response(null, { status: 502 }),
    async () => {
      const r = await timedFetch(url, { method: "GET" }, 40)(new AbortController().signal);
      assert.equal(r.status, 502);
      assert.equal(await r.text(), "");
    },
  );
});

test("a 429 whose headers arrive just before the deadline is retried as a 429, not a timeout", async () => {
  // Frozen Date.now makes timedFetch think the whole attempt is left, so its error-body cap
  // (20 ms) outlasts the attempt timer (40 ms, headers at ~30 ms): the deadline comes mid-body.
  waits.length = 0;
  const realNow = Date.now;
  Date.now = () => 7_000_000;
  let calls = 0;
  const url = new URL("https://api.notion.com/v1/pages");
  try {
    await withFetch(
      async () => {
        if (++calls > 1) return new Response('{"ok":true}', { status: 200 });
        await new Promise((r) => setTimeout(r, 30));
        return stalled(429, { "Retry-After": "0" });
      },
      async () => {
        const out = await fetchWithRetry(timedFetch(url, { method: "POST" }, 40), { idempotent: false, sleep, timeoutMs: 40 });
        assert.equal(out.res.status, 200);
        assert.equal(out.retries, 1);
      },
    );
  } finally {
    Date.now = realNow;
  }
  assert.equal(calls, 2);
  assert.deepEqual(waits, [0], "slept per Retry-After, not a timeout");
});

test("a body is decoded once: timedFetch returns headers only and carries the text", async () => {
  const url = new URL("https://api.notion.com/v1/pages/p");
  await withFetch(
    async () => new Response('{"id":"p"}', { status: 200 }),
    async () => {
      const r = await timedFetch(url, { method: "GET" }, 40)(new AbortController().signal);
      assert.equal(r.body, null, "no second copy of the body");
      assert.equal(await responseText(r), '{"id":"p"}');
    },
  );
  await withFetch(
    async () => new Response('{"code":"validation_error","message":"bad"}', { status: 404 }),
    async () => {
      const r = await timedFetch(url, { method: "GET" }, 40)(new AbortController().signal);
      assert.equal(r.body, null);
      assert.equal(await responseText(r), '{"code":"validation_error","message":"bad"}');
    },
  );
  // A Response timedFetch didn't make falls back to its own body.
  assert.equal(await responseText(new Response("plain")), "plain");
  // Through notionRequest: the 2xx data and the error body both arrive parsed.
  const env = { NOTION_TOKEN: "t" };
  await withFetch(
    async () => new Response('{"id":"p","ok":true}', { status: 200 }),
    async () => assert.deepEqual(await notionRequest(env, { method: "GET", path: "/v1/pages/p" }), { id: "p", ok: true }),
  );
  await withFetch(
    async () => new Response('{"code":"object_not_found","message":"no such page"}', { status: 404 }),
    () => assert.rejects(notionRequest(env, { method: "GET", path: "/v1/pages/p" }), /^Error: Notion API 404 object_not_found: no such page \[class=not_found/),
  );
});

test("timeouts: reads 10 s, writes 30 s; NOTION_TIMEOUT_MS scales both", () => {
  assert.equal(timeoutFor({}, true), READ_TIMEOUT_MS);
  assert.equal(timeoutFor({}, false), WRITE_TIMEOUT_MS);
  assert.equal(READ_TIMEOUT_MS, 10_000);
  assert.equal(WRITE_TIMEOUT_MS, 30_000);
  assert.equal(timeoutFor({ NOTION_TIMEOUT_MS: "300" }, true), 300);
  assert.equal(timeoutFor({ NOTION_TIMEOUT_MS: "300" }, false), 900);
  assert.equal(timeoutFor({ NOTION_TIMEOUT_MS: "nope" }, true), READ_TIMEOUT_MS);
});

// --- 1.6.0 follow-up: lost 2xx write replies, 5xx schema writes, failure retries, timeout cap ---

/** Headers at once, then the body fails ("connection reset") on the first read. */
const brokenBody = (status) =>
  new Response(new ReadableStream({ pull: (c) => c.error(new Error("connection reset")) }), { status });

/** Run `fn` with every setTimeout shortened to 1 ms, so notionRequest's real backoff sleeps are fast. */
async function fastTimers(fn) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (cb, _ms, ...args) => real(cb, 1, ...args);
  try {
    return await fn();
  } finally {
    globalThis.setTimeout = real;
  }
}

const assertReplyLost = (status) => (e) => {
  assert.equal(e.cls, "reply_lost");
  assert.match(e.message, new RegExp(`^Notion API ${status}: Notion accepted this write`));
  assert.match(e.message, /class=reply_lost; not repeated: the write landed in Notion/);
  assert.match(e.message, /stable identifier \(for a create, query for a unique property value\); don't resend/);
  assert.doesNotMatch(e.message, /class=(network|timeout)|may have landed/);
  return true;
};

test("row 1: a write whose 2xx body fails mid-read is reply_lost, sent once, logged with its status", async () => {
  let calls = 0;
  const logged = await withFetch(
    async () => (calls++, brokenBody(200)),
    () => assert.rejects(notionRequest({ NOTION_TOKEN: "t", NOTION_TIMEOUT_MS: "20" }, { method: "POST", path: "/v1/pages", body: {} }), assertReplyLost(200)),
  );
  assert.equal(calls, 1);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].status, 200);
  assert.equal(logged[0].error, "reply_lost");
  assert.equal(logged[0].retries, 0);
});

test("row 2: a write whose 2xx body stalls past the deadline is reply_lost, not class=timeout", async () => {
  let calls = 0;
  const logged = await withFetch(
    async () => (calls++, stalled(201)),
    () => assert.rejects(notionRequest({ NOTION_TOKEN: "t", NOTION_TIMEOUT_MS: "20" }, { method: "POST", path: "/v1/pages", body: {} }), assertReplyLost(201)),
  );
  assert.equal(calls, 1);
  assert.equal(logged[0].status, 201);
  assert.equal(logged[0].error, "reply_lost");
});

test("row 3: a read whose 2xx body fails mid-read is retried, then ends class=network", async () => {
  let calls = 0;
  const url = new URL("https://api.notion.com/v1/pages/p");
  await withFetch(
    async () => (calls++, brokenBody(200)),
    () =>
      assert.rejects(fetchWithRetry(timedFetch(url, { method: "GET" }, 40), { idempotent: true, sleep, timeoutMs: 40 }), (e) => {
        assert.equal(e.cls, "network");
        assert.match(e.message, /class=network; retried, still failing/);
        return true;
      }),
  );
  assert.equal(calls, MAX_RETRIES + 1);
});

test("row 4: a read whose 2xx body stalls times out and is retried once", async () => {
  let calls = 0;
  const url = new URL("https://api.notion.com/v1/pages/p");
  await withFetch(
    async () => (calls++, stalled(200)),
    () => assert.rejects(fetchWithRetry(timedFetch(url, { method: "GET" }, 20), { idempotent: true, sleep, timeoutMs: 20 }), /class=timeout; retryable later/),
  );
  assert.equal(calls, 2);
});

test("row 5: after a schema write's 2xx reply is lost, the next schema read is live", async () => {
  const env = { NOTION_TOKEN: "t", NOTION_TIMEOUT_MS: "20" };
  const get = () => notionRequest(env, { method: "GET", path: "/v1/data_sources/ds" });
  let schema = "old";
  let gets = 0;
  resetSchemaStateForTests();
  try {
    const logged = await withFetch(
      async (u, init) => {
        if (init.method === "PATCH") {
          schema = "new"; // Notion applies the write, then the reply body is lost
          return brokenBody(200);
        }
        gets++;
        return new Response(JSON.stringify({ id: "ds", v: schema }), { status: 200 });
      },
      async () => {
        assert.equal((await get()).v, "old"); // cached before the write
        await assert.rejects(
          notionRequest(env, { method: "PATCH", path: "/v1/data_sources/ds", body: { properties: { Tag: { select: {} } } } }),
          assertReplyLost(200),
        );
        assert.equal((await get()).v, "new", "live, not the pre-write cached copy");
        assert.equal(gets, 2);
        assert.equal((await get()).v, "new");
      },
    );
    // The write landed, so no suspect window: the post-write read is a miss and then caches as usual.
    assert.deepEqual(
      logged.filter((l) => l.method === "GET").map((l) => l.cache),
      ["miss", "miss", "hit"],
    );
  } finally {
    resetSchemaStateForTests();
  }
});

test("row 6: a schema write that gets 502, 503 or 504 starts the suspect window", async () => {
  const realNow = Date.now;
  let now = realNow() + 1e9;
  Date.now = () => now;
  const env = { NOTION_TOKEN: "t" };
  resetSchemaStateForTests();
  try {
    for (const status of [502, 503, 504]) {
      now += SCHEMA_TTL_MS + 1; // past any earlier window
      let gets = 0;
      const logged = await withFetch(
        async (u, init) => {
          if (init.method === "PATCH") return new Response("{}", { status });
          gets++;
          return new Response('{"id":"ds"}', { status: 200 });
        },
        async () => {
          await assert.rejects(
            notionRequest(env, { method: "PATCH", path: "/v1/data_sources/ds", body: { title: [] } }),
            new RegExp(`^Error: Notion API ${status}.*class=upstream; not repeated`),
          );
          now += SCHEMA_TTL_MS - 10; // still inside the window
          await notionRequest(env, { method: "GET", path: "/v1/data_sources/ds" });
          await notionRequest(env, { method: "GET", path: "/v1/data_sources/ds" });
          assert.equal(gets, 2, `after ${status}: both reads live`);
          assert.equal(schemaCache.size, 0, `after ${status}: nothing stored`);
        },
      );
      assert.deepEqual(
        logged.filter((l) => l.method === "GET").map((l) => l.cache),
        ["suspect", "suspect"],
        `after ${status}`,
      );
    }
  } finally {
    Date.now = realNow;
    resetSchemaStateForTests();
  }
});

test("row 7: a schema write that gets a 400 starts no suspect window", async () => {
  const realNow = Date.now;
  const t = realNow() + 2e9;
  Date.now = () => t;
  const env = { NOTION_TOKEN: "t" };
  resetSchemaStateForTests();
  try {
    const logged = await withFetch(
      async (u, init) =>
        init.method === "PATCH"
          ? new Response('{"code":"validation_error","message":"bad"}', { status: 400 })
          : new Response('{"id":"ds"}', { status: 200 }),
      async () => {
        await assert.rejects(
          notionRequest(env, { method: "PATCH", path: "/v1/data_sources/ds", body: { title: [] } }),
          /Notion API 400 validation_error/,
        );
        await notionRequest(env, { method: "GET", path: "/v1/data_sources/ds" });
        await notionRequest(env, { method: "GET", path: "/v1/data_sources/ds" });
      },
    );
    assert.deepEqual(
      logged.filter((l) => l.method === "GET").map((l) => l.cache),
      ["miss", "hit"],
    );
  } finally {
    Date.now = realNow;
    resetSchemaStateForTests();
  }
});

test("row 8: a read whose timeouts exhaust the retry logs retries", async () => {
  let calls = 0;
  const logged = await fastTimers(() =>
    withFetch(
      (u, init) => (calls++, hang(init.signal)),
      () => assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "GET", path: "/v1/pages/slow" }), /class=timeout; retryable later/),
    ),
  );
  assert.equal(calls, 2);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].error, "timeout");
  assert.equal(logged[0].status, 0);
  assert.equal(logged[0].retries, 1);
});

test("row 9: a read whose network failures exhaust the retries logs retries", async () => {
  let calls = 0;
  const logged = await fastTimers(() =>
    withFetch(
      async () => {
        calls++;
        throw new TypeError("fetch failed");
      },
      () => assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "GET", path: "/v1/pages/down" }), /class=network; retried, still failing/),
    ),
  );
  assert.equal(calls, MAX_RETRIES + 1);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].error, "network");
  assert.equal(logged[0].retries, MAX_RETRIES);
});

test("row 10: a NOTION_TIMEOUT_MS whose 3x write timeout overflows the timer falls back to the defaults", () => {
  for (const v of ["1e308", "715827883", 1e10]) {
    assert.equal(timeoutFor({ NOTION_TIMEOUT_MS: v }, true), READ_TIMEOUT_MS, `read, ${v}`);
    assert.equal(timeoutFor({ NOTION_TIMEOUT_MS: v }, false), WRITE_TIMEOUT_MS, `write, ${v}`);
  }
  // The largest value that still fits is kept.
  assert.equal(timeoutFor({ NOTION_TIMEOUT_MS: "715827882" }, false), 2_147_483_646);
});

test("row 11: NOTION_TIMEOUT_MS=5000 gives 5 s reads and 15 s writes", () => {
  assert.equal(timeoutFor({ NOTION_TIMEOUT_MS: "5000" }, true), 5_000);
  assert.equal(timeoutFor({ NOTION_TIMEOUT_MS: "5000" }, false), 15_000);
});

test("errors are classed so a caller can tell partial, rate-limit, quota and auth failures apart", () => {
  assert.equal(classify(429, "rate_limited").cls, "rate_limited");
  assert.equal(classify(429, "usage_limit_reached").cls, "quota");
  assert.equal(classify(429, "usage_limit_reached").retryable, false);
  assert.equal(classify(401).cls, "unauthorized");
  assert.equal(classify(403).cls, "forbidden");
  assert.equal(classify(404).cls, "not_found");
  assert.equal(classify(503).cls, "upstream");
  assert.match(errorTag(429, "rate_limited", "4", true), /class=rate_limited; retryable; retry_after=4s/);
  assert.match(errorTag(503, undefined, null, false), /not repeated: this request changes Notion/);
  assert.match(errorTag(401, "unauthorized", null, true), /not retryable/);
});
