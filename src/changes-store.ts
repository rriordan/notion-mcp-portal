/**
 * Where the webhook receiver keeps Notion change events and its verification token, and where
 * workspace_changes reads them: one D1 database bound as CHANGES to both Workers. Each event keeps
 * only its id, type, entity id and type, and time. The schema is created on first use. The MCP
 * Worker's map-sync cron also keeps its run cursor here (job_state).
 */
export interface ChangeEvent {
  event_id: string;
  type: string;
  entity_id: string;
  entity_type: string;
  /** ISO time from the event's own timestamp. */
  ts: string;
}
export interface EntityQuery {
  since: string;
  until?: string;
  types?: string[];
  limit: number;
}
export interface EntityChange {
  entity_id: string;
  entity_type: string;
  types: string[];
  last: string;
  events: number;
}
export interface ChangeStore {
  tokens(): Promise<{ token: string; confirmed: boolean }[]>;
  /** Store a candidate unless `max` are already stored (one atomic statement). true when it is stored now or already was. */
  addCandidate(token: string, at: string, max: number): Promise<boolean>;
  /** Keep only this token, marked confirmed. */
  confirm(token: string): Promise<void>;
  /** false when the event id was already stored (a redelivery). */
  insertEvent(e: ChangeEvent): Promise<boolean>;
  /** Delete events older than `before`; returns how many. */
  purge(before: string): Promise<number>;
  /** Entities changed in the window, newest last change first, ties by entity id. */
  entities(q: EntityQuery): Promise<EntityChange[]>;
  counts(q: Omit<EntityQuery, "limit">): Promise<Record<string, number>>;
  /** A scheduled job's saved state (map-sync's run cursor); null when none is saved. */
  getState(key: string): Promise<string | null>;
  putState(key: string, value: string, at: string): Promise<void>;
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS job_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS hook_tokens (token TEXT PRIMARY KEY, received_at TEXT NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS events (event_id TEXT PRIMARY KEY, type TEXT NOT NULL, entity_id TEXT NOT NULL, entity_type TEXT NOT NULL, ts TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS events_ts ON events (ts)",
];

/** The window's WHERE clause and its bindings. */
function where(q: Omit<EntityQuery, "limit">): [string, unknown[]] {
  const parts = ["ts >= ?"];
  const args: unknown[] = [q.since];
  if (q.until) {
    parts.push("ts < ?");
    args.push(q.until);
  }
  if (q.types?.length) {
    parts.push(`type IN (${q.types.map(() => "?").join(", ")})`);
    args.push(...q.types);
  }
  return [parts.join(" AND "), args];
}

/** How long a confirmed token is reused from memory before D1 is read again. */
const TOKEN_CACHE_MS = 60_000;
/** One store per D1 binding per isolate, so the schema statements run once, not on every request. */
const stores = new WeakMap<D1Database, ChangeStore>();

export function d1Store(db: D1Database): ChangeStore {
  const existing = stores.get(db);
  if (existing) return existing;
  let ready: Promise<unknown> | undefined;
  const init = () => (ready ??= db.batch(SCHEMA.map((s) => db.prepare(s))).catch((e) => ((ready = undefined), Promise.reject(e))));
  let cached: { at: number; tokens: { token: string; confirmed: boolean }[] } | undefined;
  const store: ChangeStore = {
    async tokens() {
      if (cached && Date.now() - cached.at < TOKEN_CACHE_MS) return cached.tokens;
      await init();
      const { results } = await db.prepare("SELECT token, confirmed FROM hook_tokens ORDER BY confirmed DESC, received_at").all<{ token: string; confirmed: number }>();
      const tokens = results.map((r) => ({ token: r.token, confirmed: r.confirmed === 1 }));
      // Only a confirmed token is cached: until then every setup call must see the current rows.
      cached = tokens.some((t) => t.confirmed) ? { at: Date.now(), tokens } : undefined;
      return tokens;
    },
    async addCandidate(token, at, max) {
      await init();
      await db
        .prepare("INSERT OR IGNORE INTO hook_tokens (token, received_at) SELECT ?, ? WHERE (SELECT COUNT(*) FROM hook_tokens) < ?")
        .bind(token, at, max)
        .run();
      const row = await db.prepare("SELECT 1 AS ok FROM hook_tokens WHERE token = ?").bind(token).first<{ ok: number }>();
      return row !== null;
    },
    async confirm(token) {
      await init();
      cached = undefined;
      await db.batch([
        db.prepare("DELETE FROM hook_tokens WHERE token <> ?").bind(token),
        db.prepare("UPDATE hook_tokens SET confirmed = 1 WHERE token = ?").bind(token),
      ]);
    },
    async insertEvent(e) {
      await init();
      const r = await db
        .prepare("INSERT OR IGNORE INTO events (event_id, type, entity_id, entity_type, ts) VALUES (?, ?, ?, ?, ?)")
        .bind(e.event_id, e.type, e.entity_id, e.entity_type, e.ts)
        .run();
      return (r.meta?.changes ?? 0) > 0;
    },
    async purge(before) {
      await init();
      const r = await db.prepare("DELETE FROM events WHERE ts < ?").bind(before).run();
      return r.meta?.changes ?? 0;
    },
    async entities(q) {
      await init();
      const [w, args] = where(q);
      const { results } = await db
        .prepare(
          `SELECT entity_id, MIN(entity_type) AS entity_type, GROUP_CONCAT(DISTINCT type) AS types, MAX(ts) AS last, COUNT(*) AS events
           FROM events WHERE ${w} GROUP BY entity_id ORDER BY last DESC, entity_id LIMIT ?`,
        )
        .bind(...args, q.limit)
        .all<{ entity_id: string; entity_type: string; types: string; last: string; events: number }>();
      return results.map((r) => ({ ...r, types: r.types.split(",").sort() }));
    },
    async counts(q) {
      await init();
      const [w, args] = where(q);
      const { results } = await db.prepare(`SELECT type, COUNT(*) AS n FROM events WHERE ${w} GROUP BY type`).bind(...args).all<{ type: string; n: number }>();
      return Object.fromEntries(results.map((r) => [r.type, r.n]));
    },
    async getState(key) {
      await init();
      const row = await db.prepare("SELECT value FROM job_state WHERE key = ?").bind(key).first<{ value: string }>();
      return row?.value ?? null;
    },
    async putState(key, value, at) {
      await init();
      await db
        .prepare("INSERT INTO job_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .bind(key, value, at)
        .run();
    },
  };
  stores.set(db, store);
  return store;
}
