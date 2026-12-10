// LOCAL TESTING ONLY - skips the Access check and replaces api.notion.com with test/mock-notion.ts.
import { handleMcp, type Env } from "../src/server";
import { mockFetch } from "./mock-notion";
import { d1Store } from "../src/changes-store";
import { handleHook } from "../src/hooks";
globalThis.fetch = mockFetch as typeof fetch;
export default {
  // /notion goes to the webhook receiver (its own Worker in production), sharing the mock D1.
  // /__confirm stands in for Robert's one SQL line that confirms the pasted token.
  fetch: async (req: Request, env: Env, ctx: ExecutionContext) => {
    const path = new URL(req.url).pathname;
    if (path.startsWith("/notion")) return handleHook({ HOOK_PATH_SECRET: "mock-path-secret" }, req, d1Store(env.CHANGES!));
    if (path === "/__confirm") {
      await d1Store(env.CHANGES!).confirm(await req.text());
      return new Response("ok");
    }
    return handleMcp(req, env, ctx);
  },
};
