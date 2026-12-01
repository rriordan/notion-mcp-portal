// Run with: npm test
// Regression test: an agent asked for GET /v1/pages/{id}/markdown with a database id and got
// "400 validation_error: Provided ID … is a database, not a page". The error now says where the
// rows are: the database's data source id, looked up once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { notionRequest, resetSchemaStateForTests } from "../src/notion.ts";
import { closestName, unknownPropertyIn } from "../src/props.ts";
import { errorTag } from "../src/retry.ts";

const DB = "fa4a3692-1dad-411e-84e4-d8c7eeb0d664";
const isDatabase = () =>
  new Response(
    JSON.stringify({ object: "error", code: "validation_error", message: `Provided ID ${DB} is a database, not a page. Use the retrieve database API instead.` }),
    { status: 400 },
  );

async function withFetch(handler, fn) {
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  console.log = () => {};
  globalThis.fetch = handler;
  try {
    resetSchemaStateForTests();
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    resetSchemaStateForTests();
  }
}

test("a database id sent to a page endpoint gets its data source id in the error", async () => {
  const seen = [];
  await withFetch(
    async (url) => {
      seen.push(new URL(url).pathname);
      return seen.length === 1
        ? isDatabase()
        : new Response(JSON.stringify({ object: "database", id: DB, data_sources: [{ id: "f0ec65d3-696a-477e-973f-5b1271b86b32", name: "Activity Log" }] }), { status: 200 });
    },
    async () => {
      await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "GET", path: `/v1/pages/${DB.replace(/-/g, "")}/markdown` }), (e) => {
        assert.match(e.message, /is a database, not a page/);
        assert.match(e.message, /POST \/v1\/data_sources\/f0ec65d3-696a-477e-973f-5b1271b86b32\/query/);
        assert.match(e.message, /Activity Log/);
        assert.match(e.message, /class=invalid_request/);
        return true;
      });
    },
  );
  assert.deepEqual(seen, [`/v1/pages/${DB.replace(/-/g, "")}/markdown`, `/v1/databases/${DB}`]);
});

test("if the database lookup fails, the error still says how to find the rows", async () => {
  let n = 0;
  await withFetch(
    async () => (++n === 1 ? isDatabase() : new Response(JSON.stringify({ object: "error", code: "object_not_found", message: "no" }), { status: 404 })),
    async () => {
      await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "GET", path: `/v1/pages/${DB}` }), (e) => {
        assert.match(e.message, new RegExp(`GET /v1/databases/${DB}`));
        assert.match(e.message, /data_sources/);
        return true;
      });
    },
  );
  assert.equal(n, 2);
});

test("a database with no data sources still gets the generic hint", async () => {
  let n = 0;
  await withFetch(
    async () => (++n === 1 ? isDatabase() : new Response(JSON.stringify({ object: "database", id: DB, data_sources: [] }), { status: 200 })),
    async () => {
      await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "GET", path: `/v1/pages/${DB}` }), (e) => {
        assert.match(e.message, new RegExp(`GET /v1/databases/${DB}`));
        assert.doesNotMatch(e.message, /Its rows:/);
        return true;
      });
    },
  );
  assert.equal(n, 2);
});

// --- unknown property names (1.14.0) ------------------------------------------------------------
const DS = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const SCHEMA = {
  object: "data_source",
  id: DS,
  properties: {
    Task: { id: "title", name: "Task", type: "title" },
    Status: { id: "a%3Ab", name: "Status", type: "status" },
    Due: { id: "d", name: "Due", type: "date" },
  },
};
const ROW = "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b";
const PAGE = { object: "page", id: ROW, parent: { type: "data_source_id", data_source_id: DS, database_id: DB }, properties: {} };
const invalid = (message) => new Response(JSON.stringify({ object: "error", code: "validation_error", message }), { status: 400 });

/**
 * A fake Notion: GET of the data source answers `schema` (or fails), GET of a database lists
 * `dataSources`, GET of a page answers `page` (or fails with `pageStatus`), every other call gets `message`.
 */
function fakeNotion(message, { schema = SCHEMA, schemaStatus = 200, seen = [], page = PAGE, pageStatus = 200, dataSources = [{ id: DS }] } = {}) {
  return async (url, init) => {
    seen.push(`${init.method} ${new URL(url).pathname}`);
    if (init.method === "GET") {
      if (new URL(url).pathname.startsWith("/v1/databases/")) {
        return new Response(JSON.stringify({ object: "database", id: DB, data_sources: dataSources }), { status: 200 });
      }
      if (new URL(url).pathname.startsWith("/v1/pages/")) {
        return pageStatus === 200
          ? new Response(JSON.stringify(page), { status: 200 })
          : new Response(JSON.stringify({ object: "error", code: "object_not_found", message: "no page" }), { status: pageStatus });
      }
      return schemaStatus === 200
        ? new Response(JSON.stringify(schema), { status: 200 })
        : new Response(JSON.stringify({ object: "error", code: "object_not_found", message: "no" }), { status: schemaStatus });
    }
    return invalid(message);
  };
}

const QUERY = { method: "POST", path: `/v1/data_sources/${DS}/query`, body: { filter: { property: "Statuss", status: { equals: "Done" } } } };

for (const [form, message, call, closest] of [
  ["Could not find property", "Could not find property with name or id: Statuss", QUERY, 'Closest to "Statuss": Status.'],
  [
    "filter_properties invalid attribute",
    `The schema for the data source with the following ID is malformed: ${DS}. The provided filter_properties contains an invalid attribute: Tsk.`,
    { method: "POST", path: `/v1/data_sources/${DS}/query`, query: { filter_properties: ["Status", "Tsk"] } },
    'Closest to "Tsk": Task.',
  ],
  [
    "filter_properties invalid attribute, backticked (Notion's wording as of 2026-11-30)",
    `The schema for the data source with the following ID is malformed: ${DS}. The provided \`filter_properties\` contains an invalid attribute: Tsk.`,
    { method: "POST", path: `/v1/data_sources/${DS}/query`, query: { filter_properties: ["Status", "Tsk"] } },
    'Closest to "Tsk": Task.',
  ],
  [
    "is not a property that exists",
    "Dew is not a property that exists.",
    { method: "POST", path: "/v1/pages", body: { parent: { data_source_id: DS }, properties: { Dew: { date: { start: "2026-12-01" } } } } },
    'Closest to "Dew": Due.',
  ],
]) {
  test(`unknown property (${form}): the error lists the properties and the closest name`, async () => {
    await withFetch(fakeNotion(message), async () => {
      await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, call), (e) => {
        assert.ok(e.message.includes(message), e.message);
        assert.ok(e.message.includes(" Properties in this data source: Task, Status, Due."), e.message);
        assert.ok(e.message.includes(closest), e.message);
        return true;
      });
    });
  });
}

test("unknown property: a case-only difference names the right case; a PATCH of the data source is covered", async () => {
  await withFetch(fakeNotion("Could not find property with name or id: status"), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "PATCH", path: `/v1/data_sources/${DS}`, body: { properties: { status: { name: "S" } } } }), (e) =>
      e.message.includes('Closest to "status": Status.'),
    );
  });
});

test("unknown property: a database query is resolved to its one data source", async () => {
  const seen = [];
  await withFetch(fakeNotion("Could not find property with name or id: Statuss", { seen }), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { ...QUERY, path: `/v1/databases/${DB}/query` }), (e) => e.message.includes('Closest to "Statuss": Status.'));
  });
  assert.deepEqual(seen, [`POST /v1/databases/${DB}/query`, `GET /v1/databases/${DB}`, `GET /v1/data_sources/${DS}`]);
});

test("unknown property: nothing near gets the list but no Closest", async () => {
  await withFetch(fakeNotion("Could not find property with name or id: Budget"), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, QUERY), (e) => {
      assert.ok(e.message.includes("Properties in this data source: Task, Status, Due."), e.message);
      assert.doesNotMatch(e.message, /Closest/);
      return true;
    });
  });
});

test("unknown property: more than 40 properties are listed as the first 40 and a count", async () => {
  const properties = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`P${i}`, { id: `p${i}`, name: `P${i}`, type: "number" }]));
  await withFetch(fakeNotion("Could not find property with name or id: Q", { schema: { object: "data_source", properties } }), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, QUERY), (e) => e.message.includes("P38, P39, and 5 more."));
  });
});

test("unknown property: if the schema can't be read, the error is exactly what it was", async () => {
  const message = "Could not find property with name or id: Statuss";
  await withFetch(fakeNotion(message, { schemaStatus: 404 }), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, QUERY), (e) => {
      assert.equal(
        e.message,
        `Notion API 400 validation_error: ${message}${errorTag(400, "validation_error", null, true)} For this endpoint's parameters and body schema, call notion_find_endpoints with operation_id=query-data-source.`,
      );
      return true;
    });
  });
});

test("unknown property: two errors in a row read the schema once (cache)", async () => {
  const seen = [];
  await withFetch(fakeNotion("Could not find property with name or id: Statuss", { seen }), async () => {
    for (let i = 0; i < 2; i++) await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, QUERY), (e) => e.message.includes("Closest"));
  });
  assert.deepEqual(seen, [`POST /v1/data_sources/${DS}/query`, `GET /v1/data_sources/${DS}`, `POST /v1/data_sources/${DS}/query`]);
});

test("unknown property: a 400 on another endpoint is unchanged and reads nothing", async () => {
  const seen = [];
  await withFetch(fakeNotion("Could not find property with name or id: Statuss", { seen }), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "PATCH", path: "/v1/blocks/abc", body: { paragraph: {} } }), (e) => !/Properties in this data source/.test(e.message));
  });
  assert.deepEqual(seen, ["PATCH /v1/blocks/abc"]);
});

// --- unknown property names on page updates and database_id creates (1.15.0) ---------------------
const UPDATE = { method: "PATCH", path: `/v1/pages/${ROW}`, body: { properties: { Statuss: { status: { name: "Done" } } } } };

test("unknown property: a page update reads the page once and gets the list and the closest name", async () => {
  const seen = [];
  await withFetch(fakeNotion("Could not find property with name or id: Statuss", { seen }), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, UPDATE), (e) => {
      assert.ok(e.message.includes("Properties in this data source: Task, Status, Due."), e.message);
      assert.ok(e.message.includes('Closest to "Statuss": Status.'), e.message);
      return true;
    });
  });
  assert.deepEqual(seen, [`PATCH /v1/pages/${ROW}`, `GET /v1/pages/${ROW}`, `GET /v1/data_sources/${DS}`]);
});

test("unknown property: a page update under an older database_id-only parent resolves its one data source", async () => {
  const seen = [];
  const page = { ...PAGE, parent: { type: "database_id", database_id: DB } };
  await withFetch(fakeNotion("Dew is not a property that exists.", { seen, page }), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, UPDATE), (e) => e.message.includes('Closest to "Dew": Due.'));
  });
  assert.deepEqual(seen, [`PATCH /v1/pages/${ROW}`, `GET /v1/pages/${ROW}`, `GET /v1/databases/${DB}`, `GET /v1/data_sources/${DS}`]);
});

for (const [why, opts] of [
  ["a page whose parent is a page", { page: { ...PAGE, parent: { type: "page_id", page_id: DB } } }],
  ["a page that can't be read", { pageStatus: 404 }],
]) {
  test(`unknown property: ${why} keeps the error exactly as it was`, async () => {
    const message = "Could not find property with name or id: Statuss";
    const seen = [];
    await withFetch(fakeNotion(message, { ...opts, seen }), async () => {
      await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, UPDATE), (e) => {
        assert.ok(e.message.startsWith(`Notion API 400 validation_error: ${message}${errorTag(400, "validation_error", null, true)}`), e.message);
        assert.doesNotMatch(e.message, /Properties in this data source|Closest/);
        return true;
      });
    });
    assert.deepEqual(seen, [`PATCH /v1/pages/${ROW}`, `GET /v1/pages/${ROW}`]);
  });
}

test("unknown property: each page-update error reads the page and the schema once, live", async () => {
  // A page update that sets properties is a schema write (it can add a select option), so it
  // clears the schema cache: the second error reads the schema again, and nothing more.
  const seen = [];
  await withFetch(fakeNotion("Could not find property with name or id: Statuss", { seen }), async () => {
    for (let i = 0; i < 2; i++) await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, UPDATE), (e) => e.message.includes("Closest"));
  });
  const one = [`PATCH /v1/pages/${ROW}`, `GET /v1/pages/${ROW}`, `GET /v1/data_sources/${DS}`];
  assert.deepEqual(seen, [...one, ...one]);
});

test("unknown property: a page update's sub-paths are not page updates", async () => {
  const seen = [];
  await withFetch(fakeNotion("Could not find property with name or id: Statuss", { seen }), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "PATCH", path: `/v1/pages/${ROW}/markdown`, body: { markdown: "x" } }), (e) => !/Closest/.test(e.message));
  });
  assert.deepEqual(seen, [`PATCH /v1/pages/${ROW}/markdown`]);
});

const CREATE_IN_DB = { method: "POST", path: "/v1/pages", body: { parent: { database_id: DB }, properties: { Dew: { date: { start: "2026-12-01" } } } } };

test("unknown property: a create under a database_id parent is resolved to its one data source", async () => {
  const seen = [];
  await withFetch(fakeNotion("Dew is not a property that exists.", { seen }), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, CREATE_IN_DB), (e) => e.message.includes('Closest to "Dew": Due.'));
  });
  assert.deepEqual(seen, ["POST /v1/pages", `GET /v1/databases/${DB}`, `GET /v1/data_sources/${DS}`]);
});

test("unknown property: a create under a database with two data sources gets no hint", async () => {
  await withFetch(fakeNotion("Dew is not a property that exists.", { dataSources: [{ id: DS }, { id: "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a" }] }), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, CREATE_IN_DB), (e) => !/Properties in this data source/.test(e.message));
  });
});

test("unknown property: a hint whose reads run past the budget leaves Notion's error as it was", async () => {
  const fake = fakeNotion("Could not find property with name or id: Statuss");
  // The page read answers (404) only after 200 ms; the hint budget is 50 ms.
  const slow = async (url, init) =>
    init.method === "GET" && new URL(url).pathname.startsWith("/v1/pages/")
      ? new Promise((resolve) => setTimeout(() => resolve(new Response(JSON.stringify({ object: "error", code: "object_not_found", message: "no" }), { status: 404 })), 200))
      : fake(url, init);
  await withFetch(slow, async () => {
    resetSchemaStateForTests(50);
    const started = Date.now();
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, UPDATE), (e) => {
      assert.match(e.message, /Could not find property with name or id: Statuss/);
      assert.doesNotMatch(e.message, /Properties in this data source/);
      return true;
    });
    assert.ok(Date.now() - started < 180, `took ${Date.now() - started} ms`);
    // Let the late read finish while the fake is still in place.
    await new Promise((r) => setTimeout(r, 250));
  });
});

// --- a Notion link as the whole path (1.14.0) ----------------------------------------------------
const PAGE_HEX = "0b1f4c2a9d3e4a718f256c0d1e2f3a4b";
const PAGE_ID = "0b1f4c2a-9d3e-4a71-8f25-6c0d1e2f3a4b";
const BLOCK_HEX = "2d3e4f5a6b7c4d8e9f0a1b2c3d4e5f6a";
const BLOCK_ID = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a";

test("a Notion link as the path is refused with the reads to make, and nothing is sent", async () => {
  const seen = [];
  await withFetch(fakeNotion("x", { seen }), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "GET", path: `https://app.notion.com/p/${PAGE_HEX}` }), (e) => {
      assert.equal(
        e.message,
        `That is a Notion link, not an API path. Read the page with GET /v1/pages/${PAGE_ID}/markdown, or GET /v1/pages/${PAGE_ID} for its properties. Nothing was sent.`,
      );
      return true;
    });
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "GET", path: `https://www.notion.so/Roadmap-${PAGE_HEX}#${BLOCK_HEX}` }), (e) => {
      assert.match(e.message, /^That is a Notion link, not an API path\./);
      assert.ok(e.message.includes(`GET /v1/blocks/${BLOCK_ID}/children`), e.message);
      assert.match(e.message, /Nothing was sent\.$/);
      return true;
    });
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "GET", path: "https://example.com/v1/pages/x" }), (e) => {
      assert.equal(e.message, 'Path must start with /v1/ (got "https://example.com/v1/pages/x")');
      return true;
    });
  });
  assert.deepEqual(seen, []);
});

// --- review fixes (1.14.0) -----------------------------------------------------------------------
const withProps = (...names) => ({ object: "data_source", id: DS, properties: Object.fromEntries(names.map((n, i) => [n, { id: `p${i}`, name: n, type: "rich_text" }])) });

/** GETs of the data source answer `schemas` in turn (the last one repeats); other calls get `message`. */
function schemaSequence(message, schemas, seen) {
  let i = 0;
  return async (url, init) => {
    seen.push(`${init.method} ${new URL(url).pathname}`);
    if (init.method === "GET") return new Response(JSON.stringify(schemas[Math.min(i++, schemas.length - 1)]), { status: 200 });
    return invalid(message);
  };
}

test("unknown property: a cached schema that still has the rejected name is read again live", async () => {
  const seen = [];
  const call = { ...QUERY, body: { filter: { property: "Status", status: { equals: "Done" } } } };
  await withFetch(schemaSequence("Could not find property with name or id: Status", [withProps("Task", "Status", "Due"), withProps("Task", "State", "Due")], seen), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, call), (e) => {
      assert.ok(e.message.includes(" Properties in this data source: Task, State, Due."), e.message);
      assert.ok(!e.message.includes("Closest to \"Status\": Status."), e.message);
      return true;
    });
  });
  assert.deepEqual(seen.filter((s) => s.startsWith("GET")).length, 2);
});

test("unknown property: if the live read still has the rejected name, the error is unchanged", async () => {
  const seen = [];
  const message = "Could not find property with name or id: Status";
  const call = { ...QUERY, body: { filter: { property: "Status", status: { equals: "Done" } } } };
  await withFetch(schemaSequence(message, [withProps("Task", "Status", "Due")], seen), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, call), (e) => {
      assert.equal(
        e.message,
        `Notion API 400 validation_error: ${message}${errorTag(400, "validation_error", null, true)} For this endpoint's parameters and body schema, call notion_find_endpoints with operation_id=query-data-source.`,
      );
      return true;
    });
  });
  assert.deepEqual(seen.filter((s) => s.startsWith("GET")).length, 2);
});

test("unknown property: names holding '.' or ':' are kept whole; only known Notion prefixes are stripped", async () => {
  assert.equal(unknownPropertyIn("QA.Statuss is not a property that exists."), "QA.Statuss");
  assert.equal(unknownPropertyIn("Work: Statuss is not a property that exists."), "Work: Statuss");
  assert.equal(unknownPropertyIn("Dew is not a property that exists."), "Dew");
  assert.equal(unknownPropertyIn("body failed validation: Dew is not a property that exists."), "Dew");
  assert.equal(unknownPropertyIn("Invalid property: Dew is not a property that exists."), "Dew");
  assert.equal(unknownPropertyIn("Could not find property with name or id: Statuss"), "Statuss");
  assert.equal(unknownPropertyIn("The provided filter_properties contains an invalid attribute: Tsk."), "Tsk.");
  assert.equal(unknownPropertyIn("The provided `filter_properties` contains an invalid attribute: Tsk."), "Tsk.");
  const call = { method: "POST", path: "/v1/pages", body: { parent: { data_source_id: DS }, properties: { "Work: Statuss": { status: { name: "x" } } } } };
  await withFetch(schemaSequence("Work: Statuss is not a property that exists.", [withProps("Task", "Work: Status")], []), async () => {
    await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, call), (e) => e.message.includes('Closest to "Work: Statuss": Work: Status.'));
  });
});

test("closestName: no suggestion for a name over 100 characters; far-off lengths are skipped", () => {
  assert.equal(closestName(["Status"], "S".repeat(101)), undefined);
  const started = Date.now();
  assert.equal(closestName(Array.from({ length: 200 }, (_, i) => `${"y".repeat(5000)}${i}`), "Status"), undefined);
  assert.ok(Date.now() - started < 200, `took ${Date.now() - started} ms`);
  assert.equal(closestName(["Status", "Due"], "Statsu"), "Status");
});

test("other 400s get no extra lookup", async () => {
  let n = 0;
  await withFetch(
    async () => {
      n++;
      return new Response(JSON.stringify({ object: "error", code: "validation_error", message: "body.x should be not present" }), { status: 400 });
    },
    async () => {
      await assert.rejects(notionRequest({ NOTION_TOKEN: "t" }, { method: "POST", path: "/v1/data_sources/x/query", body: { x: 1 } }), (e) => !/data_sources\[\]/.test(e.message));
    },
  );
  assert.equal(n, 1);
});
