// workspace_impact end to end through MCP, against the mock Notion (npm run test:e2e).
//   SMOKE_MCP_URL=http://127.0.0.1:8788/mcp node test/impact-e2e.mjs
// IMPACT_EXAMPLES=<file> also writes the three example replies (high-risk database, unmapped page,
// past the reply cap) there, for the PR body.
import { writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const URL_ = process.env.SMOKE_MCP_URL ?? "http://127.0.0.1:8788/mcp";
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

const mcp = new Client({ name: "notion-mcp-impact-e2e", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(URL_)));
const tools = (await mcp.listTools()).tools.map((t) => t.name);
check("workspace_impact listed", tools.includes("workspace_impact"), tools.join(", "));

const call = async (args) => {
  const r = await mcp.callTool({ name: "workspace_impact", arguments: args });
  const raw = r.content?.[0]?.text ?? "";
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {
    /* error text */
  }
  return { isError: Boolean(r.isError), raw, json };
};
const examples = {};

const db = await call({ target: "MAP-1" });
examples["High-risk database (MAP-1)"] = db.raw;
check("database: valid JSON, errors first", db.json && Object.keys(db.json)[0] === "errors", db.raw.slice(0, 120));
check("database: risk high", db.json?.risk === "high", db.json?.risk);
check("database: writes, reads, owner job", db.json?.duties?.writes?.[0]?.ID === "R-1" && db.json?.duties?.reads?.[0]?.ID === "R-2" && db.json?.owners?.jobs?.[0]?.ID === "JOB-1");
check("database: neighbours both ways", db.json?.connects_to?.[0]?.ID === "MAP-2" && db.json?.connected_from?.[0]?.ID === "MAP-3");

const link = await call({ target: "https://app.notion.com/p/Some-Page-eeeeeeeeeeee4eee8eeeeeeeeeeeeeee" });
examples["Unmapped page"] = link.raw;
check("unmapped page: risk unmapped, no errors", link.json?.risk === "unmapped" && link.json?.errors?.length === 0, link.raw.slice(0, 200));

const parent = await call({ target: "cccccccccccc4ccc8ccccccccccccccc" });
check("row page: matched through its data source", parent.json?.target?.matched_by === "parent" && parent.json?.map_rows?.[0]?.ID === "MAP-1", parent.raw.slice(0, 200));

const big = await call({ target: "MAP-12" });
examples["Past the reply cap (MAP-12, 400 neighbours)"] = big.raw;
check("past the cap: within 24,000 chars and valid JSON", big.raw.length <= 24_000 && big.json !== null, `${big.raw.length} chars`);
check(
  "past the cap: neighbours pending, duties kept",
  JSON.stringify(big.json?.pending) === JSON.stringify({ target: "MAP-12", sections: ["neighbours"] }) && Array.isArray(big.json?.duties?.reads),
  JSON.stringify(big.json?.pending),
);
const rest = await call(big.json?.pending ?? {});
check(
  "follow-up: neighbours returned, cut list counted in errors",
  rest.raw.length <= 24_000 && rest.json?.connected_from?.length > 0 && rest.json?.errors?.some((e) => /of 400 connected_from/.test(e.message)) && !rest.json?.pending,
  rest.raw.slice(0, 200),
);

const capped = await call({ target: "MAP-7" });
check("paging cap reported in errors", capped.json?.errors?.some((e) => /5-page cap/.test(e.message)), JSON.stringify(capped.json?.errors));

const junk = await call({ target: "not a target" });
check("junk target: tool error naming the accepted forms", junk.isError && /MAP-n/.test(junk.raw), junk.raw.slice(0, 160));

if (process.env.IMPACT_EXAMPLES) writeFileSync(process.env.IMPACT_EXAMPLES, JSON.stringify(examples, null, 2));
await mcp.close();
console.log(failed ? `${failed} check(s) failed` : "all workspace_impact checks passed");
process.exit(failed ? 1 : 0);
