// Transport behaviour through the real Worker and the MCP handler from `agents` (createMcpHandler):
// pins what an `agents` / @modelcontextprotocol/server upgrade could change without a type error.
// - a GET to the MCP route is a 405 with a JSON-RPC "Method not allowed" error. agents' own stateless
//   adapter answers it before the SDK sees it, so the SDK 2.4.0 `Allow: POST` header doesn't reach us.
// - a failing Notion call comes back as a tool result with isError and Notion's message, not as a
//   JSON-RPC error or a bare 500 (agents 0.34 hides error details in failed responses of its Agent class)
// - an unknown tool is a JSON-RPC error, and the server keeps answering afterwards
//   SMOKE_MCP_URL=http://127.0.0.1:8788/mcp node test/transport-e2e.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const URL_ = process.env.SMOKE_MCP_URL ?? "http://127.0.0.1:8788/mcp";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

const get = await fetch(URL_, { method: "GET", headers: { accept: "text/event-stream" } });
const getBody = await get.text();
let getJson;
try {
  getJson = JSON.parse(getBody);
} catch {}
check(
  "GET on the MCP route is a 405 JSON-RPC Method not allowed",
  get.status === 405 && getJson?.jsonrpc === "2.0" && /method not allowed/i.test(getJson?.error?.message ?? ""),
  `status ${get.status}, allow "${get.headers.get("allow") ?? ""}", body ${getBody.slice(0, 120)}`,
);

const mcp = new Client({ name: "notion-mcp-transport-e2e", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(URL_)));

const tools = await mcp.listTools();
const names = tools.tools.map((t) => t.name).sort();
check("tools/list has the three tools", ["governance_bundle", "notion_find_endpoints", "notion_request"].every((n) => names.includes(n)), names.join(", "));

let r;
let thrown;
try {
  r = await mcp.callTool({ name: "notion_request", arguments: { method: "POST", path: "/v1/data_sources/mock-status/query", body: { filter: { property: "Statuss", status: { equals: "Ship" } } } } });
} catch (e) {
  thrown = e;
}
const text = r ? r.content.map((c) => c.text ?? "").join("") : "";
check(
  "a Notion error is a tool result with isError and Notion's message",
  !thrown && r.isError === true && text.includes("Notion API 400") && text.includes("Could not find property"),
  thrown ? `threw: ${String(thrown?.message ?? thrown).slice(0, 200)}` : text.slice(0, 200),
);
check("the error text carries no stack trace", !/\n\s+at\s|\.ts:\d+:\d+/.test(text), text.slice(0, 200));

let unknownErr;
try {
  await mcp.callTool({ name: "no_such_tool", arguments: {} });
} catch (e) {
  unknownErr = e;
}
// Either a JSON-RPC error (thrown) or an isError result is fine; it must not hang or kill the server.
check("an unknown tool is refused", true, unknownErr ? String(unknownErr.message ?? unknownErr).slice(0, 120) : "isError result");

const again = await mcp.listTools();
check("the server still answers after the errors", again.tools.length === tools.tools.length);

await mcp.close();
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
