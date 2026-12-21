# notion-mcp-portal

A Notion API MCP server on Cloudflare Workers, protected by Cloudflare Access and served through a Cloudflare MCP server portal.

- **One URL** for every MCP client (`https://mcp.example.com/mcp`), with more servers addable behind it later.
- **People log in with SSO** through Access Managed OAuth, so Claude, ChatGPT and other hosted clients connect as an ordinary custom connector.
- **Headless agents use a service token** and never need a browser.
- **The Notion token never leaves the Worker.** Clients and models never see it.
- **Runs on the Workers Free plan.** No Durable Objects, no sandbox.

I built this for two reasons. First, so all my agents (Claude and ChatGPT on the web, plus a self-hosted agent on a home server) could share one authenticated Notion connection instead of each holding an integration token. Second, for a second rate-limit budget: Notion limits each connection separately, so bulk and scheduled jobs can run here without using up the official connector's budget. Everything here runs in production for me; this repo is the cleaned-up, reusable version.

## Why not just use Notion's official MCP connector?

The official hosted connector is easy to set up and does things this can't (see below). This project makes different trade-offs:

| | Official hosted Notion MCP | notion-mcp-portal |
|---|---|---|
| **What the AI can reach** | Everything your Notion account can see (OAuth as you) | Only the pages you share with the integration |
| **Headless agents** | Per-user OAuth in a browser | Service token: two headers, no browser |
| **Tool footprint in context** | 77 tools, 104,604 tokens of definitions in my connector (measured Nov 2026) | 2 tools, 1,746 tokens (2,074 with the optional `governance_bundle`) |
| **Plan gating** | Some tools and search filters need Business/Enterprise or a "full version" | The public REST API; workspace limits such as file-upload size still apply |
| **Model steering** | Upsells built in: its server instructions tell your assistant to suggest saving work in Notion and to link Notion's upgrade card when a tool needs a higher plan | No server instructions. Tool text only says how to call the API |
| **Rate limits** | Notion's API limits apply to every tool call: 180 requests/min per connection (600 on Business/Enterprise) plus a workspace-wide cap. Retries once if the wait is 2 s or less; otherwise returns `rate_limited`. Plans below Business with Notion AI also get a usage allowance for SQL queries | The same Notion API limits, on the integration's own budget, separate from the official connector's (both count toward the workspace cap). All your clients share that budget. Retries 429s up to 3 times, honoring `Retry-After` or the error body's `retry_after` (capped at 10 s per wait, 20 s in all). The Workers Free plan adds a cap of 100,000 requests/day |
| **Who changes it** | Notion can change tools and instructions at any time | You pin dependency versions and decide when to deploy |
| **Audit trail** | Notion's | Cloudflare Access logs every connection, plus Worker logs |
| **Where the Notion credential lives** | An OAuth grant held by each client | One integration token, only inside the Worker; clients hold a revocable Cloudflare grant |

### Measured

Token counts from the Anthropic token-counting API (`claude-opus-5-5`), measured on my workspace with [`npm run bench`](bench/README.md). Tool definitions were measured on 2026-11-07 for the official connector (its `tools/list` as my account saw it) and on 2026-11-10 for this server (1.3.0, counting the definitions only; `governance_bundle` is listed only when `GOVERNANCE_README_ID` is set). The tool-result rows below were measured on 2026-10-30, before 1.2.0 fits long replies to the cap, so they are not comparable with a rerun today, except the `governance_bundle` row, measured on 2026-11-10 against the deployed 1.3.0. Your pages will differ.

| What the model reads | Tokens |
|---|---|
| Tool definitions: official connector (77 tools) | 104,604 |
| Tool definitions: notion-mcp-portal (2 tools) | 1,746 |
| Tool definitions: notion-mcp-portal with `governance_bundle` (3 tools) | 2,074 |

| Tool result | Raw Notion JSON | Compact (default) | Saved |
|---|---|---|---|
| Retrieve a page | 1,033 | 581 | 44% |
| Query a data source (10 rows) | 10,177 | 5,870 | 42% |
| Block children (one level) | 3,313 | 2,424 | 27% |
| Search (10 results) | over the 24,000-character cap, truncated | 8,491 | fits whole |
| Page as Markdown (whole page) | 4,038 | 4,007 | 1% |
| Session-start bundle (`governance_bundle`, no guides or schemas) | n/a | 6,280 | n/a |

Complete walks of real lists (1.2.0), measured on my workspace on 2026-11-06 with [`test/scan.mjs`](test/scan.mjs): one request per page at 3 s apart, every page followed by its `next_cursor`, each list walked twice.

| List (compact) | Rows | Pages | Lost cursors | Cut rows | Two walks agree |
|---|---|---|---|---|---|
| Tasks | 58 | 6 | 0 | 0 | yes |
| Findings | 72 | 12 | 0 | 0 | yes |
| Captures | 201 | 21 | 0 | 0 | yes |

The official connector's rows mode stopped at 100 of the 201 Captures rows with `has_more` set and no cursor to continue. Token sizes above are unchanged from 1.1.0.

**Use the official connector instead** if you need features the public API doesn't expose: Notion AI search across connected apps, meeting-note transcripts, Notion Calendar, Notion's memory and agent sessions. Also choose it if a team needs per-person Notion permissions, or if you just want zero setup.

## Architecture

```mermaid
flowchart LR
  C["Hosted client<br/>(Claude connector)"] -- "OAuth (Managed OAuth + DCR)" --> P
  A["Headless agent"] -- "CF-Access-Client-Id / Secret" --> P
  subgraph CF["Cloudflare"]
    P["MCP server portal<br/>mcp.example.com<br/>Access app: mcp_portal"] --> S["Access app: mcp<br/>notion.example.com"]
    S --> W["Worker notion-api-mcp<br/>verifies Cf-Access-Jwt-Assertion"]
  end
  W -- "Bearer NOTION_TOKEN" --> N["api.notion.com"]
```

There are three layers of auth, and each has one job:

| Layer | Decides | Configured in |
|---|---|---|
| Portal Access app (`mcp_portal`) | Who may use the portal at all (your email; a service token for agents) | Zero Trust → Access controls → Applications |
| Server Access app (`mcp`) | Who may reach the Worker's hostname; the portal authenticates to it once, as you | Zero Trust → Access controls → Applications |
| Worker JWT check | Rejects anything that didn't come through Access, even if a route is misconfigured | `ACCESS_AUD` in `wrangler.jsonc` |

## Tools

| Tool | What it does |
|---|---|
| `notion_find_endpoints` | Keyword search (top 8 matches) over a bundled spec built from [Notion's published OpenAPI spec](https://developers.notion.com/openapi.json): 65 operations, which is every one it published on 2026-11-28 except the 3 OAuth ones. Pass `operation_id` to get one endpoint's parameter and body schema, with `$ref`s resolved. A `$ref` left in a reply (`#/components/...`) can be passed as `operation_id` to look it up. Upload endpoints that take a multipart body say so in their summary, because `notion_request` only sends JSON. A reply is capped at 6,000 characters: a bigger schema is marked `trimmed` and leaves nested schemas as `$ref` names. |
| `notion_request` | Calls any Notion API endpoint (`method`, `path`, `query`, `body`). A pasted Notion link (`notion.so`, `app.notion.com`, `*.notion.site`) is turned into the id it contains, wherever an id goes in the path, as a `page_id`, `database_id`, `data_source_id` or `block_id` value in the body or in `query` (such as `GET /v1/comments?block_id=` and `GET /v1/views?data_source_id=`), in a relation value (`relation: [{ id }]`), in a relation filter's `contains` / `does_not_contain` (nested `and`/`or` included, and a view's `quick_filters`), and in a page, database or data source mention (`mention.page.id`): the dashed id is sent (a peek link's `p` wins, a block link's `#fragment` wins for blocks and must be an id, `v` is ignored). No other `id` key is touched, and plain ids never change. A percent-encoded link (`https%3A%2F%2F…`) is decoded once and works the same; a path segment holding one ends at the next `/` or `?`. A link where a data source id goes (a `{data_source_id}` path parameter, `data_source_id` in the body or `query`) is looked up as a database (`GET /v1/databases/{id}`, a cached schema read): a database with one data source gives that data source's id; one with several is refused with an error naming each, so you can pass the right one; an id that isn't a database is sent as given. A bare id there is never looked up. A Notion link with no id is refused, and so is a link in the path whose `?query` holds a `/` or is followed by more path, such as `<link>?pvs=4/children` (a query value may contain `/`, so where it ends is ambiguous; pass the bare id, or drop the link's `?query`). A link is also refused when its query holds an API parameter (`filter_properties`, `page_size`, `start_cursor`: put those in `query`) or its `#fragment` runs into a `?query`. Values under the body's own `metadata` (`POST /v1/sessions`) are never changed. A database link where a data source id goes is looked up once (`GET /v1/databases/{id}`) and becomes its data source; if that read is refused (403, 404) the id is sent as given, and more than 10 such links in one call are refused before any lookup. Row queries (`POST /v1/data_sources/{id}/query`, `POST /v1/databases/{id}/query`) return `format: "values"` by default: each row as `{ id, url, last_edited_time, props: { Name: value } }` with empty properties left out and formulas and rollups computed (a 2-row query on a 40-property data source is about 1,950 characters, against 5,602 in compact). Everything else (search, page reads, writes) returns compact results by default: nulls, property and option ids, and rich-text formatting are dropped (except inline code, kept as `` `text` ``, also in `values`), and a Notion-hosted file's signed link (`file: { url, expiry_time }`, which expires hourly) is replaced by a short marker, keeping its `name` and `caption`; external and `file_upload` files are left as they are. Pass `format: "compact"` on a row query for the full page objects; `format: "raw"` returns Notion's full JSON, file links included. An explicit `format` always wins. Page Markdown comes back as plain Markdown. A list over 24,000 characters is fetched again with a smaller `page_size` (reported as `page_size_reduced_to`), so rows are whole and `next_cursor` skips nothing; other long reads end with a marker giving the `offset` for the next part. A query array repeats the key, so `{ filter_properties: ["Name", "Status"] }` returns only those properties. Opt-in Notion API betas go in `betas` and are sent as the `Notion-Beta` header; only allowlisted flags are accepted (today `status-group-filters-2026-10-06`, for `group_equals` / `group_does_not_equal` status filters), and a request without `betas` sends no beta header. `dry_run: true` checks a call without sending it: the reply (`{ dry_run, sent: false, request, operation_id, target, checks, warnings }`) holds the request as it would be sent (links turned into ids, JSON strings unwrapped), the matching endpoint's `operation_id` (or `checks.endpoint: "no such endpoint"`), warnings from a light check against the bundled spec (top-level body keys it doesn't list, required keys missing, query parameters it doesn't list; warnings only, never a refusal; `PATCH /v1/blocks/{id}` body keys aren't checked, since the spec doesn't list block types), and warnings for destructive shapes (`DELETE /v1/blocks/{id}`, `in_trash` or `archived: true` in a PATCH, a data source PATCH that sets a property to `null`, which removes it). A PATCH or DELETE on a page, block, database or data source reads its target once (`object`, title or block `type`, `in_trash`, `last_edited_time`; an unreadable target is a warning), and with `expect_last_edited_time` `checks.edit_guard` says whether the guard would pass instead of refusing. A read is previewed without any call. Nothing but that one GET is sent (plus the lookup that turns a database link into its data source): no write, no create recovery, no schema-cache clear. A dry run of a query, page create or page update that names properties may also read the data source's schema (cached, so at most one GET per 5 minutes), and a database query preview (or a page create under a `database_id` parent) may read the database to find its data source; a path the real call would refuse is refused first, with no read. The path is read as the sender reads it (`..` resolved, a `?query` in the path checked too), a GET's body is left out of the preview, and a multipart-only endpoint (file uploads) is flagged. The reply is always whole JSON: when too long, the body, then the query, then long titles are summarised and later warnings dropped, and `note` says what. Sets the right `Notion-Version` per endpoint, retries 429s (and, for reads, 500/502/503/504/529 and network failures, with jittered backoff), times out each call (10 s for reads, tried once more; 30 s for writes, which are never re-sent: the error says the write may have landed and to read it back first), looks for a page whose create (`POST /v1/pages`) timed out, failed on the network or got a 5xx (by title, creating bot and creation time under its parent: exactly one match is returned as the result with `recovered_after` and a `note`, otherwise the error says what was found; it never creates a second time), can guard a page edit (`expect_last_edited_time` on `PATCH /v1/pages/{id}` or `/markdown`: the page is read first and nothing is sent if it was edited in another minute; a check, not a lock, and edits within the same minute can't be told apart), caches database and data source schemas for 5 minutes, and returns Notion's error code and message plus a `[class=…; retryable|not retryable]` tag so the model can self-correct. A `400 validation_error` also names the `operation_id` to look up with `notion_find_endpoints`, when the method and path match one endpoint, and points out (up to 3) body strings that hold a JSON object or list, such as `body.properties.Status.select`, suggesting real JSON if Notion expects it there; when Notion's message names a path, only that path is pointed out. Strings under the body's `metadata`, filter operands (`equals`, `contains`, …), free-text `content` / `markdown` values, and a `text` string that isn't a `{ content }` object are not flagged, a GET is never flagged, and the request is not re-sent. A `400 validation_error` naming a property the data source doesn't have (on a data source or database query, a data source PATCH, a page create under a data source or a database with one data source, or a page update (`PATCH /v1/pages/{id}`, which reads the page once to find its data source)) also lists the data source's properties (first 40) and the closest name, such as `Closest to "Statuss": Status.`, from the cached schema (re-read live once if the cached one still has the rejected name; no hint if the live one has it too); if the schema can't be read the error is left as it was, and `dry_run` warns about unknown names in `filter` (any depth), `sorts`, `filter_properties` and a page create's or update's `properties` (an update is checked against the page dry_run already reads), with the data source's property list first. A Notion link passed as the whole `path` is refused, nothing sent, with the read to make instead (`GET /v1/pages/<id>/markdown` or `GET /v1/pages/<id>`, or `GET /v1/blocks/<id>/children` for a block link). |
| `governance_bundle` | *Optional; listed only when `GOVERNANCE_README_ID` is set.* One read-only call for what an agent loads at session start: the governance README's Markdown, the Activity Log's field list (name, type, options, description), and the `Adopted` Preferences rows for a `scope` plus `Whole workspace` (`Preference`, `Strength`, `Scope` only). Optional `guides` and `schemas` (up to 3 names each) add guide pages and store field lists; optional `sections` picks which of `readme`, `activity_log_fields` and `preferences` come back (`[]` = only the named guides and schemas). The README, guides and Preferences rows are read live on every call; store schemas come from the 5-minute schema cache, so they may be up to 5 minutes old after an edit made outside this Worker (an edit through `notion_request` on the same isolate is seen at once). `fresh: true` reads them live, and a cached Preferences schema that rejects the `scope` is re-read live once before the error is returned. Stores and guides are found through the README's own tables, so no IDs live in code. One call has at most 4 Notion requests in flight, and reads at most 20 pages (100 rows each) of Preferences; at that cap, or if Notion repeats a cursor, the rows read so far come back with an `errors` entry under `preferences` that gives the reason, the number of rows read and whether they made it into this reply. `errors` is always the first key: a part that couldn't be read is `null` with its reason there, and an unknown `scope` lists the valid ones. A bundle over 24,000 characters stays valid JSON: whole sections go in (the core first, then schemas, then guides) and the rest is named in `pending`, which is exactly the arguments of the call that returns it. A single guide or README too long for any reply is `null`, with the `notion_request` call that reads it in `errors`; so is a section that can't fit beside the warnings its follow-up call would raise again (README notes, the Preferences paging entry), so following `pending` never returns the same `pending`. |
| `workspace_impact` | *Optional; listed only when `WORKSPACE_MAP_DATA_SOURCE_ID` and `RESPONSIBILITIES_DATA_SOURCE_ID` are set.* One read-only call to run before changing, renaming, moving or retiring something: give it a Notion link or id, a `view://` or `?v=` link, or `MAP-n`, and get back its Workspace Map row(s), the map rows it connects to and from, the duties that write, read, rely on or define it (grouped), their owner jobs and guides, a computed `risk` (`unmapped`, `high`, `medium`, `low`) and `flags` (blank Check, not verified in 30 days, a Retired row still in use, a paused or retired owner job, an Active row whose object is in the trash). A page that isn't on the map is matched through its data source or database, and a data source or database through its other id (`matched_by: "alias"`); nothing else is guessed. About 6 Notion requests for a mapped target, 4 at a time, each query capped at 5 pages (a cut is named in `errors`); up to 6 more when Notion cuts a relation list at 25 items or the target needs an alias. Flags are capped at 50. Each call's `tool_call` log line adds `risk`, `match`, counts of map rows, neighbours and duties, `notion_requests` and `truncated`, with no ids or titles, so you can see whether agents check before they change things. `include_retired` adds Retired duties and neighbours; `sections` picks which of `map_rows`, `duties`, `owners`, `neighbours` come back. `errors` is always the first key; a reply over the cap drops neighbours first and names them in `pending`, the arguments of the follow-up call. |
| `workspace_changes` | *Optional; listed only when the `CHANGES` D1 binding and `WORKSPACE_MAP_DATA_SOURCE_ID` are set.* What changed in Notion since a time, from the events the separate `notion-hooks` receiver stores: each changed page or data source with its event types, last change, event count and Workspace Map rows (`direct`, or `parent` through a page's data source or database), plus a count of unmapped ones. `since` is required, `until` (exclusive) and `types` are optional. At most 100 entities per call, newest first; up to 5 map queries and 10 page reads. `errors` first; more changes than fit come back in `pending` as the older window. Events are kept 30 days. |

Two generic tools cover the whole API, so the tool list stays small. The model looks an endpoint up, then calls it. `governance_bundle`, `workspace_impact` and `workspace_changes` are the purpose-built exceptions, for a workspace that keeps its agent rules and its map of what depends on what in Notion.

Each tool has a display title ("Find Notion endpoints", "Call the Notion API", "Governance bundle", "Workspace impact", "Workspace changes"). `notion_find_endpoints` is marked `readOnlyHint: true, openWorldHint: false` (it only searches the bundled spec) and `governance_bundle`, `workspace_impact` and `workspace_changes` `readOnlyHint: true`; `notion_request` carries no hints, since it can write and delete. Clients on the 2026-07-28 protocol revision may cache `tools/list` and `server/discover` for 5 minutes (`ttlMs: 300000`, `cacheScope: "private"`, as every caller is behind Access), so a new tool list reaches them up to 5 minutes after a deploy. Replies to 2025-era clients carry no cache fields.

Each Notion call writes one `notion_call` log line (method, path, status, `ms`, retries, whether the schema cache answered) to Workers Logs, so you can see where time goes. Paths include page and data source IDs; query strings, bodies and the token are never logged. Fields:

- `cached`: `true` when the schema cache answered and Notion wasn't called.
- `cache`: only on cacheable schema reads (`GET /v1/databases/{id}` or `/v1/data_sources/{id}`, no query string, no `betas`). `hit` (served from the cache), `miss` (no entry), `expired` (an entry older than the 5-minute TTL; a high share of these says a longer TTL would pay), `bypass` (`noCache` or `fresh: true` asked for a live read) or `suspect` (cache off for 5 minutes after a schema write that timed out, failed on the network or got a 500/502/503/504/529, since it may still land). Hit rate = `hit` / (`hit` + `miss` + `expired`).
- `status`, `ms`, `retries`, and `code` on a Notion error; `error: "network"` when no reply came, or `error: "timeout"` when no complete reply came in time (both with `status: 0`), or `error: "reply_lost"` with the real 2xx `status` when a write was confirmed but its reply body was lost (it landed; find it by a stable identifier, don't resend); `betas` when the call sent any.

A create that goes looking for its page also writes one `create_recovery` line: `outcome` (`found`, `none`, `many`, `failed` or `skipped`, the last when there is no usable title or parent) and `ms`.

Any write to a database or data source (other than a query) clears the whole schema cache, and so does a page create or update that sets properties (it can add a select option).

## Keeping the Notion spec current

`src/notion-openapi.json` is generated; don't hand-edit it.

```bash
npm run spec:refresh   # rebuild the spec and spec/spec-lock.json from Notion's published spec
npm run spec:check     # report drift without writing: exit 0 none, 1 drift, 2 couldn't check
```

Both take `-- --from <file>` to use a saved copy of Notion's spec, and `spec:check` takes `--json`. Exit 2 usually means the source couldn't be fetched or parsed, which can also mean Notion moved the file.

- **Frozen operations.** The 24 operations listed in [`spec/policy.json`](spec/policy.json) are copied from the current file, with their schemas and `Notion-Version`. Everything else is imported from Notion's spec with `Notion-Version: 2026-03-11`, long descriptions trimmed and response schemas left out. OAuth paths are excluded.
- **Why frozen.** Notion's spec documents only the latest API version, and 2026-03-11 is breaking: `after` became `position` when appending children, `archived` became `in_trash`, and `transcription` became `meeting_notes`. Callers of the frozen operations keep working as before. To move one to the new version, take it out of `frozen` and refresh.
- **Drift.** A weekly GitHub job runs the check and opens an issue when Notion's spec has changed. A frozen operation marked "review" changed upstream; the shipped spec keeps the old definition.

## Security model

- **Fail closed.** If `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is unset, or the `Cf-Access-Jwt-Assertion` doesn't verify against your team's JWKS (issuer and audience), the Worker returns 401. Only `/health` is open.
- **No bypass URLs.** `workers_dev` and `preview_urls` are off, so the Worker is reachable only on the hostname Access protects.
- **Requests are pinned to Notion.** Paths must start with `/v1/` and must resolve to `api.notion.com`.
- **Least privilege lives in Notion.** The integration sees only pages you share with it. Share the minimum.
- **Redirect allowlists stay explicit.** Managed OAuth's Dynamic Client Registration only accepts listed callback URLs. Never allow all: the allowlist is what stops a stranger's client from receiving your tokens.

One limitation: every portal user acts as the same Notion integration (a workspace bot), not as their own Notion account. This is fine for one person and their agents. It is not multi-tenant.

## Setup

See **[docs/SETUP.md](docs/SETUP.md)**. In short:

1. Create a Notion internal integration and share pages with it.
2. Deploy the Worker and set the `NOTION_TOKEN` secret.
3. Protect its hostname with an Access app (type MCP) using Managed OAuth, then set `ACCESS_AUD` and redeploy.
4. Register it as an MCP server in Zero Trust and authenticate it.
5. Add it to an MCP server portal and allowlist your clients' callbacks.
6. Connect Claude (or anything else) to `https://mcp.example.com/mcp`.
7. Optional: give headless agents a service token.
8. Optional: set `GOVERNANCE_README_ID` (below) to turn on `governance_bundle`.
9. Optional: set the Workspace Map and Responsibilities data source IDs (below) to turn on `workspace_impact`.

### Optional: `governance_bundle`

Set `vars.GOVERNANCE_README_ID` in `wrangler.jsonc` to the Notion page ID of your agents' README, and redeploy. Without it the tool isn't listed, so it costs no tokens. The tool reads two tables from that page, found by heading and by column header (column order doesn't matter):

- `## Where things go`: one row per store. The store's name is the link text in the row (`[Activity Log](https://…)`), and its `Data source` column holds `` `collection://<data source id>` ``. Rows named `Activity Log` and `Preferences` are required.
- `## Guides`: a `Guide` column of links (`[Tool Guide](https://…/<page id>)`).

Preferences is expected to have a `Status` select (rows with `Adopted` are returned), a `Scope` multi-select (including a `Whole workspace` option), and `Preference` and `Strength` properties. The names are constants at the top of `src/governance.ts` and `src/readme-tables.ts`; change them there if your workspace uses others.

Things break in specific, non-obvious ways along the way. **[docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)** lists every one I hit, with the fix.

### Optional: `workspace_impact`

Set `vars.WORKSPACE_MAP_DATA_SOURCE_ID` and `vars.RESPONSIBILITIES_DATA_SOURCE_ID` in `wrangler.jsonc` to the data source IDs of your Workspace Map and Responsibilities, and redeploy; add `vars.SCHEDULED_JOBS_DATA_SOURCE_ID` for job names and status. Without the first two the tool isn't listed. It reads these fields by name: on the map `Name`, `ID` (unique ID, `MAP-n`), `Kind`, `Status`, `Link`, `Notion ID`, `Check`, `Last verified`, `Connects to`, `Connected from`; on Responsibilities `Duty`, `ID`, `Native ID`, `Status`, `Owner job`, `Owner guide`, `Reads`, `Writes`, `Relies on`, `Limits`, `Job status`; on Scheduled Jobs `Job`, `ID`, `Status`, `Scheduler`. The map and duties must be shared with the integration; duties on pages it can't see are missed. After a deploy, `SMOKE_EXPECT_IMPACT=1 SMOKE_IMPACT_TARGET=MAP-1 npm run smoke` checks it.

### Optional: `workspace_changes` (the `notion-hooks` receiver)

A second Worker, `notion-hooks` (`src/hooks.ts`, config `wrangler.hooks.example.jsonc`), receives Notion's integration webhooks on its own public hostname. It can't sit behind Access, because Notion can't log in, so it trusts only what it can verify. It answers `POST /notion/<HOOK_PATH_SECRET>` and nothing else (a Worker secret in the URL keeps scanners from planting tokens or spending D1 calls; with no secret set, every request is 404), and refuses bodies over 64 KB, chunked or not. The one request it accepts without a valid signature is Notion's setup call holding only `verification_token` (Notion signs it too, with the token itself), which it keeps as a candidate (at most 5). Every event must be signed (`X-Notion-Signature`, HMAC-SHA256 of the raw body) with the token you confirmed. A candidate never signs, because anyone can post one. Each event keeps only its id, type, entity id and type, and time, and a daily cron deletes events older than 30 days.

1. `npx wrangler d1 create notion-changes`. Put its id in `wrangler.hooks.jsonc` (copied from the example, with your hostname) and, as a `d1_databases` binding named `CHANGES`, in `wrangler.jsonc`.
2. Set the path secret to a long random value (`openssl rand -hex 24 | npx wrangler secret put HOOK_PATH_SECRET -c wrangler.hooks.jsonc`), then `npx wrangler deploy -c wrangler.hooks.jsonc`, and redeploy the MCP Worker so it gets the binding.
3. In the Notion integration's settings, create a webhook subscription to `https://<hostname>/notion/<HOOK_PATH_SECRET>` with page and data source events.
4. Read the token Notion sent: `npx wrangler d1 execute notion-changes --remote --command "SELECT token, received_at FROM hook_tokens"`. Paste the one whose time matches into Notion under Verify, then confirm it, which also drops any others: `npx wrangler d1 execute notion-changes --remote --command "DELETE FROM hook_tokens WHERE token <> '<token>'; UPDATE hook_tokens SET confirmed = 1 WHERE token = '<token>'"`.
5. Edit any page, then call `workspace_changes` with `since` a few minutes ago.

To rotate, delete the subscription in Notion, `DELETE FROM hook_tokens`, and repeat steps 3 and 4.

### Optional: map-sync (nightly Workspace Map upkeep)

A cron on the MCP Worker (`scheduled()` in `src/server.ts`, logic in `src/map-sync.ts`) does the mechanical part of the nightly map upkeep, with no AI. It runs when the `CHANGES` D1 binding and `WORKSPACE_MAP_DATA_SOURCE_ID` are set and `triggers.crons` is in `wrangler.jsonc` (the example has `*/10 6-7 * * *`: every 10 minutes from 06:00 to 07:59 UTC). One run per night (America/Chicago date), done in slices: each invocation makes at most `MAP_SYNC_BUDGET` Notion calls (default 40, minimum 5), about 3 a second, and saves where it stopped in D1 (`job_state`). A run:

1. Reads every map row, then lists every data source the integration can see. Each one whose id, or its database's id, appears in no map row's `Notion ID` or `Link` gets a new row (Kind Database, Status Active, Check type Exists, Last verified today), at most 10 a run; the rest wait for the next night.
2. Counts the rows of every Active Database row's data source and writes `Rows` and `Rows counted`. A count below 80% of the previous `Rows`, or a fall to 0, is flagged.
3. Runs every Active row's Exists check: the data source (Kind Database), view (Kind View) or page opens, isn't in Trash or archived, and its title equals `Name` (trimmed, case-insensitive). A pass sets `Last verified`; a failure is reported and the row is left as it was.
4. Counts Active rows (other than Agent and External) with a blank `Check`.
5. If anything was added, flagged or failed, writes one row to the Activity Log (`vars.ACTIVITY_LOG_DATA_SOURCE_ID`; unset, the outcome goes to the Worker log only): Result Success, Partial (a check failed) or Failed (the run errored), a one-line summary, and a page with an Outcome table. Row counts alone write nothing.

It never deletes or retires anything and never edits `Check`; on rows whose Check type is Query or Judgment it writes only `Rows` and `Rows counted`. A step that fails 3 invocations in a row ends the run as Failed, and a run still unfinished when the next night starts is logged as Failed. Besides the map fields above it reads `Check type` and `Rows`, and writes `Rows counted`.

## Local development

```bash
npm ci
cp wrangler.example.jsonc wrangler.jsonc   # your config; gitignored
npm run check   # type-check + wrangler dry-run build
npm run test:shuffle   # unit tests in random order (Node >= 26.1); TEST_SEED=<n> replays a seed
npm run dev     # local server on test/dev-entry.ts with a fake token
```

`test/dev-entry.ts` skips the Access check so you can exercise the MCP handler locally. Never deploy it.

`npm run dev` needs the `workerd` binary. If your npm version blocks install scripts, approve `workerd`'s postinstall when npm asks.

## Releasing

Before merging a release PR, all of these must pass:

1. CI green, plus `npm run check`, `npm test` and `npm run test:e2e` locally.
2. `npm run smoke` against a local Worker (`SMOKE_EXPECT_VERSION=<new version>`; setup is in the file header).
3. A live double scan of every list the agents read, with `test/scan.mjs` (`SCAN_DATA_SOURCE_ID`, `SCAN_DELAY_MS` of 1000 or more). Both scans must agree, with no lost cursor, cut row or duplicate. Run it outside scheduled-job windows.

After `wrangler deploy`:

4. An unauthenticated request to `/mcp` returns 401.
5. `wrangler tail` shows no exceeded-CPU outcomes or exceptions.
6. One authenticated scan through the portal succeeds. The scheduled agents' next runs are the longer check.
7. Record the release wherever you track the project (a status page, handoff note or issue): the version, the deployed version id, the previous id for rollback, and anything left open. A deploy with no record is easy to lose, and the tracker then names the old version.

Rollback: redeploy the previous release commit. The deploy ids are in the release notes.

Adding an API beta: put its exact flag (name and revision date) in `BETA_FLAGS` in `src/beta.ts`, with a link to Notion's docs, and add a case to `test/beta.test.mjs`. When Notion moves a beta to a new revision, requests with the old flag fail with an error naming the current one; update the flag, and remove it once the beta is generally available.

Two things that cost a step in practice:

- GitHub deletes a PR's branch when it merges, so run `git fetch --prune` before listing "stale" remote branches.
- When logging `wrangler tail --format json` through `jq` into a file, use `jq --unbuffered`; otherwise the file stays empty until the buffer fills.

## When clients see a change

Merging to `main` changes nothing that clients use. The Worker serves whatever was last deployed with `wrangler deploy`, and the release notes name that version.

After a deploy, a change inside an existing tool (an error hint, a new default) applies to the next call. A new tool, a new argument or a changed description shows on the next uncached `tools/list` or `server/discover` request. The server lets clients cache both for 5 minutes, so a new session may still get the old list for up to 5 minutes, and a session that is already open may keep it until it refreshes or reconnects.

## License

MIT. `src/notion-openapi.json` is generated from Notion's published OpenAPI spec; its frozen operations come from [makenotion/notion-mcp-server](https://github.com/makenotion/notion-mcp-server) (MIT). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
