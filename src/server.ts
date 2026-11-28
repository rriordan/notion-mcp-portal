/**
 * Notion API MCP server (direct tools, no sandbox). Works on the Workers Free plan.
 *
 *   notion_find_endpoints -> keyword search over the Notion OpenAPI spec; pass
 *                            operation_id to get that endpoint's full parameter/body schema
 *   notion_request        -> call any Notion API endpoint (method, path, query, body)
 *
 * Security: a valid Cloudflare Access JWT is required on every request; the Notion
 * token is a Worker secret and never reaches the model.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import { BETA_FLAGS } from "./beta";
import { hoistFilterProperties, parseBody } from "./body";
import { type Env, NOTION_NOTES, type Spec, gate, notionRequest, spec } from "./notion";
import { fetchFitted, withPageSize } from "./paging";
import { text } from "./text";
import pkg from "../package.json" with { type: "json" };
import { SECTIONS, buildBundle, fitBundle } from "./governance";
import { effectiveFormat, fitKey, isReplayable, shape } from "./shape";
import { timed } from "./timing";

export type { Env };

const S = spec as unknown as Spec;
const MAX_MATCHES = 8; // endpoints returned per notion_find_endpoints search
/** page_size that last fit in one reply, per endpoint. Best effort: lost when the isolate is recycled. */
const fitHints = new Map<string, number>();
const METHODS = ["get", "post", "put", "patch", "delete"] as const;
/** 2026-07-28 cache hint for tools/list and server/discover: the tool list only changes on a deploy; private because every caller is behind Access. */
const LIST_CACHE_TTL_MS = 300_000;

type Op = {
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  description?: string;
  raw: Record<string, unknown>;
};

const OPS: Op[] = Object.entries(S.paths).flatMap(([path, ops]) =>
  Object.entries(ops)
    .filter(([m]) => (METHODS as readonly string[]).includes(m))
    .map(([m, op]) => ({
      method: m.toUpperCase(),
      path,
      operationId: op.operationId as string | undefined,
      summary: op.summary as string | undefined,
      description: op.description as string | undefined,
      raw: op,
    })),
);

/** Resolve local $refs (depth-limited) so the model sees concrete schemas. */
function resolveRefs(node: unknown, depth = 0): unknown {
  if (depth > 8 || node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((n) => resolveRefs(n, depth + 1));
  const obj = node as Record<string, unknown>;
  if (typeof obj.$ref === "string" && obj.$ref.startsWith("#/")) {
    const target = obj.$ref
      .slice(2)
      .split("/")
      .reduce<unknown>((acc, key) => (acc as Record<string, unknown> | undefined)?.[key], S);
    return resolveRefs(target, depth + 1);
  }
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, resolveRefs(v, depth + 1)]));
}

const QueryScalar = z.union([z.string(), z.number(), z.boolean()]);

function buildServer(env: Env): McpServer {
  const listHint = { ttlMs: LIST_CACHE_TTL_MS, cacheScope: "private" } as const;
  const server = new McpServer(
    { name: "notion-api", version: pkg.version },
    { cacheHints: { "tools/list": listHint, "server/discover": listHint } },
  );

  server.registerTool(
    "notion_find_endpoints",
    {
      title: "Find Notion endpoints",
      annotations: { readOnlyHint: true, openWorldHint: false }, // searches the bundled spec only
      description:
        "Find Notion API endpoints. Pass `query` (keywords like 'query data source', 'comments', 'markdown') " +
        "to list matching endpoints, or `operation_id` to get one endpoint's full parameter and request-body schema. " +
        "Returns the top 8 matches. Call this before notion_request when unsure of the path or body shape.",
      inputSchema: {
        query: z.string().optional().describe("Keywords to match against path, summary and operationId"),
        operation_id: z.string().optional().describe("Return the full schema for this operationId"),
      },
    },
    timed("notion_find_endpoints", async ({ query, operation_id }: { query?: string; operation_id?: string }) => {
      if (operation_id) {
        const op = OPS.find((o) => o.operationId === operation_id);
        if (!op) return text(`No endpoint with operationId "${operation_id}"`, true);
        const raw = op.raw as { parameters?: unknown; requestBody?: unknown };
        return text({
          method: op.method,
          path: op.path,
          summary: op.summary,
          parameters: resolveRefs(raw.parameters),
          requestBody: resolveRefs(raw.requestBody),
        });
      }
      const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const scored = OPS.map((o) => {
        const hay = `${o.method} ${o.path} ${o.operationId ?? ""} ${o.summary ?? ""} ${o.description ?? ""}`.toLowerCase();
        return { o, score: words.length ? words.filter((w) => hay.includes(w)).length : 1 };
      })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_MATCHES);
      return text(
        scored.map(({ o }) => ({ method: o.method, path: o.path, operationId: o.operationId, summary: o.summary })),
      );
    }),
  );

  server.registerTool(
    "notion_request",
    {
      title: "Call the Notion API", // no annotations: it can write and delete
      description:
        "Call the Notion API. Example: { method: 'POST', path: '/v1/search', body: { query: 'Projects', page_size: 10 } }. " +
        "To read a page's content, use GET /v1/pages/{id}/markdown: it returns the whole page in one call." +
        NOTION_NOTES,
      inputSchema: {
        method: z.enum(["GET", "POST", "PATCH", "DELETE"]),
        path: z.string().describe("API path starting with /v1/, with ids filled in"),
        query: z
          .record(z.string(), z.union([QueryScalar, z.array(QueryScalar)]))
          .optional()
          .describe("Query string; an array repeats the key, e.g. { filter_properties: ['Name', 'Status'] }"),
        body: z
          .union([z.record(z.string(), z.unknown()), z.string()])
          .optional()
          .describe("JSON request body object for POST/PATCH"),
        format: z
          .enum(["compact", "values", "raw"])
          .optional()
          .describe(
            "Default: values for row queries (POST /v1/data_sources/{id}/query, /v1/databases/{id}/query), compact for everything else. " +
              "compact: nulls, ids of properties and options, and rich-text formatting removed; rich text as plain text; " +
              "a Notion-hosted file's signed link is replaced by a marker (use raw for the link). " +
              "values: each page as { id, url, last_edited_time, props: { Name: value } }, empty properties and page metadata left out, " +
              "formulas and rollups as their computed values; best for reading rows. A page's \"incomplete\" maps relation names " +
              "to property ids whose remaining items come from GET /v1/pages/{id}/properties/{property_id}. " +
              "Pass compact on a row query for the full page objects. raw: Notion's full JSON (exact annotations, option ids, file links)",
          ),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Character offset into a long non-list result of a read (such as page Markdown); use the offset a truncation marker gives. Long lists are shortened by rows instead; follow their hint"),
        betas: z
          .array(z.enum(BETA_FLAGS))
          .max(BETA_FLAGS.length)
          .optional()
          .describe(
            "Opt-in Notion API betas, sent as the Notion-Beta header. Omit unless needed. " +
              "status-group-filters-2026-10-06: filter a status property by group with group_equals / group_does_not_equal " +
              "(with it, equals / does_not_equal match option names only)",
          ),
      },
    },
    timed("notion_request", async ({ method, path, query, body, format, offset, betas }) => {
      try {
        const replayable = isReplayable(method, path);
        const fmt = effectiveFormat(method, path, format);
        // An offset re-sends the request; never do that for a write (it would run twice).
        if (offset && !replayable) {
          return text(`offset is only for reads; ${method} ${path} would change Notion again. Read the result back with a GET.`, true);
        }
        const req = hoistFilterProperties({ method, path, query, body: parseBody(body), ...(betas?.length ? { betas } : {}) });
        if (replayable && !offset) {
          // A long list is re-fetched with a page_size that fits, so its cursor skips nothing.
          // Remember what fit for this endpoint, so the next page is fetched right the first time.
          const key = fitKey(method, path, fmt, betas);
          const asked = Number((req.body as { page_size?: unknown } | undefined)?.page_size ?? req.query?.page_size ?? 100);
          const hint = fitHints.get(key);
          const startSize = hint && hint < asked ? hint : undefined;
          const { value, fitted } = await fetchFitted(
            async (n) => {
              const r = n === undefined ? req : withPageSize(req, n);
              return r ? notionRequest(env, r) : null;
            },
            (data) => shape(method, path, data, fmt),
            { startSize },
          );
          if (fitted) {
            if (fitHints.size >= 200) fitHints.delete(fitHints.keys().next().value as string);
            fitHints.set(key, fitted);
          }
          return text(value, false, offset, replayable);
        }
        const data = await notionRequest(env, req);
        return text(shape(method, path, data, fmt), false, offset, replayable);
      } catch (e) {
        return text(String(e instanceof Error ? e.message : e), true);
      }
    }),
  );

  const readmeId = env.GOVERNANCE_README_ID?.trim();
  if (readmeId) {
    server.registerTool(
      "governance_bundle",
      {
        title: "Governance bundle",
        annotations: { readOnlyHint: true }, // reads Notion, writes nothing
        description:
          "Session-start governance in one call: the workspace README, Activity Log field rules, and Adopted Preferences " +
          "for a Scope (Evidence omitted). Rules and preferences are read live; store schemas may be up to 5 minutes old " +
          "(fresh: true reads them live). Optional: named guides or store schemas. " +
          "If the result has `pending`, call again with exactly those arguments for the rest.",
        inputSchema: {
          scope: z.string().optional().describe("Preferences Scope option; omitted = Whole workspace rows only"),
          guides: z.array(z.string()).max(3).optional().describe("Guide names from the README's Guides table"),
          schemas: z.array(z.string()).max(3).optional().describe("Store names from the README's Where things go table"),
          sections: z.array(z.enum(SECTIONS)).optional().describe("Core sections to return; omitted = all, [] = only the named guides and schemas"),
          fresh: z.boolean().optional().describe("Read store schemas live, skipping the 5-minute cache"),
        },
      },
      timed("governance_bundle", async ({ scope, guides, schemas, sections, fresh }) => {
        try {
          // Fitted by whole sections, so the reply is always valid JSON and text() never cuts it.
          return text(fitBundle(await buildBundle(readmeId, { scope, guides, schemas, sections, fresh },(r) => notionRequest(env, r)), scope, fresh));
        } catch (e) {
          return text(String(e instanceof Error ? e.message : e), true);
        }
      }),
    );
  }

  return server;
}

/** MCP handling after authentication. Exported so a local test entry can exercise it. */
export function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // SDK v2 handler: serves 2026-07-28 clients (server/discover) and 2025-era clients statelessly.
  return createMcpHandler(() => buildServer(env), { route: "/mcp" })(request, env, ctx);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return (await gate(request, env)) ?? handleMcp(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
