// Error hints through the real Worker and MCP, against the mock Notion (test/mock-notion.ts): an
// unknown property name in a query or a page update gets the data source's names and the closest
// one; a Notion link as the whole path is refused with the reads to make.
//   SMOKE_MCP_URL=http://127.0.0.1:8788/mcp node test/hint-e2e.mjs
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

const mcp = new Client({ name: "notion-mcp-hint-e2e", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(URL_)));

const typo = await call({
  method: "POST",
  path: "/v1/data_sources/mock-status/query",
  body: { filter: { property: "Statuss", status: { equals: "Ship" } } },
});
check(
  "unknown property: Notion's error plus the properties and the closest name",
  typo.isError &&
    typo.text.includes("Could not find property with name or id: Statuss") &&
    typo.text.includes("Properties in this data source: Name, Status.") &&
    typo.text.includes('Closest to "Statuss": Status'),
  typo.text.slice(0, 300),
);

const update = await call({ method: "PATCH", path: "/v1/pages/mock-status-row", body: { properties: { Stauts: { status: { name: "Ship" } } } } });
check(
  "unknown property in a page update: the properties and the closest name",
  update.isError &&
    update.text.includes("Could not find property with name or id: Stauts") &&
    update.text.includes("Properties in this data source: Name, Status.") &&
    update.text.includes('Closest to "Stauts": Status'),
  update.text.slice(0, 300),
);

const hex = "0b1f4c2a9d3e4a718f256c0d1e2f3a4b";
const link = await call({ method: "GET", path: `https://app.notion.com/p/${hex}` });
check(
  "a Notion link as the path is refused with the reads to make",
  link.isError && link.text.includes("GET /v1/pages/0b1f4c2a-9d3e-4a71-8f25-6c0d1e2f3a4b/markdown") && link.text.includes("Nothing was sent."),
  link.text.slice(0, 200),
);

await mcp.close();
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
