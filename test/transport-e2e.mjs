// Transport behaviour through the real Worker and the MCP handler from `agents` (createMcpHandler):
// pins what an `agents` / @modelcontextprotocol/server upgrade could change without a type error.
// - a GET to the MCP route is a 405 with a JSON-RPC "Method not allowed" error. agents' own stateless
//   adapter answers it before the SDK sees it, so the SDK 2.4.0 `Allow: POST` header doesn't reach us.
// - a failing Notion call comes back as a tool result with isError and Notion's message, not as a
//   JSON-RPC error or a bare 500 (agents 0.34 hides error details in failed responses of its Agent class)
// - an unknown tool is refused (JSON-RPC error or isError result naming it), and the server keeps answering afterwards
//   SMOKE_MCP_URL=http://127.0.0.1:8788/mcp node test/transport-e2e.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const URL_ = process.env.SMOKE_MCP_URL ?? "http://127.0.0.1:8788/mcp";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

// Check the status before reading the body: if a transport upgrade ever accepts GET and opens an SSE
// stream, reading it would wait forever. Everything here runs under a deadline.
const ac = new AbortController();
const deadline = setTimeout(() => ac.abort(), 10_000);
let get;
let getBody = "";
let getJson;
let getErr;
try {
  get = await fetch(URL_, { method: "GET", headers: { accept: "text/event-stream" }, signal: ac.signal });
  if (get.status === 405) {
    getBody = await get.text();
    try {
      getJson = JSON.parse(getBody);
    } catch {}
  } else {
    await get.body?.cancel();
  }
} catch (e) {
  getErr = e;
} finally {
  clearTimeout(deadline);
}
check(
  "GET on the MCP route is a 405 JSON-RPC Method not allowed",
  !getErr && get.status === 405 && getJson?.jsonrpc === "2.0" && /method not allowed/i.test(getJson?.error?.message ?? ""),
  getErr ? `fetch failed: ${String(getErr?.message ?? getErr).slice(0, 120)}` : `status ${get.status}, allow "${get.headers.get("allow") ?? ""}", body ${getBody.slice(0, 120)}`,
);

const mcp = new Client({ name: "notion-mcp-transport-e2e", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(URL_)));

const tools = await mcp.listTools();
const names = tools.tools.map((t) => t.name).sort();
check("tools/list has the five tools", ["governance_bundle", "notion_find_endpoints", "notion_request", "workspace_changes", "workspace_impact"].every((n) => names.includes(n)), names.join(", "));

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
let unknownRes;
try {
  unknownRes = await mcp.callTool({ name: "no_such_tool", arguments: {} }, undefined, { timeout: 10_000 });
} catch (e) {
  unknownErr = e;
}
// Refused means a JSON-RPC error naming the tool, or an isError result naming it. A success, a timeout
// (-32001) or any other transport failure fails the check.
const unknownText = unknownRes ? (unknownRes.content ?? []).map((c) => c.text ?? "").join("") : "";
const unknownMsg = String(unknownErr?.message ?? "");
check(
  "an unknown tool is refused",
  unknownErr
    ? unknownErr.code !== -32001 && !/timed? ?out/i.test(unknownMsg) && /no_such_tool/.test(unknownMsg)
    : unknownRes?.isError === true && /no_such_tool/.test(unknownText),
  unknownErr ? `threw ${unknownErr.code ?? ""}: ${unknownMsg.slice(0, 120)}` : `result isError=${unknownRes?.isError}: ${unknownText.slice(0, 120)}`,
);

const again = await mcp.listTools();
check("the server still answers after the errors", again.tools.length === tools.tools.length);

await mcp.close();
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
