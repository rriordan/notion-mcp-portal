/** The endpoints in the Notion OpenAPI spec, and which of them a concrete request path names. */
import type { Spec } from "./notion.ts";
import spec from "./notion-openapi.json" with { type: "json" };

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

export type Op = {
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  description?: string;
  raw: Record<string, unknown>;
};

export const OPS: Op[] = Object.entries((spec as unknown as Spec).paths).flatMap(([path, ops]) =>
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

/** Each template as a pattern in which a {parameter} stands for one path segment. */
const ROUTES = OPS.map((op) => ({ op, re: new RegExp("^" + op.path.replace(/\{[^}]+\}/g, "[^/]+") + "$") }));

/**
 * The spec path templates (/v1/data_sources/{data_source_id}/query) a concrete path fits, for
 * this method, or for any method when none is given.
 */
export function matchTemplates(method: string | undefined, path: string): string[] {
  const p = path.split("?")[0];
  return ROUTES.filter((r) => (!method || r.op.method === method.toUpperCase()) && r.re.test(p)).map((r) => r.op.path);
}

/**
 * The operationId whose template matches a concrete path (/v1/pages/0b1f-… is /v1/pages/{page_id}),
 * ignoring any query string. A template without a {parameter} that matches exactly wins
 * (/v1/users/me is its own operation, though it also fits /v1/users/{user_id}); otherwise
 * undefined when none matches or more than one does.
 */
export function findOperation(method: string, path: string): string | undefined {
  const p = path.split("?")[0];
  const found = ROUTES.filter((r) => r.op.method === method.toUpperCase() && r.re.test(p));
  const exact = found.filter((r) => !r.op.path.includes("{"));
  if (exact.length === 1) return exact[0].op.operationId;
  return found.length === 1 ? found[0].op.operationId : undefined;
}
