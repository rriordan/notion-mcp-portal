// Default formats and the compact file-link marker through the real Worker, against the mock
// Notion (test/mock-notion.ts).
//   SMOKE_MCP_URL=http://127.0.0.1:8788/mcp node test/format-e2e.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const URL_ = process.env.SMOKE_MCP_URL ?? "http://127.0.0.1:8788/mcp";

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};
const call = async (args) => {
  const r = await mcp.callTool({ name: "notion_request", arguments: args });
  const t = r.content.map((c) => c.text ?? "").join("");
  if (r.isError) throw new Error(`${args.method} ${args.path}: ${t.slice(0, 200)}`);
  return { text: t, json: JSON.parse(t) };
};

const mcp = new Client({ name: "notion-mcp-format-e2e", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(URL_)));

// 1. Row queries default to values; an explicit compact still gets page objects.
const q = { method: "POST", path: "/v1/data_sources/mock-ds/query" };
const byDefault = await call({ ...q, body: { page_size: 3 } });
const row = byDefault.json.results?.[0] ?? {};
check("a query without format returns values rows", row.props?.Name === "Row 0" && !("properties" in row), Object.keys(row).join(","));
const compact = await call({ ...q, body: { page_size: 3 }, format: "compact" });
check("format compact on a query returns page objects", compact.json.results?.[0]?.object === "page" && "properties" in compact.json.results[0]);
check("the values reply is smaller", byDefault.text.length < compact.text.length, `${byDefault.text.length} vs ${compact.text.length} chars`);

// An over-cap default query is re-fetched with a page_size sized for values rows.
const big = await call({ ...q, body: {} });
const bigCompact = await call({ ...q, body: {}, format: "compact" });
check(
  "an over-cap default query fits more rows than compact",
  big.json.page_size_reduced_to > bigCompact.json.page_size_reduced_to && big.json.results.length === big.json.page_size_reduced_to,
  `${big.json.page_size_reduced_to} vs ${bigCompact.json.page_size_reduced_to}`,
);

// 2. Compact replaces a Notion-hosted file's signed link with a marker; raw keeps it.
const p = await call({ method: "GET", path: "/v1/pages/mock-files" });
check("hosted icon gets the marker", typeof p.json.icon?.file === "string" && p.json.icon.file.startsWith("Notion-hosted file"), JSON.stringify(p.json.icon));
check("files property keeps the name", p.json.properties?.Attachments?.files?.[0]?.name === "report.pdf" && typeof p.json.properties.Attachments.files[0].file === "string");
check("external cover is unchanged", p.json.cover?.external?.url === "https://example.com/cover.png");
check("no signed link in compact", !p.text.includes("X-Amz-Signature") && !p.text.includes("expiry_time"));
const raw = await call({ method: "GET", path: "/v1/pages/mock-files", format: "raw" });
check("raw keeps the signed link", raw.json.icon?.file?.url?.includes("X-Amz-Signature"));

await mcp.close();
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
