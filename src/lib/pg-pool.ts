import { Pool } from "pg";
import { runtimePoolOptions } from "../../scripts/pg-pool-options.mjs";

/**
 * ONE Postgres pool per server instance, shared by the app DB layer and Better
 * Auth. Before this, each opened its own pool (app max 3 + Better Auth default
 * max 10), so a single Netlify instance could hold up to 13 session-pooler
 * clients.
 *
 * Stored on globalThis so warm invocations, dev HMR and separately bundled
 * copies of this module all reuse the same pool.
 */
const globalRef = globalThis as typeof globalThis & {
  __watchboardPgPool__?: Pool;
};

export function getSharedPgPool(connectionString: string): Pool {
  if (!globalRef.__watchboardPgPool__) {
    const pool = new Pool(runtimePoolOptions(connectionString));
    // Idle clients dropped by the pooler emit 'error'; without a listener Node
    // would crash the instance. The pool removes the broken client itself.
    pool.on("error", (err) => {
      console.error("[db] idle Postgres client error:", err?.message ?? err);
    });
    globalRef.__watchboardPgPool__ = pool;
  }
  return globalRef.__watchboardPgPool__;
}
