/**
 * Property names for hints: when Notion rejects a property name, or a dry run spots one the data
 * source doesn't have, name the data source's properties and the closest one. Pure functions; the
 * schema read itself is in notion.ts (readDataSourceSchema), through the schema cache.
 */

/** Most property names listed; the rest are counted. */
export const MAX_LISTED = 40;

/** An unknown name longer than this gets no "Closest" (nobody's property name is that long). */
export const MAX_SUGGEST_LENGTH = 100;

export interface PropertySet {
  /** Names in schema order. */
  names: string[];
  /** Property ids (filters, sorts and filter_properties take an id too). */
  ids: Set<string>;
}

/** The property names and ids of a data source object, or undefined if it has none. */
export function propertySet(schema: unknown): PropertySet | undefined {
  const props = (schema as { properties?: unknown } | null | undefined)?.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return undefined;
  const names: string[] = [];
  const ids = new Set<string>();
  for (const [key, value] of Object.entries(props)) {
    const p = value as { name?: unknown; id?: unknown } | null;
    names.push(typeof p?.name === "string" ? p.name : key);
    if (typeof p?.id === "string") ids.add(p.id);
  }
  return { names, ids };
}

/** Whether `x` names a property: exactly by name, or by id (raw or percent-decoded). */
export function isKnown(set: PropertySet, x: string): boolean {
  if (set.names.includes(x) || set.ids.has(x)) return true;
  try {
    const decoded = decodeURIComponent(x);
    return set.ids.has(decoded) || [...set.ids].some((id) => safeDecode(id) === decoded);
  } catch {
    return false;
  }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/**
 * The name closest to `x`: a case-insensitive exact match first, then the smallest edit distance
 * (case-insensitive) up to max(2, len/3). Undefined when nothing is that near, and for a name over
 * MAX_SUGGEST_LENGTH characters. A name whose length alone puts it past the limit is skipped, so the
 * work stays bounded (at most 100 × 133 per candidate).
 */
export function closestName(names: string[], x: string): string | undefined {
  if (x.length > MAX_SUGGEST_LENGTH) return undefined;
  const lower = x.toLowerCase();
  const exact = names.find((n) => n.toLowerCase() === lower);
  if (exact !== undefined) return exact;
  const limit = Math.max(2, Math.floor(x.length / 3));
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const n of names) {
    if (Math.abs(n.length - x.length) > limit) continue;
    const d = editDistance(lower, n.toLowerCase());
    if (d <= limit && d < bestDistance) {
      best = n;
      bestDistance = d;
    }
  }
  return best;
}

/** `A, B, C`, or the first 40 and "and N more". */
export function listNames(names: string[]): string {
  const shown = names.slice(0, MAX_LISTED).join(", ");
  return names.length > MAX_LISTED ? `${shown}, and ${names.length - MAX_LISTED} more` : shown;
}

/** ` Closest to "X": Y.`, or "" when nothing is near. */
export function closestText(names: string[], x: string): string {
  const near = closestName(names, x);
  return near === undefined ? "" : ` Closest to "${x}": ${near}.`;
}

/** The hint appended to an error that names an unknown property `x`. */
export function propertyHintText(names: string[], x: string): string {
  return ` Properties in this data source: ${listNames(names)}.${closestText(names, x)}`;
}

/**
 * Prefixes Notion may put before "X is not a property that exists"; only these are stripped, so a
 * name holding "." or ":" (`QA.Status`, `Work: Status`) is kept whole.
 */
const NOTION_PREFIXES = ["body failed validation:", "Invalid property:"];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const UNKNOWN_PROPERTY = [
  /Could not find property with name or id:\s*(.+?)\s*$/i,
  // Notion quotes the parameter name in backticks (seen live 2026-11-30); older wording had none.
  /filter_properties`?\s+contains an invalid attribute:\s*(.+?)\s*$/i,
  new RegExp(`^\\s*(?:(?:${NOTION_PREFIXES.map(escapeRe).join("|")})\\s*)?(.+?) is not a property that exists`, "i"),
];

/** The property name a Notion error message says is unknown, or undefined. */
export function unknownPropertyIn(message: string | undefined): string | undefined {
  if (!message) return undefined;
  for (const re of UNKNOWN_PROPERTY) {
    const x = re.exec(message)?.[1]?.trim();
    if (x) return x;
  }
  return undefined;
}

/** `x` as the schema knows it: a trailing "." is the message's, unless a property's name ends in one. */
export function trimMessageDot(names: string[], x: string): string {
  if (!x.endsWith(".") || names.some((n) => n.toLowerCase() === x.toLowerCase())) return x;
  return x.slice(0, -1);
}
