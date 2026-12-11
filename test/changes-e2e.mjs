// notion-hooks receiver + workspace_changes end to end, against the mock Notion and a local D1
// (npm run test:e2e; the mock entry routes /notion to the receiver).
//   SMOKE_MCP_URL=http://127.0.0.1:8788/mcp node test/changes-e2e.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { event, sign } from "./fixtures/changes.ts";

const URL_ = process.env.SMOKE_MCP_URL ?? "http://127.0.0.1:8788/mcp";
const HOOK = URL_.replace(/\/mcp$/, "/notion/mock-path-secret");
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};
const hook = async (body, headers = {}) =>
  (await fetch(HOOK, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })).status;
const signed = async (obj, token) => {
  const body = JSON.stringify(obj);
  return hook(body, { "x-notion-signature": await sign(body, token) });
};

const TOKEN = `secret_e2e_${Date.now()}`;
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ROW_PAGE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const LOOSE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const now = new Date();
const at = (minAgo) => new Date(now.getTime() - minAgo * 60_000).toISOString();

check("verification post stored", (await hook(JSON.stringify({ verification_token: TOKEN }))) === 200);
const e1 = event("evt-1", "data_source.schema_updated", A, "data_source", at(30));
check("signed event refused before Robert confirms the token", (await signed(e1, TOKEN)) === 401);

const mcp = new Client({ name: "notion-mcp-changes-e2e", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(URL_)));
const tools = (await mcp.listTools()).tools.map((t) => t.name);
check("workspace_changes listed", tools.includes("workspace_changes"), tools.join(", "));

// Robert's confirm step is one SQL line; the mock exposes the same statement for this test.
check("token confirmed (test route)", (await fetch(URL_.replace(/\/mcp$/, "/__confirm"), { method: "POST", body: TOKEN })).status === 200);

check("signed event stored", (await signed(e1, TOKEN)) === 200);
check("redelivery accepted", (await signed(e1, TOKEN)) === 200);
check("row page event stored", (await signed(event("evt-2", "page.content_updated", ROW_PAGE, "page", at(20)), TOKEN)) === 200);
check("loose page event stored", (await signed(event("evt-3", "page.created", LOOSE, "page", at(10)), TOKEN)) === 200);
check("unsigned event refused", (await hook(JSON.stringify(event("evt-4", "page.created", LOOSE, "page", at(5))))) === 401);
check("wrong key refused", (await signed(event("evt-5", "page.created", LOOSE, "page", at(5)), "wrong")) === 401);
check("second verification post refused once confirmed", (await hook(JSON.stringify({ verification_token: "late" }))) === 401);
check("wrong secret path 404", (await fetch(HOOK + "x", { method: "POST", body: "{}" })).status === 404);
check("bare /notion 404", (await fetch(URL_.replace(/\/mcp$/, "/notion"), { method: "POST", body: "{}" })).status === 404);
// Real D1: one entity with two event types, the types and until filters.
check("second type on the row page stored", (await signed(event("evt-6", "page.properties_updated", ROW_PAGE, "page", at(15)), TOKEN)) === 200);

const r = await mcp.callTool({ name: "workspace_changes", arguments: { since: at(60) } });
const raw = r.content?.[0]?.text ?? "";
let out = null;
try {
  out = JSON.parse(raw);
} catch {
  /* error text */
}
check("reply is JSON with errors first", out && Object.keys(out)[0] === "errors" && out.errors.length === 0, raw.slice(0, 200));
const byId = Object.fromEntries((out?.changes ?? []).map((c) => [c.id, c]));
check("data source change mapped directly", byId[A]?.matched_by === "direct" && byId[A].map_rows.includes("MAP-1"), JSON.stringify(byId[A]));
check("row page change mapped through its parent", byId[ROW_PAGE]?.matched_by === "parent", JSON.stringify(byId[ROW_PAGE]));
check("loose page unmapped", out?.unmapped?.count === 1 && out.unmapped.ids[0] === LOOSE, JSON.stringify(out?.unmapped));
check("redelivery counted once", out?.counts?.["data_source.schema_updated"] === 1, JSON.stringify(out?.counts));
check("GROUP_CONCAT DISTINCT on D1: both types, two events", JSON.stringify(byId[ROW_PAGE]?.types) === JSON.stringify(["page.content_updated", "page.properties_updated"]) && byId[ROW_PAGE]?.events === 2, JSON.stringify(byId[ROW_PAGE]));
const narrow = JSON.parse((await mcp.callTool({ name: "workspace_changes", arguments: { since: at(60), until: at(17), types: ["page.content_updated"] } })).content[0].text);
check("types and until filters on D1", JSON.stringify(narrow.counts) === JSON.stringify({ "page.content_updated": 1 }) && narrow.changes.length === 1, JSON.stringify(narrow.counts));
const bad = await mcp.callTool({ name: "workspace_changes", arguments: { since: "yesterday" } });
check("bad since is a tool error", bad.isError === true);

await mcp.close();
console.log(failed ? `${failed} check(s) failed` : "all workspace_changes checks passed");
process.exit(failed ? 1 : 0);
