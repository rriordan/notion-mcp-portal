/**
 * The reply to a notion_find_endpoints operation_id lookup: the operation's parameters and request
 * body with local $refs resolved, held under a size cap so a deeply nested schema can't produce a
 * huge reply.
 */
export const MAX_LOOKUP_CHARS = 6_000;
const FULL_DEPTH = 8;
const NOTE = "Trimmed to fit: nested schemas are left as $ref names.";
const PRUNED_NOTE = "Trimmed to fit: nested schemas are left as $ref names, and descriptions or deeper detail are left out.";

/** Resolve local $refs (depth-limited) so the model sees concrete schemas. */
function resolveRefs(root: unknown, node: unknown, maxDepth: number, depth = 0): unknown {
  if (depth > maxDepth || node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((n) => resolveRefs(root, n, maxDepth, depth + 1));
  const obj = node as Record<string, unknown>;
  if (typeof obj.$ref === "string" && obj.$ref.startsWith("#/")) {
    const target = obj.$ref
      .slice(2)
      .split("/")
      .reduce<unknown>((acc, key) => (acc as Record<string, unknown> | undefined)?.[key], root);
    return resolveRefs(root, target, maxDepth, depth + 1);
  }
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, resolveRefs(root, v, maxDepth, depth + 1)]));
}

/**
 * For a schema too big even with no $ref resolved: drop description strings, and replace objects
 * deeper than `maxDepth` with their $ref or type. Lists of plain values (enum, required) stay.
 */
function prune(node: unknown, maxDepth: number, depth = 0): unknown {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.every((n) => n === null || typeof n !== "object") ? node : node.map((n) => prune(n, maxDepth, depth + 1));
  }
  const obj = node as Record<string, unknown>;
  if (depth > maxDepth) {
    if (typeof obj.$ref === "string") return { $ref: obj.$ref };
    return typeof obj.type === "string" ? { type: obj.type } : "…";
  }
  return Object.fromEntries(
    Object.entries(obj)
      .filter(([k, v]) => !(k === "description" && typeof v === "string"))
      .map(([k, v]) => [k, prune(v, maxDepth, depth + 1)]),
  );
}

/**
 * A result within the cap is returned fully resolved. A bigger one is resolved less deeply until
 * it fits, then (if its inline schema alone is too big) pruned, and marked `trimmed`.
 */
export function describeOperation(
  spec: unknown,
  head: { method: string; path: string; summary?: string },
  raw: { parameters?: unknown; requestBody?: unknown },
  cap = MAX_LOOKUP_CHARS,
): Record<string, unknown> {
  const fits = (v: unknown) => JSON.stringify(v).length <= cap;
  const build = (f: (node: unknown) => unknown) => ({ ...head, parameters: f(raw.parameters), requestBody: f(raw.requestBody) });

  const full = build((n) => resolveRefs(spec, n, FULL_DEPTH));
  if (fits(full)) return full;
  // -1 resolves nothing at all.
  for (let depth = FULL_DEPTH - 1; depth >= -1; depth--) {
    const out = { ...build((n) => resolveRefs(spec, n, depth)), trimmed: true, note: NOTE };
    if (fits(out)) return out;
  }
  let out: Record<string, unknown> = {};
  for (let depth = 12; depth >= 0; depth--) {
    out = { ...build((n) => prune(n, depth)), trimmed: true, note: PRUNED_NOTE };
    if (fits(out)) return out;
  }
  return out;
}
