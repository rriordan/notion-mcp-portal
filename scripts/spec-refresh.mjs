// Rebuilds src/notion-openapi.json and spec/spec-lock.json from Notion's published spec, or checks
// them for drift.
//   npm run spec:refresh [-- --from <file>]
//   npm run spec:check [-- --from <file>] [--json]
// --check exit codes: 0 no drift, 1 drift, 2 the check couldn't run (source not fetched or parsed).
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SOURCE_URL, buildLock, buildSpec, diff, serialize } from "./spec-build.mjs";

const SPEC = "src/notion-openapi.json";
const LOCK = "spec/spec-lock.json";
const POLICY = "spec/policy.json";
const FETCH_TIMEOUT_MS = 30_000;
const USAGE = "usage: spec-refresh.mjs [--check [--json]] [--from <file>]";

class SourceError extends Error {}

function parseArgs(argv) {
  const args = { check: false, json: false, from: undefined };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--check") args.check = true;
    else if (argv[i] === "--json") args.json = true;
    else if (argv[i] === "--from" && argv[i + 1]) args.from = argv[++i];
    else throw new Error(`unknown or incomplete argument "${argv[i]}"\n${USAGE}`);
  }
  if (args.json && !args.check) throw new Error(`--json needs --check\n${USAGE}`);
  return args;
}

async function loadSource(from, fetchImpl) {
  let body, lastModified, etag;
  try {
    if (from) body = readFileSync(resolve(from), "utf8");
    else {
      const res = await fetchImpl(SOURCE_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      body = await res.text();
      lastModified = res.headers.get("last-modified") ?? undefined;
      etag = res.headers.get("etag") ?? undefined;
    }
    const spec = JSON.parse(body);
    const hasOperations = Object.keys(spec?.paths ?? {}).some((p) => p.startsWith("/v1/"));
    if (typeof spec?.openapi !== "string" || !hasOperations) throw new Error("not an OpenAPI spec with /v1/ paths");
    return { spec, meta: { body, lastModified, etag } };
  } catch (e) {
    throw new SourceError(`Couldn't fetch or parse ${from ?? SOURCE_URL}: ${e.message}. Notion may have moved the file.`);
  }
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const code = (s) => `\`${String(s).replace(/[`\r\n]/g, "")}\``;

function report(d, specChanged) {
  const drift = specChanged || d.added.length + d.removed.length + d.changed.length > 0 || d.versions_changed !== null;
  const lines = ["# Notion spec drift check", ""];
  if (!drift) return { drift, markdown: [...lines, "No drift."].join("\n") };
  if (d.versions_changed) {
    const { from, to } = d.versions_changed;
    lines.push(`**New latest API version:** ${code(to.join(", ") || "none")} (was ${code(from.join(", ") || "none")}). Review before refreshing.`, "");
  }
  lines.push(
    `Added: ${d.added.length}, removed: ${d.removed.length}, changed: ${d.changed.length}; frozen needing review: ${d.frozen_changed.length}.`,
    "",
  );
  const frozen = new Set(d.frozen_changed);
  for (const kind of ["added", "removed", "changed"]) {
    for (const key of d[kind]) lines.push(`- ${kind} ${code(key)}${frozen.has(key) ? " (frozen: review)" : ""}`);
  }
  if (specChanged) lines.push("", `The rebuilt spec differs from the committed ${code(SPEC)}: run ${code("npm run spec:refresh")}.`);
  return { drift, markdown: lines.join("\n").trimEnd() };
}

/** The CLI. Returns the exit code; `root` is the repository to read and write. */
export async function run(argv, { root, fetchImpl = globalThis.fetch, log = console.log, error = console.error }) {
  try {
    const args = parseArgs(argv);
    const { spec: notion, meta } = await loadSource(args.from, fetchImpl);
    const policy = readJson(join(root, POLICY));
    const specText = readFileSync(join(root, SPEC), "utf8");
    const built = buildSpec(notion, JSON.parse(specText), policy);
    const builtText = serialize(built);
    const lock = buildLock(notion, policy, meta);

    if (args.check) {
      const lockFile = join(root, LOCK);
      const committed = existsSync(lockFile) ? readJson(lockFile) : undefined;
      const d = diff(committed, lock, policy);
      const { drift, markdown } = report(d, builtText !== specText);
      log(args.json ? JSON.stringify({ drift, spec_changed: builtText !== specText, ...d }, null, 2) : markdown);
      return drift ? 1 : 0;
    }

    // Imported schemas are Notion's latest version's, so their header has to say that version.
    if (lock.latest_versions.length && !lock.latest_versions.includes(policy.importedVersion)) {
      throw new Error(
        `Notion's spec now documents API version ${lock.latest_versions.join(", ")}, but ${POLICY} imports at ${policy.importedVersion}. ` +
          "Review that version's changes, set importedVersion, then refresh. Nothing was written.",
      );
    }
    mkdirSync(join(root, "spec"), { recursive: true });
    writeFileSync(join(root, SPEC), builtText);
    writeFileSync(join(root, LOCK), serialize(lock));
    const count = Object.values(built.paths).reduce((n, item) => n + Object.values(item).filter((op) => op?.responses).length, 0);
    log(`Wrote ${SPEC}: ${count} operations (${policy.frozen.length} frozen), ${Buffer.byteLength(builtText)} bytes.`);
    log(`Wrote ${LOCK}: ${Object.keys(lock.ops).length} upstream operations, latest version ${lock.latest_versions.join(", ") || "unknown"}.`);
    return 0;
  } catch (e) {
    error(e instanceof SourceError ? e.message : `spec refresh failed: ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await run(process.argv.slice(2), { root: fileURLToPath(new URL("..", import.meta.url)) });
}
