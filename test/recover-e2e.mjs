// Create recovery and the edit guard through the real Worker, against the mock Notion
// (test/mock-notion.ts). Writes time out after 900 ms; "slow-" creates answer only after 3 s.
//   SMOKE_MCP_URL=http://127.0.0.1:8788/mcp node test/recover-e2e.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const URL_ = process.env.SMOKE_MCP_URL ?? "http://127.0.0.1:8788/mcp";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};
const call = async (args) => {
  try {
    const r = await mcp.callTool({ name: "notion_request", arguments: args });
    return { isError: !!r.isError, text: r.content.map((c) => c.text ?? "").join("") };
  } catch (e) {
    return { isError: true, text: String(e?.message ?? e) };
  }
};
const count = async (route) => {
  const r = await call({ method: "GET", path: "/v1/mock/calls", format: "raw" });
  return JSON.parse(r.text).calls[route] ?? 0;
};
const create = (title) =>
  call({
    method: "POST",
    path: "/v1/pages",
    body: { parent: { data_source_id: "mock-create-ds" }, properties: { "Task name": { title: [{ text: { content: title } }] } } },
  });

const mcp = new Client({ name: "notion-mcp-recover-e2e", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(URL_)));

// Unique titles, so a mock left running from an earlier run can't supply a second match.
const run = Date.now();
const posts0 = await count("POST /v1/pages");
const landed = await create(`slow-stored ${run}`);
const posts1 = await count("POST /v1/pages");
let page = {};
try {
  page = JSON.parse(landed.text);
} catch {
  /* reported below */
}
check(
  "a timed-out create that landed returns the page",
  !landed.isError && page.recovered_after === "timeout" && /^mock-created-/.test(page.id) && /not re-sent/.test(page.note),
  landed.text.slice(0, 200),
);
check("it was created exactly once", posts1 - posts0 === 1, `${posts1 - posts0} creates`);

const dropped = await create(`slow-dropped ${run}`);
check(
  "a timed-out create that didn't land says no matching page yet",
  dropped.isError && /class=timeout.*no matching page yet\. It may still land/.test(dropped.text),
  dropped.text.slice(-200),
);
check("it too was sent once", (await count("POST /v1/pages")) - posts1 === 1);

const GUARDED = "/v1/pages/mock-guarded";
const current = JSON.parse((await call({ method: "GET", path: GUARDED })).text).last_edited_time;
const patch = (expected) =>
  call({ method: "PATCH", path: GUARDED, body: { archived: false }, expect_last_edited_time: expected });
const patches0 = await count(`PATCH ${GUARDED}`);
const stale = await patch("2025-01-01T00:00:00.000Z");
check("a stale time is class=conflict", stale.isError && /class=conflict/.test(stale.text) && stale.text.includes(current), stale.text.slice(0, 200));
check("and sends no PATCH", (await count(`PATCH ${GUARDED}`)) === patches0);
const fresh = await patch(current);
check("the current time sends it", !fresh.isError && (await count(`PATCH ${GUARDED}`)) === patches0 + 1, fresh.text.slice(0, 160));

// dry_run: a create is previewed, never sent.
const creates0 = await count("POST /v1/pages");
const dry = await call({
  method: "POST",
  path: "/v1/pages",
  body: { parent: { data_source_id: "mock-create-ds" }, properties: { "Task name": { title: [{ text: { content: `dry ${run}` } }] } } },
  dry_run: true,
});
let preview = {};
try {
  preview = JSON.parse(dry.text);
} catch {
  /* reported below */
}
check(
  "a dry-run create returns the preview",
  !dry.isError && preview.dry_run === true && preview.sent === false && preview.operation_id === "post-page" && preview.checks?.spec === "clean",
  dry.text.slice(0, 200),
);
check("and leaves the mock with no POST", (await count("POST /v1/pages")) === creates0);

await mcp.close();
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
