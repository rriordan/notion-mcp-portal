# Changelog

## 1.19.0

map-sync: a nightly cron on the MCP Worker that does the mechanical Workspace Map upkeep in plain code, with no AI.

### Added

- `scheduled()` on the MCP Worker and `src/map-sync.ts`: each night it adds map rows for unmapped data sources (at most 10 a run), counts rows for Active Database rows and flags drops of more than 20% or to 0, runs Exists checks (a pass sets Last verified; a failure is reported, the row untouched), counts Active rows with a blank Check, and writes one Activity Log row only when something was added, flagged or failed. It never deletes, retires or edits Check text.
- Work is sliced: each invocation spends at most `MAP_SYNC_BUDGET` Notion calls (default 40), about 3 a second, and keeps its cursor in the `CHANGES` D1 (new `job_state` table).
- `wrangler.example.jsonc` has the cron (`*/10 6-7 * * *`) and the optional `ACTIVITY_LOG_DATA_SOURCE_ID` and `MAP_SYNC_BUDGET` vars; docs/SETUP.md step 9 covers turning it on.

## 1.18.1

The webhook receiver now accepts Notion's setup call. Notion signs it with an `X-Notion-Signature` header, which the receiver took for a signed event and refused with 401, so no verification token could be captured.

### Fixed

- `notion-hooks` decides the setup call by its body (only a `verification_token`), not by the absence of a signature header. Events are unaffected: they carry other keys and still need a signature from the confirmed token.

## 1.18.0

Phase 2 of the Workspace watcher: a public webhook receiver and a read-only tool that says what changed in Notion and which map rows it touches.

Deployed 2026-12-11 as version `9b413797-1ea3-4948-ba9a-61a7561739d2`; previous version (1.16.0) `cf720cc4-7adf-4f0a-90e9-6e330d2f9dfe`. The `notion-hooks` Worker (new) is at `c1592824-af03-493b-8cb3-6fece916f2bc`.

### Added

- `notion-hooks`, a second Worker (`src/hooks.ts`, `wrangler.hooks.example.jsonc`) that receives Notion integration webhooks on its own hostname. It answers `POST /notion/<HOOK_PATH_SECRET>` only (a Worker secret; none set means every request is 404), reads bodies as a stream capped at 64 KB, and checks the signature over the raw bytes before any D1 read. It keeps unsigned verification tokens as candidates for Robert to confirm, accepts only events signed with the confirmed token (constant-time HMAC check), and stores only event id, type, entity and time in D1, purged after 30 days by a daily cron.
- `workspace_changes` (listed when the `CHANGES` D1 binding and the map id are set): changes since a time, matched to Workspace Map rows directly or through a page's parent, with unmapped ones counted. At most 100 entities, 5 map queries and 10 page reads per call; `pending` carries the older window. Its `tool_call` log line adds counts only.
- `npm run check` also dry-runs the receiver's example config.

## 1.17.0

A new optional read-only tool, `workspace_impact`, tells an agent what a Notion change would touch before it makes it.

Released with 1.18.0 on 2026-12-11; it was never deployed on its own.

### Added

- `workspace_impact` (listed only when `WORKSPACE_MAP_DATA_SOURCE_ID` and `RESPONSIBILITIES_DATA_SOURCE_ID` are set; `SCHEDULED_JOBS_DATA_SOURCE_ID` adds job names and status). Give it a Notion link or id, a `view://` or `?v=` link, or `MAP-n`; it returns the Workspace Map row(s), the rows it connects to and from, the duties that write, read, rely on or define it, their owner jobs and guides, a computed risk tier (`unmapped`, `high`, `medium`, `low`) and flags. About 6 Notion requests for a mapped target, 4 at a time, each query capped at 5 pages (more only when Notion cuts a relation list or an alias is needed); `errors` first; a reply over the cap drops neighbours first and names them in `pending`.
- A usage log for it: each call's `tool_call` line adds `risk`, `match` (direct, parent, alias, MAP-n, none), counts of map rows, neighbours and duties, `notion_requests` and `truncated`. No ids, titles or page text. `timed()` takes these from a tool's `_log` and keeps them out of the reply.
- `npm run smoke` checks it when `SMOKE_EXPECT_IMPACT=1` or `SMOKE_IMPACT_TARGET` is set, and accepts it in the tool list.

## 1.16.0

The bundled Notion spec catches up with Notion's change to views, the `filter_properties` hint works with Notion's new error wording, and the post-deploy smoke test checks property hints.

### Fixed

- A misspelt name in a query's `filter_properties` gets the property hint again. Notion now writes the parameter name in backticks in that error, which the hint's pattern didn't allow, so since that change the error came back without the property list. The new smoke check found it.

### Changed

- `src/notion-openapi.json` rebuilt with `npm run spec:refresh` from Notion's published spec (drift report in issue #38). Only the view endpoints changed (`GET` and `PATCH /v1/views/{view_id}`, `POST /v1/views`): in a number grouping, `range_start` and `range_end` are numbers instead of integers, and `range_size` is any number above 0 (it was an integer of at least 1). Requests pass through as before; `notion_find_endpoints` shows the new types.

### Tests

- `npm run smoke` checks property hints: a query with a misspelt name in `filter_properties` comes back with the data source's properties and the closest name, and a `dry_run` page update with a misspelt property warns the same way. Both are reads.
- A unit test pins the decimal bucket fields in the view operations' lookup.

### CI

- The weekly spec drift check also runs on Thursdays (09:43 UTC), since GitHub can drop a scheduled run when it is busy; the first Monday run never started. A drift that hasn't changed since the issue's latest update no longer gets another comment.

## 1.15.0

Property hints reach page updates, and the MCP handler library moves to `agents` 0.34.1, with transport checks that pin how errors reach a client.

Deployed 2026-11-30 as version `dfcd0cfe-c374-42cb-bdc8-0624dd454e51`; previous version (1.14.0) `9cca7a82-da6b-402a-bcc1-50b9b6c10549`.

### Added

- A 400 that names a property the data source doesn't have now gets the property list and the closest name on a page update (`PATCH /v1/pages/{id}`) too: the page is read once to find its parent data source (a `data_source_id` parent, or a `database_id` parent with one data source). A page whose parent isn't a data source, or that can't be read, keeps Notion's error as it was. A page create under a `database_id` parent is resolved the same way. The reads behind any property hint get 5 seconds in all; past that Notion's error goes back as it was, so a slow read never holds up an answer Notion has already given. `dry_run` warns about unknown names in a page update's `properties`, checked against the page it already reads, with no second read.

### Changed

- `dry_run` puts the "Properties in this data source" line before the unknown-name warnings, and when there are more than 40 warnings it keeps that line and the first unknown name (with its closest match) whatever comes before them.
- `agents` 0.31.0 to 0.34.1, with the MCP packages it pins exactly as peer dependencies: `@modelcontextprotocol/server` 2.3.1 to 2.4.0 and `@modelcontextprotocol/sdk` 1.32.1 to 1.32.2. The `createMcpHandler` code this Worker calls is byte-identical in both `agents` versions, and no source change was needed. The Worker bundle grows from 4,185.82 KiB (725.42 KiB gzip) to 4,247.84 KiB (741.00 KiB gzip).

### Tests

- `test/transport-e2e.mjs` (run by `npm run test:e2e`): a GET on `/mcp` is a 405 with a JSON-RPC `Method not allowed` error (`agents`' own handler answers it, so the SDK 2.4.0 `Allow: POST` header doesn't reach clients); a failing Notion call is a tool result with `isError` and Notion's message, with no stack trace; an unknown tool is refused and the server keeps answering.

## 1.14.0

Errors name the right property, a Notion link pasted as the whole path is caught, inline code keeps its backticks, and the release notes catch up.

Deployed 2026-11-30 as version `9cca7a82-da6b-402a-bcc1-50b9b6c10549`; previous version (1.13.0) `275cab45-44c7-433f-8446-392d41a1522c`.

### Added

- A 400 that names a property the data source doesn't have (`Could not find property with name or id: X`, `filter_properties contains an invalid attribute: X`, `X is not a property that exists`) on a data source or database query, a data source update or a page create under a data source now lists the data source's properties (first 40) and the closest name (`Closest to "Statuss": Status.`). The schema comes from the 5-minute schema cache, read live once more if the cached one still has the rejected name; if it can't be read, or still has the name, the error is unchanged. `dry_run` warns about the same unknown names in filters (any depth of `and`/`or`), `sorts`, `filter_properties` (in `query` or the path's own query string) and a page create's `properties`, after the path passes the sender's checks.
- A Notion link passed as the whole `path` is refused with the reads to make instead (`GET /v1/pages/<id>/markdown` or `GET /v1/pages/<id>`; `GET /v1/blocks/<id>/children` for a block link). Nothing is sent; `dry_run` gives the same reason.

### Changed

- In compact and values output, a rich-text span marked code reads as `` `text` `` (a linked one as [`text`](url) in compact), with a longer fence when the text holds a backtick. Adjacent code spans with the same link join into one, and spaces at both ends of a span are kept. Other annotations are still dropped; raw output is unchanged.
- `jose` 6.2.13 to 6.2.18 (patch releases). `@modelcontextprotocol/server` and `@modelcontextprotocol/sdk` stay at 2.3.1 and 1.32.1: `agents` 0.31.0 pins both exactly as peer dependencies, so they move with the `agents` upgrade.

### Docs

- Deploy lines for 1.7.0, 1.8.0, 1.9.0, 1.10.0 and 1.13.0, which were missing.
- README: when clients see a change after a merge or a deploy.

## 1.13.0

Notion links in more places, dry-run previews, and a hint for JSON sent as a string.

Deployed 2026-11-30 as version `275cab45-44c7-433f-8446-392d41a1522c`; previous version (1.12.0) `0bdc31ee-a1b0-4473-890c-fbd3e629cb18`.

### Added

- Notion links also work in the query argument, in relation values and filters, in page and database mentions, and percent-encoded. A database link where a data source id goes resolves to the database's data source.
- `dry_run` on `notion_request`: preview a call without sending it, with the endpoint, spec checks, the target and warnings.
- A 400 error points out a JSON object or list sent as a string, and suggests passing it as real JSON (only at the path Notion names, when it names one; never for filter operands or free text).

## 1.12.0

Stringified body parts are unwrapped, a pasted Notion link works where an id goes, and `governance_bundle`'s fan-out and Preferences paging are bounded.

Deployed 2026-11-30 as version `0bdc31ee-a1b0-4473-890c-fbd3e629cb18`; previous version (1.11.0) `3909056c-956f-4916-aedd-f18e6b0efa1c`.

### Added

- **Notion links where an id goes**: `notion_request` accepts a pasted Notion link
  (`notion.so`, `www.notion.so`, `app.notion.com`, `notion.site` and its subdomains) anywhere in
  the path, and as the value of `page_id`, `database_id`, `data_source_id` or `block_id` at any
  depth in the body, and sends the id the link contains, dashed (the link may hold it with or
  without dashes). A peek link's `p` wins over the page behind it, a block link's `#fragment` wins
  under `/v1/blocks/` and in `block_id` (one that isn't an id is refused), and `v` is ignored. A link is not looked up: a database
  link gives the database id, not a data source id (get that from `GET /v1/databases/{id}` →
  `data_sources[]`). A Notion link with no id is refused before anything is sent. So is a link in
  the path whose `?query` holds a `/` or is followed by more path (`<link>?pvs=4/children`), since
  a query value may contain `/` and where it ends can't be known: pass the bare id, or drop the
  link's `?query`. A path link whose query ends the path or stops at a `#fragment` still works, and
  a body id value is parsed whole. Before, Notion answered 400 or 404.
- A path link is also refused when its query holds an API parameter (`filter_properties`, `page_size`,
  `start_cursor`) or its `#fragment` runs into a `?query`, and values under `metadata` (`POST /v1/sessions`)
  are never changed.

### Changed

- `governance_bundle` has at most 4 Notion calls in flight at once (it could start about 9), to
  stay clear of Notion's rate limit. The reply is unchanged.

### Fixed

- The `governance_bundle` Preferences read can no longer loop forever: it stops if Notion repeats a
  cursor, or after 20 pages, returns the rows read so far and says in `errors` which happened, how
  many rows were read, and whether they are in the reply (rows too long for one reply, or moved to
  `pending`, are said to be left out).
- Following `governance_bundle`'s `pending` can no longer return the same `pending` forever. A
  section that can't fit beside the warnings its follow-up call would raise again (the README's
  unrendered-block or truncation notes, the Preferences paging entry) now comes back null with an
  `errors` entry saying how to read it with `notion_request`, as an oversized section already did.
- **Stringified parts of a body are unwrapped**: some clients send nested parts of
  `notion_request`'s body as JSON strings (`{ "filter": "{\"property\":...}" }`), which Notion
  rejected with 400 validation_error. A string is now parsed in two places only: at the top
  level of the body for `filter`, `sorts`, `properties`, `children`, `parent`, `icon`, `cover`
  and `title`, and anywhere inside `filter` for `and`, `or` and `filter` (compound filters).
  It must parse to an object, or to a list whose items are all objects (`title` only to a non-empty list), so a
  plain-text meeting note title such as `[2025, 2026]` stays as sent. Nothing else is unwrapped at depth, so page text,
  `rich_text`, captions (including a chart view's `configuration.caption`), descriptions,
  nested `children`, property values and filter values stay as sent; a string that doesn't
  parse is passed on so Notion's error names the field.

## 1.11.0

The server looks for a page whose create timed out, and page edits can be guarded against overwriting a newer change.

Deployed 2026-11-29 as version `3909056c-956f-4916-aedd-f18e6b0efa1c`; previous version (1.10.0) `749e4848-ad43-4916-895c-b21766f23167`.

### Added

- **Create recovery**: when `POST /v1/pages` times out, fails on the network or gets a 5xx (500/502/503/504/529),
  the Worker looks under the parent (data source, database or page) for a page with the same title,
  created by the integration around the time of the call (a database through its one data source).
  Exactly one match, made in the minute of the call or later, is returned as the result, with
  `recovered_after` and a `note`; a match from the minute before, or one whose creator couldn't be
  checked, is only named as a candidate. Otherwise the original error and class come back with what
  was found appended. The lookup gives up after 12 s, and the create is never re-sent. Logged as
  `event: "create_recovery"`.
- **Edit guard**: the optional `expect_last_edited_time` argument of `notion_request`, for
  `PATCH /v1/pages/{id}` and `PATCH /v1/pages/{id}/markdown`. The page is read first, and if it was
  last edited in a different minute the call fails with `class=conflict` and nothing is sent. It is
  checked again before a re-send after a 429. A check, not a lock: edits within the same minute can't
  be told apart.

## 1.10.0

The endpoint spec is now built from Notion's published OpenAPI spec, with a drift check.

Deployed 2026-11-29 as version `749e4848-ad43-4916-895c-b21766f23167`; previous version (1.9.0) `affb67f3-b6e5-4b06-9b9b-b59e1cbfe514`.

### Added

- **Imported endpoints** in `notion_find_endpoints`, such as views, file uploads, meeting notes,
  database create and update, and comment get, update and delete. OAuth endpoints are left out.
- `npm run spec:refresh` rebuilds `src/notion-openapi.json` and `spec/spec-lock.json` from
  `developers.notion.com/openapi.json` (`--from <file>` uses a saved copy).
- `npm run spec:check` reports drift from the committed spec and lock: a new latest API version,
  added, removed and changed operations, and frozen operations that changed upstream. Exit 0 no
  drift, 1 drift, 2 the source couldn't be fetched or parsed.
- **Schema lookups by `$ref`**: pass a `#/components/...` `$ref` left in an `operation_id` reply as
  `operation_id` to get that schema, resolved and capped the same way. A reply that still holds a
  `$ref` says so in its `note`.

### Changed

- **Spec source**: the 24 operations from the makenotion/notion-mcp-server file are frozen
  (`spec/policy.json`), with unchanged schemas and `Notion-Version`; everything else comes from
  Notion's spec. **`notion_request` sends `Notion-Version: 2026-03-11` for the imported
  endpoints**, which got the default `2025-09-03` before. That version is breaking (for example
  `archived` became `in_trash`), so a caller of, say, `PATCH /v1/databases/{id}` must use the new
  shapes. Paths in neither list still get `2025-09-03`.
- **`operation_id` lookups are capped at 6,000 characters.** A bigger schema comes back with
  `trimmed: true` and a note, with nested schemas left as `$ref` names (and, for a very large
  inline schema, descriptions and deeper detail left out). Smaller results are unchanged.
- Endpoints whose body must be a multipart file upload (sending a file upload's bytes, uploading a
  skill) say in their summary that `notion_request` can't send them; it sends JSON only.
- `spec:refresh` refuses to write when Notion's latest API version isn't `importedVersion` in
  `spec/policy.json`, so imported schemas and their `Notion-Version` header can't drift apart.

## 1.9.0

Reads survive more transient Notion failures, and a rejected request body points at its schema.

Deployed 2026-11-29 as version `affb67f3-b6e5-4b06-9b9b-b59e1cbfe514`, together with 1.8.0; previous version (1.7.0) `2737b97c-ab9b-4d71-b65e-7b20932220f0`.

### Added

- **400 schema hint**: a `validation_error` now ends with "For this endpoint's parameters and body
  schema, call notion_find_endpoints with operation_id=<id>." when the method and path name one
  endpoint in the spec. A template without parameters that matches exactly wins over one with a
  `{parameter}` (`/v1/users/me` is `get-self`, not `get-user`); paths that match none or several
  get no hint.

### Changed

- **500 and 529 are retried for reads**, like 502/503/504. Writes are still never re-sent on a 5xx.
  A schema write that gets any of them now turns the schema cache off for 5 minutes (`suspect`),
  as 502/503/504 already did. A 529 (`service_overload`) read with a usable `Retry-After` header
  (or body `retry_after` without one) waits that long, like a 429 and under the same 20 s budget,
  instead of the jitter backoff; without either it gets the backoff.
- **A 429 without a usable `Retry-After` header** waits as long as the error body's
  `additional_data.retry_after` says (same caps; 1 s if that is missing too). That value is read
  as Notion documents it, a string of whole seconds (`"7"`), or as a number. A numeric header
  wins, including `Retry-After: 0`, which now retries at once instead of waiting 1 s. When the
  retries run out, the error's `retry_after=<n>s` tag also comes from the body if the header had none.
- **5xx and network backoff has full jitter**: a random wait between 0 and the old fixed delay.
  429 waits are unchanged.

## 1.8.0

Tool metadata: display titles, read-only hints, and 2026-07-28 cache hints for the tool list.

Not deployed on its own; it went live with 1.9.0.

### Added

- **Tool titles**: `notion_find_endpoints` is "Find Notion endpoints", `notion_request` "Call the
  Notion API", `governance_bundle` "Governance bundle".
- **Read-only hints**: `notion_find_endpoints` has `readOnlyHint: true, openWorldHint: false` (it
  only searches the bundled spec); `governance_bundle` has `readOnlyHint: true`. `notion_request`
  has none, since it can write and delete.
- **Cache hints** (2026-07-28 revision only): `tools/list` and `server/discover` carry
  `ttlMs: 300000` and `cacheScope: "private"`, set through the SDK's `cacheHints` server option.
  The tool list only changes on a deploy, so a client may see a new one up to 5 minutes late.
  2025-era replies are unchanged.

## 1.7.0

Smaller row-query replies: queries default to `format: "values"`, and compact output leaves out signed file links.

Deployed 2026-11-28 as version `2737b97c-ab9b-4d71-b65e-7b20932220f0`; previous version (1.6.0) `7810c8b3-fe3c-42f0-9b3c-8539025ce79f`.

### Security

- Bumped the transitive `hono` (4.13.14 to 4.13.23) and `@hono/node-server` (2.1.5 to 2.1.11),
  pulled in by `@modelcontextprotocol/sdk`, to clear 7 Dependabot alerts. Neither package is in
  the deployed Worker bundle, so the live server was never exposed and no deploy is needed.

### Added

- **File-link marker in compact output**: a Notion-hosted file (`{ type: "file", file: { url,
  expiry_time } }`, in icons, covers, files properties and file/image blocks) now reads
  `file: "Notion-hosted file; signed link left out (expires hourly). Use format raw for the link."`;
  `name` and `caption` stay, and external and `file_upload` files are unchanged. Use `format: "raw"`
  for the link.

### Changed

- **Row queries default to `format: "values"`** (`POST /v1/data_sources/{id}/query` and
  `POST /v1/databases/{id}/query`): a 2-row query on a 40-property data source drops from 5,602 to
  about 1,950 characters, so more rows fit per reply. Pass `format: "compact"` for the old shape.
  Search, page reads and writes still default to compact, and an explicit `format` always wins.
  The remembered `page_size` per endpoint is keyed by the format actually used. Values lists keep
  Notion's `request_status`, so a query capped at 10,000 results still says so, and every column
  name is kept, including `__proto__`.
- CI also runs the unit tests in a shuffled order (`npm run test:shuffle`, Node 26) with a fresh
  random seed each run, printed in the log; `TEST_SEED=<n>` replays it locally.

## 1.6.0

Fewer Notion calls per `governance_bundle`, and no call waits on Notion forever.

Deployed 2026-11-28 as version `7810c8b3-fe3c-42f0-9b3c-8539025ce79f`; previous version (1.5.0) `4eb52db3-c202-46d0-b9c5-dd21691017bc`.

### Added

- **`fresh`** on `governance_bundle`: read store schemas live instead of from the 5-minute
  schema cache. A `pending` follow-up keeps `fresh: true`.
- **`cache`** on each `notion_call` log line for a cacheable schema read: `hit`, `miss` (no
  entry), `expired` (an entry past its 5-minute TTL) or `bypass` (a live read was asked for), so
  the hit rate and the TTL can be measured.
- Per-call timeouts on Notion requests: 10 s for reads (retried once), 30 s for writes (never
  re-sent; the error says the write may still land, to check for it by a stable identifier, and
  not to resend just because a first read-back shows nothing). Logged as
  `error: "timeout"`. Timeouts don't use up the network-failure retries. The optional
  `NOTION_TIMEOUT_MS` var sets the read timeout (writes get 3 times as long). A schema change
  that times out may still land, so it turns the schema cache off for 5 minutes (logged
  `cache: "suspect"`; a `noCache` read in that window doesn't fill it either). A rate-limit or
  server error whose body stalls or fails mid-way is handled as that error, not as a timeout or
  network error.
- `error: "reply_lost"` (`class=reply_lost`): a write whose 2xx status arrived but whose body
  was then lost (connection drop, or a stall past the deadline) is reported with its status as
  having landed (find it by a stable identifier, don't resend), not as "may have landed".
  Reads in the same situation are retried as before.

### Changed

- `governance_bundle` store schemas (Activity Log, Preferences and named `schemas`) use the
  5-minute schema cache; the README, guides and Preferences rows are still read live. A cached
  Preferences schema that rejects the scope (or lacks an option the bundle needs) is re-read
  live once before the error is returned; the whole reply (including a named Preferences schema)
  and the cache then use the live copy. A schema read twice in one call is fetched once.
- A schema write (any non-GET to `/v1/databases/…` or `/v1/data_sources/…` other than a query)
  clears the whole schema cache, not only its own path, since a database write can change its
  data sources. So does a page create or update that sets properties, since it can add a
  select or multi_select option.

### Fixed

- A schema read that overlapped a write could refill the cache with pre-write data.
- A Notion reply that stalled mid-body was neither retried nor logged.
- A schema write that gets a 502, 503 or 504 also turns the schema cache off for 5 minutes
  (`cache: "suspect"`), since its outcome is just as unknown as a timed-out one.
- `notion_call` lines for calls that end in a timeout, network failure or lost reply now
  include `retries`.
- A `NOTION_TIMEOUT_MS` whose write timeout (3×) would exceed 2147483647 ms (for example `1e308`)
  falls back to the defaults instead of leaving writes without a deadline.

## 1.5.0

`notion_request` can opt one request into a Notion API beta.

Deployed 2026-11-27 as version `4eb52db3-c202-46d0-b9c5-dd21691017bc`; previous version (1.4.1) `0861eb91-0153-4ba8-8a2f-445997e79a37`.

### Added

- **`betas`** on `notion_request`: allowlisted Notion API beta flags, sent as the `Notion-Beta`
  header. The allowlist is `status-group-filters-2026-10-06`, which enables status group
  filters (`group_equals` / `group_does_not_equal`); with it, `equals` / `does_not_equal` match
  option names only. Malformed, unlisted or repeated flags are rejected before anything is sent
  to Notion. Requests without `betas` are unchanged and send no beta header.
- **A missing beta named by Notion** ("require the Notion-Beta: … header") now comes back with
  the `betas` argument to pass, when that flag is allowlisted.

### Changed

- A schema read sent with `betas` neither uses nor fills the 5-minute schema cache, since a
  beta can change the response. Each logged call that sent betas lists them.

## 1.4.1

Two common caller mistakes are now repaired or explained by the server.

Deployed 2026-11-18 as version `0861eb91-0153-4ba8-8a2f-445997e79a37`; previous version (1.4.0) `fb3e7eea-e693-48a1-a78e-7b7bab377f9e`.

### Fixed

- **`filter_properties` in a request body** was rejected by Notion ("body.filter_properties
  should be not present"). Notion takes it only in the query string, so `notion_request` now
  moves it there, joined with any `filter_properties` already in `query`.
- **A database id sent to a page endpoint** (most often `GET /v1/pages/{id}/markdown`) failed
  with "is a database, not a page" and no way forward. The error now names the database's
  data sources and the `POST /v1/data_sources/{id}/query` call for each, from one cached
  `GET /v1/databases/{id}`. If that lookup fails, it says how to find them.

## 1.4.0

A `governance_bundle` over the reply cap is now always valid JSON.

Deployed 2026-11-11 as version `fb3e7eea-e693-48a1-a78e-7b7bab377f9e`; previous version (1.3.0) `662e0080-248e-4041-b3e4-bb1aea73a1c7`.

### Fixed

- **`governance_bundle` over 24,000 characters was cut mid-string**, so the reply wasn't JSON
  (seen with 3 guides and 2 schemas, 32,980 characters). The bundle is now fitted by whole
  sections: the core first, then schemas, then guides, each in the order asked for. What
  didn't fit is named in a top-level `pending`, which is exactly the arguments of the call
  that returns it. A single guide, schema or README too long for any reply is `null`, with the
  `notion_request` call that reads it in `errors`.
- **Bench "Saved" column** compared totals even when the reply cap left raw and compact with
  different row counts. With different counts it now reports the saving per row and says so.

### Added

- **`sections`** on `governance_bundle`: which of `readme`, `activity_log_fields` and
  `preferences` to return (omitted = all; `[]` = only the named guides and schemas). A
  `pending` follow-up uses it, so the core isn't sent or queried twice. The README is still
  read on every call, because its tables resolve everything else.

- **One log line per tool call**: `{"event":"tool_call","tool":…,"ms":…,"error":…}`, so timing a
  call is one filter in `wrangler tail` or Workers Logs. It holds no request or reply content.

### Removed

- **`offset`** on `governance_bundle`. It re-read everything live and cut by characters, so
  parts could come from different versions of a page. `pending` replaces it. `offset` on
  `notion_request` is unchanged.

### Changed

- The server's reported version now comes from `package.json`.

## 1.3.0

Governance release. Adds an optional tool that gives an agent everything it reads from a
Notion governance setup at session start in one live call. Deployments without the new var
see no change.

### Added

- **`governance_bundle`** (listed only when `GOVERNANCE_README_ID` is set). One read-only call
  returns the README page's Markdown, the Activity Log's field list (name, type, options,
  description), and the `Adopted` Preferences rows for a `scope` plus `Whole workspace`
  (`Preference`, `Strength`, `Scope` only). Optional `guides` and `schemas` (up to 3 names
  each) add guide pages and store field lists. Stores and guides are found through the
  README's own `## Where things go` and `## Guides` tables (by heading and column header), so
  no IDs live in code. `errors` is always the first key; a part that couldn't be read is
  `null` with its reason, and only an unreadable README fails the call. `offset` reads a
  bundle over the 24,000-char cap in parts.
- **One `notion_call` log line per Notion call** in Workers Logs: method, path, status, `ms`,
  retries, and whether the schema cache answered. Query strings, bodies and the token are
  never logged.
- `test/smoke.mjs`: bundle checks when the tool is listed; `SMOKE_SCOPE` and
  `SMOKE_EXPECT_BUNDLE=1`. The bench takes a `tool` call type.
- `npm run bench`: `BENCH_CALLS=users_me,page` runs only the named calls.

### Changed

- `notionRequest` takes `noCache`, which skips the 5-minute schema cache (the bundle always
  uses it, so a rule edited a minute ago shows up).
- `src/notion.ts` imports the OpenAPI JSON with `with { type: "json" }` (so `node --test` can
  load it), and `tsconfig` uses `module: ESNext`.
- README: tool-definition token counts re-measured (this server 1,746; official connector 77
  tools, 104,604). Not yet re-measured with `governance_bundle`.

### Fixed

- `test/e2e-mock.sh` left `wrangler` and `workerd` running after every run (the trap killed only
  the `npx` wrapper), so a later run could test a stale server. It now stops the whole process
  group.

## 1.2.0

Pagination and error-handling release. Fixes lists that came back with `has_more: true` and
no `next_cursor`, which scheduled agents read as a broken Notion API and stopped after the
first 8 to 12 rows.

### Behavior changes (read before upgrading)

- **A list too long for one reply is fetched again with a smaller `page_size`**, and that
  second response is returned whole. Its rows and `next_cursor` agree, so following the
  cursor skips nothing. The reply carries `page_size_reduced_to` and a `note`. 1.1.0 instead
  cut rows after the fact, dropped `next_cursor`, and forced `has_more: true`; that is now
  only the fallback when no smaller page works (for example, a single row over the cap).
  Cost: such a call makes two Notion requests the first time; the size that fit is
  remembered per endpoint in the isolate, so later pages cost one.
- **429s are retried for every method** (Notion refused the request unrun), honoring
  `Retry-After`: each wait at most 10 s, at most 3 retries. **502/503/504 and network
  failures are retried only for reads** (GET, search, queries); a write is never re-sent
  after it may have run.
- **Errors end with a tag**, `[class=rate_limited; retryable; retry_after=4s]`, so a caller
  can tell rate limits, quota (`usage_limit_reached`, not retryable), auth, not-found,
  conflict, invalid-request, upstream and network failures apart, and knows when a write was
  not repeated.

### Added

- `npm run test:e2e`: starts the real Worker against a mock Notion (250 wide rows) and walks
  it twice through MCP, checking for lost cursors, cut rows, duplicates and scan agreement.
- `test/scan.mjs`: the same walk against a live endpoint (`SCAN_DATA_SOURCE_ID`, rate-limited
  by `SCAN_DELAY_MS`); read-only.
- `test/scan-endpoints.mjs` (part of `test:e2e`): walks search, block children, comments, page
  property items and users on the mock (120 wide items each) with the same checks.

## 1.1.0

Token-efficiency release. Tool results are much smaller by default, and long results
no longer cut off silently.

### Behavior changes (read before upgrading)

- **Responses are compact by default.** `notion_request` drops nulls, opaque property and
  option ids and false flags, and returns rich text as plain text (links kept), users as
  ids and select options as names. Anything that parses Notion's full JSON must pass
  `format: "raw"`. (8c01d55)
- **GET and DELETE on `/mcp` return 405.** The server now uses the MCP SDK v2 handler:
  stateless, and it answers the portal's `server/discover` (protocol 2026-07-28) natively
  instead of failing with 400 and falling back to `initialize`. POST clients are
  unaffected. (5e6edd5)
- **`notion_find_endpoints` returns at most 8 matches** (it used to return every match for
  a broad query). (8da76ab)
- **Tool results are minified JSON**, no indentation. (2717ad1)

### Added

- `format: "values"`: rows as `{ id, url, last_edited_time, props }`, empty properties
  dropped, formulas and rollups computed. Relations with more items than Notion returned
  are flagged in `incomplete`. (1313286, df5b09c, 4829a01)
- `offset` paging for long non-list reads; a cut result ends with a marker giving the next
  offset. Writes never offer an offset, so a cut write result can't be replayed. (1313286,
  df5b09c, 4bd2798)
- Long lists keep whole rows (still valid JSON), report `truncated_rows`, and hint at a
  smaller `page_size`; `next_cursor` is dropped when rows were left out, since it would
  skip them. (df5b09c, f68c77a)
- Array query parameters repeat the key, so `filter_properties` can take several names.
- Page reads are steered to `GET /v1/pages/{id}/markdown`, returned as plain Markdown with
  Notion's truncation flags kept. (ce165ac)
- `GET` database and data source schemas are cached for 5 minutes per isolate; writes clear
  the cache.
- `npm run bench`: token counts for tool definitions and typical results. (bdf3e31)
- `npm run smoke`: read-only live checks of a running server (version, `values` vs `raw`,
  offset rules, error results, 405s). Setup is in the file header.

### Fixed

- `serverInfo.version` reported `1.0.0` for v1.0.1; it now matches the release.

## 1.0.1

Fixes after the initial release.

## 1.0.0

Initial release: Notion API MCP server on Cloudflare Workers behind Cloudflare Access and
an MCP server portal.
