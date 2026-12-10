#!/usr/bin/env bash
# End-to-end checks (pagination, governance_bundle, workspace_impact, the webhook receiver and workspace_changes, betas, default formats, timeouts, tool metadata, create recovery, edit guard, dry run, error hints, transport) against a mock Notion (no token, no network).
# Starts the real Worker locally, walks a 250-row data source twice through MCP, stops the Worker.
#   npm run test:e2e
set -u
cd "$(dirname "$0")/.."
PORT="${E2E_PORT:-8788}"
LOG="$(mktemp)"
STATE="$(mktemp -d)" # a fresh local D1 each run, so the receiver starts unverified
# Job control puts wrangler in its own process group, so the trap stops wrangler and workerd
# too, not just the npx wrapper (a leftover dev server would keep the port and serve the next run).
set -m
npx wrangler dev -c test/wrangler.mock.jsonc --local --persist-to "$STATE" --port "$PORT" >"$LOG" 2>&1 &
PID=$!
set +m
trap 'kill -- -"$PID" 2>/dev/null; wait "$PID" 2>/dev/null; rm -rf "$LOG" "$STATE"' EXIT
for _ in $(seq 1 60); do
  curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break
  kill -0 "$PID" 2>/dev/null || { echo "wrangler dev exited early:"; cat "$LOG"; exit 1; }
  sleep 1
done
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" SCAN_DATA_SOURCE_ID=mock-ds SCAN_DELAY_MS=0 node test/scan.mjs &&
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" node test/scan-endpoints.mjs &&
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" node test/bundle-e2e.mjs &&
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" node test/impact-e2e.mjs &&
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" node test/changes-e2e.mjs &&
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" node test/beta-e2e.mjs &&
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" node test/format-e2e.mjs &&
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" node test/timeout-e2e.mjs &&
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" node test/metadata-e2e.mjs &&
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" node test/recover-e2e.mjs &&
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" node test/hint-e2e.mjs &&
SMOKE_MCP_URL="http://127.0.0.1:$PORT/mcp" node test/transport-e2e.mjs
