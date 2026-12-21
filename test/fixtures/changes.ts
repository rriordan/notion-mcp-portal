// In-memory ChangeStore for unit tests (the real one is D1; the mock e2e exercises its SQL).
import type { ChangeEvent, ChangeStore, EntityQuery } from "../../src/changes-store.ts";

export function memoryStore(): ChangeStore & { events: ChangeEvent[]; tokenRows: { token: string; confirmed: boolean; at: string }[] } {
  const events: ChangeEvent[] = [];
  const tokenRows: { token: string; confirmed: boolean; at: string }[] = [];
  const state = new Map<string, string>();
  const inWindow = (e: ChangeEvent, q: EntityQuery) =>
    e.ts >= q.since && (!q.until || e.ts < q.until) && (!q.types?.length || q.types.includes(e.type));
  return {
    events,
    tokenRows,
    async tokens() {
      return tokenRows.map(({ token, confirmed }) => ({ token, confirmed }));
    },
    async addCandidate(token, at, max) {
      if (tokenRows.some((t) => t.token === token)) return true;
      if (tokenRows.length >= max) return false;
      tokenRows.push({ token, confirmed: false, at });
      return true;
    },
    async confirm(token) {
      for (let i = tokenRows.length - 1; i >= 0; i--) if (tokenRows[i].token !== token) tokenRows.splice(i, 1);
      if (tokenRows[0]) tokenRows[0].confirmed = true;
    },
    async insertEvent(e) {
      if (events.some((x) => x.event_id === e.event_id)) return false;
      events.push(e);
      return true;
    },
    async purge(before) {
      const n = events.length;
      for (let i = events.length - 1; i >= 0; i--) if (events[i].ts < before) events.splice(i, 1);
      return n - events.length;
    },
    async entities(q) {
      const by = new Map<string, { entity_id: string; entity_type: string; types: Set<string>; last: string; events: number }>();
      for (const e of events.filter((x) => inWindow(x, q))) {
        const g = by.get(e.entity_id) ?? { entity_id: e.entity_id, entity_type: e.entity_type, types: new Set(), last: "", events: 0 };
        g.types.add(e.type);
        if (e.ts > g.last) g.last = e.ts;
        g.events++;
        by.set(e.entity_id, g);
      }
      return [...by.values()]
        .sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : a.entity_id < b.entity_id ? -1 : 1))
        .slice(0, q.limit)
        .map((g) => ({ ...g, types: [...g.types].sort() }));
    },
    async counts(q) {
      const out: Record<string, number> = {};
      for (const e of events.filter((x) => inWindow(x, q))) out[e.type] = (out[e.type] ?? 0) + 1;
      return out;
    },
    async getState(key) {
      return state.get(key) ?? null;
    },
    async putState(key, value) {
      state.set(key, value);
    },
  };
}

/** Sign a body the way Notion does: sha256=<hex HMAC-SHA256 of the raw body, keyed with the verification token>. */
export async function sign(body: string, token: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return "sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const event = (id: string, type: string, entityId: string, entityType: string, ts: string) => ({
  id,
  timestamp: ts,
  workspace_id: "w",
  subscription_id: "s",
  integration_id: "i",
  type,
  authors: [{ id: "u", type: "person" }],
  entity: { id: entityId, type: entityType },
  data: {},
});
