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
 * The operationId whose template matches a concrete path (/v1/pages/0b1f-… is /v1/pages/{page_id}),
 * ignoring any query string. Undefined when none matches or more than one does (/v1/users/me also
 * fits /v1/users/{user_id}).
 */
export function findOperation(method: string, path: string): string | undefined {
  const p = path.split("?")[0];
  const found = ROUTES.filter((r) => r.op.method === method.toUpperCase() && r.re.test(p));
  return found.length === 1 ? found[0].op.operationId : undefined;
}
