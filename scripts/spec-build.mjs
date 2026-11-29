// Builds src/notion-openapi.json from Notion's published OpenAPI spec (pure functions, no I/O).
// Frozen operations (spec/policy.json) are copied from the current file, with the components they
// reference; every other operation is imported from Notion's spec. Run it with spec-refresh.mjs.
import { createHash } from "node:crypto";

export const SOURCE_URL = "https://developers.notion.com/openapi.json";
export const MAX_DESCRIPTION = 300;
const METHODS = ["get", "post", "put", "patch", "delete"];
const VERSION_HEADER = "Notion-Version";

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const sortedKeys = (o) => Object.keys(o ?? {}).sort();
const mapValues = (o, fn) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fn(v, k)]));

/** The bytes written to disk: 2-space indent and a trailing newline. */
export const serialize = (value) => JSON.stringify(value, null, 2) + "\n";

/** JSON with every object's keys sorted, so equal definitions give equal text. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (!isObj(value)) return JSON.stringify(value) ?? "null";
  return `{${sortedKeys(value).map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}

export const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** "GET /v1/x/{a}" and "GET /v1/x/{b}" are the same operation, whatever the parameter is called. */
const shapeOf = (key) => key.replace(/\{[^}]*\}/g, "{}");

const excluded = (path, policy) => (policy.exclude ?? []).some((prefix) => path.startsWith(prefix));

// ---------------------------------------------------------------------------
// $ref handling, for any components section (schemas, parameters, requestBodies, …)
// ---------------------------------------------------------------------------
function parseRef(ref) {
  const m = /^#\/components\/([^/]+)\/([^/]+)(\/.*)?$/.exec(ref);
  if (!m) return null;
  return { section: m[1], name: m[2].replace(/~1/g, "/").replace(/~0/g, "~"), rest: m[3] ?? "" };
}

/** A copy of `node` with every component reference ($ref and discriminator mapping) passed through `fn`. */
function mapRefs(node, fn) {
  if (Array.isArray(node)) return node.map((n) => mapRefs(n, fn));
  if (!isObj(node)) return node;
  return mapValues(node, (v, k) => {
    if (k === "$ref" && typeof v === "string") return fn(v);
    if (k === "discriminator" && isObj(v) && isObj(v.mapping)) {
      return { ...v, mapping: mapValues(v.mapping, (ref) => (typeof ref === "string" ? fn(ref) : ref)) };
    }
    return mapRefs(v, fn);
  });
}

function refsIn(node) {
  const found = [];
  mapRefs(node, (ref) => {
    if (parseRef(ref)) found.push(parseRef(ref));
    return ref;
  });
  return found;
}

const idOf = ({ section, name }) => `${section}/${name}`;
const lookup = (spec, { section, name }) => spec.components?.[section]?.[name];

/** Every component reachable from `roots` in `spec`, as a Map of "section/name" -> { section, name, def }. */
function closure(spec, roots) {
  const found = new Map();
  const queue = refsIn(roots);
  while (queue.length) {
    const ref = queue.pop();
    const id = idOf(ref);
    if (found.has(id)) continue;
    const def = lookup(spec, ref);
    if (def === undefined) throw new Error(`spec refers to a missing component: #/components/${id}`);
    found.set(id, { section: ref.section, name: ref.name, def });
    queue.push(...refsIn(def));
  }
  return found;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------
const resolveParam = (spec, p) => (typeof p?.$ref === "string" && parseRef(p.$ref) ? lookup(spec, parseRef(p.$ref)) : p);

const isVersionParam = (spec, p) => {
  const r = resolveParam(spec, p);
  return r?.name === VERSION_HEADER && r?.in === "header";
};

/** The operation's parameters, with path-level ones it doesn't override put first. */
function mergedParameters(spec, pathItem, op) {
  const keyOf = (p) => {
    const r = resolveParam(spec, p);
    return `${r?.in} ${r?.name}`;
  };
  const own = op.parameters ?? [];
  const ownKeys = new Set(own.map(keyOf));
  return [...(pathItem.parameters ?? []).filter((p) => !ownKeys.has(keyOf(p))), ...own];
}

/**
 * Notion's operation as we ship it: path-level parameters folded in, our inline Notion-Version
 * header, and neither responses nor vendor extensions (the server reads only parameters and the
 * request body, and response schemas are most of the size).
 */
export const MULTIPART_MARK = "(multipart body: notion_request can't send it)";

function importOperation(spec, pathItem, op, version) {
  const header = { name: VERSION_HEADER, in: "header", required: true, schema: { type: "string", default: version } };
  const all = mergedParameters(spec, pathItem, op);
  const at = all.findIndex((p) => isVersionParam(spec, p));
  const parameters = all.filter((p) => !isVersionParam(spec, p));
  parameters.splice(at < 0 ? parameters.length : at, 0, header);
  const kept = Object.fromEntries(Object.entries(op).filter(([k]) => !k.startsWith("x-")));
  // notion_request sends JSON only, so say so on an operation whose body has to be a file upload.
  const types = Object.keys(op.requestBody?.content ?? {});
  if (types.length && !types.includes("application/json") && types.some((t) => t.startsWith("multipart/"))) {
    kept.summary = `${op.summary ?? op.operationId ?? ""} ${MULTIPART_MARK}`.trim();
  }
  return { ...kept, parameters, responses: { 200: { description: "Successful response" } } };
}

function trimDescriptions(node) {
  if (Array.isArray(node)) return node.map(trimDescriptions);
  if (!isObj(node)) return node;
  return mapValues(node, (v, k) => {
    if (k !== "description" || typeof v !== "string" || v.length <= MAX_DESCRIPTION) return trimDescriptions(v);
    // Don't cut a surrogate pair in half.
    return v.slice(0, MAX_DESCRIPTION).replace(/[\uD800-\uDBFF]$/, "") + "…";
  });
}

/** Operations of a spec as [key, method, path, pathItem, op], sorted by path then method. */
function operations(spec, policy) {
  return sortedKeys(spec.paths)
    .filter((path) => !excluded(path, policy))
    .flatMap((path) =>
      METHODS.filter((m) => spec.paths[path][m]).map((m) => [`${m.toUpperCase()} ${path}`, m, path, spec.paths[path], spec.paths[path][m]]),
    );
}

/** Our spec: the frozen operations of `currentSpec` plus everything else in `notionSpec`. */
export function buildSpec(notionSpec, currentSpec, policy) {
  // Frozen part: operations, their path-level keys, and exactly the components they reference.
  // Only this part of the current file is read, so a rebuild never depends on earlier imports.
  const frozen = new Map(); // path -> path item
  const frozenShapes = new Set();
  const operationIds = new Set();
  for (const key of policy.frozen) {
    const [method, path] = key.split(" ");
    const m = method.toLowerCase();
    const item = currentSpec.paths?.[path];
    if (!item?.[m]) throw new Error(`frozen operation is not in the current spec: ${key}`);
    if (!frozen.has(path)) frozen.set(path, Object.fromEntries(Object.entries(item).filter(([k]) => !METHODS.includes(k))));
    frozen.get(path)[m] = item[m];
    frozenShapes.add(shapeOf(key));
    if (item[m].operationId) operationIds.add(item[m].operationId);
  }
  const kept = closure(currentSpec, [...frozen.values()]);
  const versionDefault = currentSpec.components?.parameters?.notionVersion?.schema?.default;
  if (kept.has("parameters/notionVersion") && versionDefault !== policy.defaultVersion) {
    throw new Error(`frozen Notion-Version is ${versionDefault}, but policy.defaultVersion is ${policy.defaultVersion}`);
  }

  // Imported part. Our operationIds win: an imported one that is taken gets a prefix.
  const imported = [];
  for (const [key, method, path, pathItem, op] of operations(notionSpec, policy)) {
    if (frozenShapes.has(shapeOf(key))) continue;
    const out = importOperation(notionSpec, pathItem, op, policy.importedVersion);
    let id = op.operationId || `${method}${path.replace(/[^A-Za-z0-9]+/g, "-")}`;
    while (operationIds.has(id)) id = `notion_${id}`;
    operationIds.add(id);
    imported.push({ method, path, op: { ...out, operationId: id } });
  }
  const needed = closure(notionSpec, imported.map((i) => i.op));

  // A name taken by a different frozen definition is imported under a prefix. So is anything that
  // refers to a prefixed name, since its imported form then differs from the frozen one too.
  const conflicts = new Set(
    [...needed].filter(([id, c]) => kept.has(id) && canonical(kept.get(id).def) !== canonical(c.def)).map(([id]) => id),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (const [id, c] of needed) {
      if (!conflicts.has(id) && kept.has(id) && refsIn(c.def).some((r) => conflicts.has(idOf(r)))) {
        conflicts.add(id);
        grew = true;
      }
    }
  }
  const renames = new Map();
  for (const id of [...conflicts].sort()) {
    const { section, name } = needed.get(id);
    let next = `notion_${name}`;
    while (kept.has(`${section}/${next}`) || notionSpec.components?.[section]?.[next] !== undefined) next = `notion_${next}`;
    renames.set(id, next);
  }
  const rewrite = (node) =>
    mapRefs(node, (ref) => {
      const r = parseRef(ref);
      const next = r && renames.get(idOf(r));
      return next ? `#/components/${r.section}/${next}${r.rest}` : ref;
    });

  const components = {};
  const add = (section, name, def) => ((components[section] ??= {})[name] = def);
  // Security schemes are named by `security`, not by $ref: keep ours, add any new ones of Notion's.
  const schemes = { ...notionSpec.components?.securitySchemes, ...currentSpec.components?.securitySchemes };
  for (const [name, def] of Object.entries(schemes)) add("securitySchemes", name, def);
  for (const { section, name, def } of kept.values()) add(section, name, def);
  for (const [id, { section, name, def }] of needed) {
    if (kept.has(id) && !renames.has(id)) continue; // identical definition: shared
    add(section, renames.get(id) ?? name, trimDescriptions(rewrite(def)));
  }

  const paths = new Map([...frozen].map(([path, item]) => [path, { ...item }]));
  for (const { method, path, op } of imported) {
    if (!paths.has(path)) paths.set(path, {});
    paths.get(path)[method] = trimDescriptions(rewrite(op));
  }
  const orderMethods = (item) => {
    const keys = [...Object.keys(item).filter((k) => !METHODS.includes(k)).sort(), ...METHODS.filter((m) => item[m])];
    return Object.fromEntries(keys.map((k) => [k, item[k]]));
  };

  return {
    openapi: currentSpec.openapi,
    info: {
      title: "Notion API",
      version: currentSpec.info?.version,
      description:
        `Built by \`npm run spec:refresh\` from ${SOURCE_URL}; don't hand-edit. The frozen operations (spec/policy.json) ` +
        "come from the makenotion/notion-mcp-server file, under the MIT license below.",
      license: currentSpec.info?.license,
    },
    servers: currentSpec.servers,
    security: currentSpec.security,
    tags: currentSpec.tags,
    components: Object.fromEntries(
      sortedKeys(components).map((s) => [s, Object.fromEntries(sortedKeys(components[s]).map((n) => [n, components[s][n]]))]),
    ),
    paths: Object.fromEntries([...paths.keys()].sort().map((p) => [p, orderMethods(paths.get(p))])),
  };
}

// ---------------------------------------------------------------------------
// Lock and drift
// ---------------------------------------------------------------------------
/**
 * What Notion published, for the drift check. Each operation's hash covers its definition and every
 * component it reaches, so a schema edit counts. The Notion-Version parameter is left out: a new
 * version is reported once, in latest_versions.
 */
export function buildLock(notionSpec, policy, { body, source = SOURCE_URL, lastModified, etag } = {}) {
  const ops = {};
  for (const [key, , , pathItem, op] of operations(notionSpec, policy)) {
    const parameters = mergedParameters(notionSpec, pathItem, op).filter((p) => !isVersionParam(notionSpec, p));
    const definition = { ...op, parameters };
    const components = Object.fromEntries([...closure(notionSpec, definition)].map(([id, c]) => [id, c.def]));
    ops[key] = sha256(canonical({ definition, components }));
  }
  return {
    source,
    ...(lastModified ? { last_modified: lastModified } : {}),
    ...(etag ? { etag } : {}),
    sha256: sha256(body ?? canonical(notionSpec)),
    latest_versions: notionSpec.components?.parameters?.notionVersion?.schema?.enum ?? [],
    ops: Object.fromEntries(sortedKeys(ops).map((k) => [k, ops[k]])),
  };
}

/**
 * What changed upstream between two locks. `frozen_changed` lists the frozen operations that are
 * also in `changed` or `removed`. `versions_changed` is null or { from, to }.
 */
export function diff(lock, newLock, policy) {
  const before = lock?.ops ?? {};
  const after = newLock?.ops ?? {};
  const added = sortedKeys(after).filter((k) => !Object.hasOwn(before, k));
  const removed = sortedKeys(before).filter((k) => !Object.hasOwn(after, k));
  const changed = sortedKeys(after).filter((k) => Object.hasOwn(before, k) && before[k] !== after[k]);
  const frozen = new Set(policy.frozen.map(shapeOf));
  const from = lock?.latest_versions ?? [];
  const to = newLock?.latest_versions ?? [];
  return {
    added,
    removed,
    changed,
    frozen_changed: [...changed, ...removed].filter((k) => frozen.has(shapeOf(k))).sort(),
    versions_changed: canonical(from) === canonical(to) ? null : { from, to },
  };
}
