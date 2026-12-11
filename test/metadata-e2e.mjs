// Tool titles, annotations and 2026-07-28 cache hints through the real Worker (mock Notion).
//   SMOKE_MCP_URL=http://127.0.0.1:8788/mcp node test/metadata-e2e.mjs
// The 2025-era checks use the SDK client; the 2026-07-28 checks send raw JSON-RPC with the
// per-request _meta envelope, since that client speaks only the 2025 revisions.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const URL_ = process.env.SMOKE_MCP_URL ?? "http://127.0.0.1:8788/mcp";
const TTL = 300000;

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

// 1. 2025 era: titles and annotations; no cache fields.
const mcp = new Client({ name: "notion-mcp-metadata-e2e", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(URL_)));
const listed = await mcp.listTools();
const byName = Object.fromEntries(listed.tools.map((t) => [t.name, t]));
const want = {
  notion_find_endpoints: { title: "Find Notion endpoints", annotations: { readOnlyHint: true, openWorldHint: false } },
  notion_request: { title: "Call the Notion API", annotations: undefined },
  governance_bundle: { title: "Governance bundle", annotations: { readOnlyHint: true } }, // mock config sets GOVERNANCE_README_ID
  workspace_impact: { title: "Workspace impact", annotations: { readOnlyHint: true } }, // mock config sets both data source ids
  workspace_changes: { title: "Workspace changes", annotations: { readOnlyHint: true } }, // mock config binds CHANGES
};
for (const [name, w] of Object.entries(want)) {
  const t = byName[name];
  check(`${name} title`, t?.title === w.title, t?.title);
  check(`${name} annotations`, JSON.stringify(t?.annotations) === JSON.stringify(w.annotations), JSON.stringify(t?.annotations));
}
check("2025-era tools/list has no ttlMs", !("ttlMs" in listed) && !("cacheScope" in listed), Object.keys(listed).join(","));
await mcp.close();

// 2. 2026-07-28 era: tools/list and server/discover carry the cache hint.
const V = "2026-07-28";
const modern = async (method, id) => {
  const res = await fetch(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": V, "mcp-method": method },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": V,
          "io.modelcontextprotocol/clientInfo": { name: "notion-mcp-metadata-e2e", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const body = await res.text();
  // A JSON reply, or an SSE stream whose data line holds the response.
  const raw = res.headers.get("content-type")?.includes("event-stream")
    ? body.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop()
    : body;
  try {
    return { status: res.status, msg: JSON.parse(raw ?? "") };
  } catch {
    return { status: res.status, msg: { error: body.slice(0, 300) } };
  }
};
for (const [i, method] of ["tools/list", "server/discover"].entries()) {
  const { status, msg } = await modern(method, i + 1);
  const r = msg.result ?? {};
  check(
    `2026-07-28 ${method} cache hint`,
    r.ttlMs === TTL && r.cacheScope === "private",
    msg.result ? `ttlMs=${r.ttlMs} cacheScope=${r.cacheScope}` : `status ${status} ${JSON.stringify(msg).slice(0, 300)}`,
  );
  if (method === "tools/list") {
    const t = (r.tools ?? []).find((x) => x.name === "notion_find_endpoints");
    check("2026-07-28 tools/list carries titles", t?.title === "Find Notion endpoints", t?.title);
  }
}

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
