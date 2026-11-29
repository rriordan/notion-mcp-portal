// Create recovery and the edit guard (src/recover.ts), against a fake Notion.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { schemaCache } from "../src/notion.ts";
import { checkEditGuard, createTarget, guardEdit, MAX_TITLE, requestWithRecovery, resetRecoveryStateForTests } from "../src/recover.ts";

const env = { NOTION_TOKEN: "t", NOTION_TIMEOUT_MS: "20" };
const BOT = "bot-1";
/** The moment every test's create is "sent": late in its minute. */
const SENT = Date.parse("2026-11-28T12:00:59.000Z");

beforeEach(() => {
  resetRecoveryStateForTests();
  schemaCache.clear();
});

const title = (s) => [{ type: "text", text: { content: s } }];
const createBody = (parent = { data_source_id: "ds1" }, props = { "Task name": { title: title("Ship it") } }) => ({
  parent,
  properties: props,
});
const create = (body = createBody()) => ({ method: "POST", path: "/v1/pages", body });
const page = (id, { by = BOT, at = "2026-11-28T12:00:00.000Z" } = {}) => ({
  object: "page",
  id,
  created_time: at,
  created_by: { object: "user", id: by },
  properties: {},
});
const childPage = (id, name, opts) => {
  const { object, properties, ...rest } = page(id, opts);
  return { object: "block", type: "child_page", child_page: { title: name }, ...rest };
};
const reply = (data, status = 200) => new Response(JSON.stringify(data), { status });
const list = (results, extra = {}) => reply({ object: "list", results, has_more: false, next_cursor: null, ...extra });
/** A request that never gets an answer. */
const hang = (init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));

/**
 * Run `fn` against a fake Notion: `routes` maps "METHOD /path" to (init, url) => Response.
 * GET /v1/users/me answers with the bot unless routes say otherwise. The clock is frozen at SENT.
 */
async function notion(routes, fn) {
  const real = { fetch: globalThis.fetch, log: console.log, now: Date.now };
  const calls = [];
  const logs = [];
  const all = { "GET /v1/users/me": () => reply({ object: "user", id: BOT }), ...routes };
  globalThis.fetch = async (url, init) => {
    const key = `${init.method} ${url.pathname}`;
    calls.push({ key, url, body: init.body ? JSON.parse(init.body) : undefined });
    return all[key] ? all[key](init, url) : reply({ code: "object_not_found", message: "no route" }, 404);
  };
  console.log = (x) => logs.push(x);
  Date.now = () => SENT;
  try {
    await fn();
  } finally {
    globalThis.fetch = real.fetch;
    console.log = real.log;
    Date.now = real.now;
  }
  return {
    calls,
    count: (key) => calls.filter((c) => c.key === key).length,
    recovery: logs.filter((l) => l?.event === "create_recovery"),
  };
}
const run = (req) => requestWithRecovery(env, req, (d) => d);
const QUERY = "POST /v1/data_sources/ds1/query";
const slowCreate = { "POST /v1/pages": hang };

test("title: any property with a title array under a data source or database; `title` under a page", () => {
  assert.deepEqual(createTarget(createBody()), { kind: "data_source_id", id: "ds1", property: "Task name", title: "Ship it" });
  assert.deepEqual(createTarget(createBody({ database_id: "db1" }, { n: { number: 1 }, Name: { title: [{ plain_text: "A" }, { text: { content: "b" } }] } })), {
    kind: "database_id",
    id: "db1",
    property: "Name",
    title: "Ab",
  });
  assert.deepEqual(createTarget(createBody({ page_id: "p1" }, { title: { title: title("Notes") } })), {
    kind: "page_id",
    id: "p1",
    property: "title",
    title: "Notes",
  });
  assert.equal(createTarget(createBody({ data_source_id: "ds1", database_id: "db1" })).kind, "data_source_id");
});

test("title: nothing to search for", () => {
  const named = (s) => createBody(undefined, { Name: { title: title(s) } });
  assert.ok(createTarget(named("x".repeat(MAX_TITLE))));
  for (const body of [
    undefined,
    "a string",
    [],
    {},
    named(""),
    named("   "),
    named("x".repeat(MAX_TITLE + 1)),
    createBody(undefined, { Tag: { select: { name: "a" } } }),
    createBody(undefined, { Name: { title: [{ type: "mention", mention: {} }] } }),
    createBody({ workspace: true }),
    createBody({ page_id: "p1" }, { Name: { title: title("x") } }),
    createBody({ data_source_id: "../pages" }),
  ]) {
    assert.equal(createTarget(body), null, JSON.stringify(body));
  }
});

test("one match: the page comes back with recovered_after and a note, and the create is sent once", async () => {
  let value;
  const seen = await notion({ ...slowCreate, [QUERY]: () => list([page("new-1")]) }, async () => {
    value = await run(create());
  });
  assert.equal(value.id, "new-1");
  assert.equal(value.recovered_after, "timeout");
  assert.match(value.note, /not re-sent/);
  assert.deepEqual(Object.keys(value).slice(0, 2), ["recovered_after", "note"]);
  assert.equal(seen.count("POST /v1/pages"), 1);
  assert.equal(seen.count(QUERY), 1);
  assert.deepEqual(seen.calls.find((c) => c.key === QUERY).body, {
    filter: {
      and: [
        { property: "Task name", title: { equals: "Ship it" } },
        // Sent at 12:00:59: the minute floor less 60 s, so a page stamped 12:00:00 is inside.
        { timestamp: "created_time", created_time: { on_or_after: "2026-11-28T11:59:00.000Z" } },
      ],
    },
    page_size: 10,
  });
  assert.equal(seen.recovery.length, 1);
  assert.equal(seen.recovery[0].outcome, "found");
  assert.equal(typeof seen.recovery[0].ms, "number");
});

test("recovered_after names the original class: network and 5xx", async () => {
  for (const [after, post] of [
    ["network", () => Promise.reject(new TypeError("fetch failed"))],
    ["5xx", () => reply({}, 502)],
    ["5xx", () => reply({}, 503)],
    ["5xx", () => reply({}, 504)],
    ["5xx", () => reply({}, 500)],
    ["5xx", () => reply({}, 529)],
  ]) {
    const seen = await notion({ "POST /v1/pages": post, [QUERY]: () => list([page("new-1")]) }, async () => {
      assert.equal((await run(create())).recovered_after, after);
    });
    assert.equal(seen.count("POST /v1/pages"), 1, after);
  }
});

test("a database parent is looked up through its one data source", async () => {
  const seen = await notion({ ...slowCreate, "GET /v1/databases/db1": () => reply({ object: "database", id: "db1", data_sources: [{ id: "ds9" }] }), "POST /v1/data_sources/ds9/query": () => list([page("new-1")]) }, async () => {
    assert.equal((await run(create(createBody({ database_id: "db1" })))).id, "new-1");
  });
  assert.equal(seen.count("POST /v1/pages"), 1);
  assert.equal(seen.count("POST /v1/databases/db1/query"), 0);
  const two = { object: "database", id: "db1", data_sources: [{ id: "ds8" }, { id: "ds9" }] };
  await notion({ ...slowCreate, "GET /v1/databases/db1": () => reply(two) }, async () => {
    await assert.rejects(run(create(createBody({ database_id: "db1" }))), /\(lookup failed: the database has 2 data sources, so the page's one isn't known\)$/);
  });
});

test("a page parent: the minute window, the title, then one GET of the page", async () => {
  const children = "GET /v1/blocks/p1/children";
  const body = createBody({ page_id: "p1" }, { title: { title: title("Notes") } });
  const seen = await notion(
    {
      ...slowCreate,
      [children]: (_, url) =>
        url.searchParams.get("start_cursor")
          ? list([childPage("hit", "Notes"), childPage("other-title", "Minutes")])
          : list([childPage("too-old", "Notes", { at: "2026-11-28T11:58:00.000Z" }), { object: "block", id: "para", type: "paragraph" }], {
              has_more: true,
              next_cursor: "c2",
            }),
      "GET /v1/pages/hit": () => reply(page("hit")),
    },
    async () => {
      const value = await run(create(body));
      assert.equal(value.id, "hit");
      assert.equal(value.object, "page");
      assert.equal(value.recovered_after, "timeout");
    },
  );
  assert.equal(seen.count(children), 2);
  assert.equal(seen.count("GET /v1/pages/hit"), 1);
  assert.equal(seen.count("POST /v1/pages"), 1);
});

test("a page parent with more than 3 pages of children can't claim there is no match", async () => {
  const children = "GET /v1/blocks/p1/children";
  const seen = await notion({ ...slowCreate, [children]: () => list([], { has_more: true, next_cursor: "more" }) }, async () => {
    await assert.rejects(run(create(createBody({ page_id: "p1" }, { title: { title: title("Notes") } }))), (e) => {
      assert.match(e.message, /\(lookup failed: too many entries/);
      assert.doesNotMatch(e.message, /no matching page/);
      return true;
    });
  });
  assert.equal(seen.count(children), 3);
  assert.equal(seen.count("POST /v1/pages"), 1);
});

test("no match: the original error and class, plus when the parent was checked", async () => {
  const seen = await notion({ ...slowCreate, [QUERY]: () => list([]) }, async () => {
    await assert.rejects(run(create()), (e) => {
      assert.equal(e.cls, "timeout");
      assert.match(e.message, /^Notion API timeout: .*may have landed/);
      assert.match(e.message, /Checked the parent at 2026-11-28T12:00:59\.000Z: no matching page yet\. It may still land; check again before resending\.$/);
      return true;
    });
  });
  assert.equal(seen.count("GET /v1/users/me"), 0, "nothing to filter");
  assert.equal(seen.count("POST /v1/pages"), 1);
  assert.equal(seen.recovery[0].outcome, "none");
});

test("several matches: every id is named", async () => {
  const seen = await notion({ ...slowCreate, [QUERY]: () => list([page("a"), page("b")]) }, async () => {
    await assert.rejects(run(create()), /class=timeout.* Several matching pages: a, b\. Check which one this create made before trashing any\.$/);
  });
  assert.equal(seen.count("POST /v1/pages"), 1);
  assert.equal(seen.recovery[0].outcome, "many");
});

test("a same-titled page created by another user is ignored; the bot id is read once", async () => {
  const seen = await notion({ ...slowCreate, [QUERY]: () => list([page("theirs", { by: "person" }), page("mine")]) }, async () => {
    assert.equal((await run(create())).id, "mine");
    assert.equal((await run(create())).id, "mine");
  });
  assert.equal(seen.count("GET /v1/users/me"), 1);
  const alone = await notion({ ...slowCreate, [QUERY]: () => list([page("theirs", { by: "person" })]) }, async () => {
    await assert.rejects(run(create()), /no matching page yet/);
  });
  assert.equal(alone.count("POST /v1/pages"), 1);
});

test("an unreadable bot user: a match is only a candidate, and the original error stands", async () => {
  const me = { "GET /v1/users/me": () => reply({ code: "restricted_resource", message: "no" }, 403) };
  const one = await notion({ ...slowCreate, ...me, [QUERY]: () => list([page("theirs", { by: "person" })]) }, async () => {
    await assert.rejects(run(create()), (e) => {
      assert.equal(e.cls, "timeout");
      assert.match(e.message, / One possible match: theirs, but who created it couldn't be checked, so it isn't confirmed as this create's page\. Check it before resending\.$/);
      return true;
    });
  });
  assert.equal(one.recovery[0].outcome, "unconfirmed");
  await notion({ ...slowCreate, ...me, [QUERY]: () => list([page("a"), page("b", { by: "person" })]) }, async () => {
    await assert.rejects(run(create()), /Several matching pages: a, b\. .*weren't ruled out\.$/);
  });
});

test("a match from the minute before the create was sent is only a candidate", async () => {
  const seen = await notion({ ...slowCreate, [QUERY]: () => list([page("prev", { at: "2026-11-28T11:59:00.000Z" })]) }, async () => {
    await assert.rejects(run(create()), (e) => {
      assert.equal(e.cls, "timeout");
      assert.match(e.message, / One possible match: prev, but it was created in the minute before this create was sent, so it isn't confirmed/);
      return true;
    });
  });
  assert.equal(seen.count("POST /v1/pages"), 1);
  assert.equal(seen.recovery[0].outcome, "unconfirmed");
});

test("a lookup that outlasts its time budget gives up with the original error", async () => {
  resetRecoveryStateForTests(5);
  // A read timeout long enough that the slow query is answered once, not retried.
  const slowEnv = { ...env, NOTION_TIMEOUT_MS: "1000" };
  const late = () => new Promise((r) => setTimeout(() => r(list([page("new-1")])), 60));
  const seen = await notion({ "POST /v1/pages": () => reply({}, 502), [QUERY]: late }, async () => {
    await assert.rejects(requestWithRecovery(slowEnv, create(), (d) => d), (e) => {
      assert.match(e.message, /Notion API 502/);
      assert.match(e.message, / \(lookup failed: no answer within 0\.005 s\)$/);
      return true;
    });
    // Let the abandoned read finish against the fake before the real fetch is put back.
    await new Promise((r) => setTimeout(r, 150));
  });
  assert.equal(seen.recovery[0].outcome, "failed");
  assert.equal(seen.count(QUERY), 1);
  assert.equal(seen.count("POST /v1/pages"), 1);
});

test("a failing lookup keeps the original error and class", async () => {
  const seen = await notion({ ...slowCreate, [QUERY]: () => reply({ code: "object_not_found", message: "no such source" }, 404) }, async () => {
    await assert.rejects(run(create()), (e) => {
      assert.equal(e.cls, "timeout");
      assert.match(e.message, /^Notion API timeout: .*class=timeout; not repeated/);
      assert.match(e.message, / \(lookup failed: Notion API 404 object_not_found: no such source\)$/);
      assert.equal(e.message.match(/\[class=/g).length, 1);
      return true;
    });
  });
  assert.equal(seen.count("POST /v1/pages"), 1);
  assert.equal(seen.recovery[0].outcome, "failed");
});

test("the lookup read is retried like any read; the create is not", async () => {
  const seen = await notion({ ...slowCreate, [QUERY]: hang }, async () => {
    await assert.rejects(run(create()), /\(lookup failed: Notion API timeout: .*tried twice\)$/);
  });
  assert.equal(seen.count(QUERY), 2);
  assert.equal(seen.count("POST /v1/pages"), 1);
});

test("an unsearchable create keeps today's error unchanged", async () => {
  const seen = await notion(slowCreate, async () => {
    await assert.rejects(run(create(createBody({ workspace: true }))), /don't resend just because a first read-back shows nothing\]$/);
  });
  assert.equal(seen.calls.length, 1);
  assert.equal(seen.recovery[0].outcome, "skipped");
});

test("no lookup after success, reply_lost, a definite error, or another write", async () => {
  const lost = () => new Response(new ReadableStream({ pull: (c) => c.error(new Error("reset")) }), { status: 200 });
  const cases = [
    [create(), { "POST /v1/pages": () => reply(page("ok")) }, null],
    [create(), { "POST /v1/pages": lost }, /class=reply_lost/],
    [create(), { "POST /v1/pages": () => reply({ code: "validation_error", message: "bad" }, 400) }, /Notion API 400/],
    [create(), { "POST /v1/pages": () => reply({}, 501) }, /Notion API 501/],
    [{ method: "PATCH", path: "/v1/pages/p1", body: createBody() }, { "PATCH /v1/pages/p1": hang }, /class=timeout/],
  ];
  for (const [req, routes, error] of cases) {
    const seen = await notion(routes, async () => {
      if (error) await assert.rejects(run(req), error);
      else assert.deepEqual(await run(req), page("ok"));
    });
    assert.equal(seen.calls.length, 1, String(error));
    assert.equal(seen.recovery.length, 0);
  }
});

// --- edit guard -------------------------------------------------------------

const GET = "GET /v1/pages/p1";
const stamped = (at) => () => reply({ ...page("p1"), last_edited_time: at });
/** What notion_request does: the guard, then the write. */
const guarded = async (req, expected) => {
  await checkEditGuard(env, req, expected);
  return run(req);
};
const patch = (path = "/v1/pages/p1") => ({ method: "PATCH", path, body: { archived: false } });

test("guard: a match to the minute sends the PATCH, for the page and its markdown", async () => {
  for (const path of ["/v1/pages/p1", "/v1/pages/p1/markdown"]) {
    for (const expected of ["2026-11-28T12:00:00.000Z", "2026-11-28T12:00:42Z", "2026-11-28T06:00:00-06:00"]) {
      const seen = await notion({ [GET]: stamped("2026-11-28T12:00:00.000Z"), [`PATCH ${path}`]: () => reply({ id: "p1" }) }, () =>
        guarded(patch(path), expected),
      );
      assert.deepEqual(seen.calls.map((c) => c.key), [GET, `PATCH ${path}`], `${path} ${expected}`);
    }
  }
});

test("guard: a changed page is class=conflict, names the current time, and sends no PATCH", async () => {
  const seen = await notion({ [GET]: stamped("2026-11-28T12:01:00.000Z") }, async () => {
    await assert.rejects(
      guarded(patch(), "2026-11-28T12:00:00.000Z"),
      /last_edited_time is 2026-11-28T12:01:00\.000Z.*Nothing was sent; read the page again before editing\. \[class=conflict/,
    );
  });
  assert.deepEqual(seen.calls.map((c) => c.key), [GET]);
});

test("guard: any other method or path, and an unreadable time, are refused with nothing sent", async () => {
  const refused = [
    { method: "GET", path: "/v1/pages/p1" },
    { method: "POST", path: "/v1/pages" },
    { method: "DELETE", path: "/v1/pages/p1" },
    { method: "PATCH", path: "/v1/blocks/p1" },
    { method: "PATCH", path: "/v1/data_sources/p1" },
    { method: "PATCH", path: "/v1/pages/p1/properties/x" },
    { method: "PATCH", path: "/v1/pages/.." },
  ];
  const seen = await notion({}, async () => {
    for (const req of refused) {
      await assert.rejects(guarded(req, "2026-11-28T12:00:00.000Z"), /only works on PATCH.*Nothing was sent/, `${req.method} ${req.path}`);
    }
    for (const bad of ["", "yesterday", "2026-11-28", "2026-11-28T12:00:00", "2026-13-40T99:00:00Z"]) {
      await assert.rejects(guarded(patch(), bad), /ISO 8601.*Nothing was sent/, bad);
    }
  });
  assert.equal(seen.calls.length, 0);
});

test("guard: a failed read of the page fails the call with its error and sends no PATCH", async () => {
  const seen = await notion({ [GET]: () => reply({ code: "object_not_found", message: "gone" }, 404) }, async () => {
    await assert.rejects(guarded(patch(), "2026-11-28T12:00:00.000Z"), /Notion API 404 object_not_found: gone/);
  });
  assert.deepEqual(seen.calls.map((c) => c.key), [GET]);
});

test("guard: a PATCH refused with a 429 is checked again before it is re-sent", async () => {
  const PATCH = "PATCH /v1/pages/p1";
  const limited = () => new Response(JSON.stringify({ code: "rate_limited", message: "slow down" }), { status: 429, headers: { "Retry-After": "0" } });
  const expected = "2026-11-28T12:00:00.000Z";
  // Unchanged during the wait: the PATCH goes again.
  let n = 0;
  const same = await notion({ [GET]: stamped(expected), [PATCH]: () => (n++ ? reply({ id: "p1" }) : limited()) }, async () => {
    assert.deepEqual(await run(await guardEdit(env, patch(), expected)), { id: "p1" });
  });
  assert.deepEqual(same.calls.map((c) => c.key), [GET, PATCH, GET, PATCH]);
  // Edited during the wait: class=conflict, and the PATCH is not re-sent.
  let at = expected;
  const changed = await notion(
    { [GET]: () => reply({ ...page("p1"), last_edited_time: at }), [PATCH]: () => ((at = "2026-11-28T12:01:00.000Z"), limited()) },
    async () => {
      await assert.rejects(run(await guardEdit(env, patch(), expected)), /last_edited_time is 2026-11-28T12:01:00\.000Z.*\[class=conflict/);
    },
  );
  assert.deepEqual(changed.calls.map((c) => c.key), [GET, PATCH, GET]);
});

test("guard: without expect_last_edited_time nothing extra is read", async () => {
  const seen = await notion({ "PATCH /v1/pages/p1": () => reply({ id: "p1" }) }, () => guarded(patch(), undefined));
  assert.deepEqual(seen.calls.map((c) => c.key), ["PATCH /v1/pages/p1"]);
});
