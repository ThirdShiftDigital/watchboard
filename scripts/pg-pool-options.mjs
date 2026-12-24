/**
 * Shared node-postgres pool settings for every WatchBoard process that talks to
 * Postgres: the app DB layer (src/lib/db.ts), Better Auth (src/lib/auth/server.ts)
 * and the deploy-time migrator (scripts/migrate.mjs).
 *
 * Supabase's session-mode pooler caps clients (pool_size, raised to 30 on
 * Dec 23 2026). Netlify runs many function instances at once, so each instance
 * must hold very few connections.
 *
 * Transaction-pooler (port 6543) notes: node-postgres only uses *named*
 * prepared statements when a query is given a name; every query in this app
 * passes plain text + params, so statements stay unnamed and are safe in
 * transaction mode. Nothing here issues session-level SET / LISTEN.
 */

export const DEFAULT_DB_POOL_MAX = 2;
export const HARD_DB_POOL_MAX = 2;

/**
 * Connections per server instance. DB_POOL_MAX may lower it to 1; values
 * above 2 are clamped to 2 so a misconfigured env var can't bring back
 * EMAXCONNSESSION. Invalid / empty values fall back to the default.
 */
/** @param {Record<string, string | undefined>} [env] */
export function dbPoolMax(env = process.env) {
  const raw = typeof env.DB_POOL_MAX === "string" ? env.DB_POOL_MAX.trim() : "";
  if (!raw) return DEFAULT_DB_POOL_MAX;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_DB_POOL_MAX;
  return Math.min(n, HARD_DB_POOL_MAX);
}

/** Runtime pool config (app + Better Auth share one pool with these options). */
/**
 * @param {string} connectionString
 * @param {Record<string, string | undefined>} [env]
 */
export function runtimePoolOptions(connectionString, env = process.env) {
  return {
    connectionString,
    max: dbPoolMax(env),
    // Give idle connections back to the pooler quickly.
    idleTimeoutMillis: 10_000,
    // Fail fast (and retryably) instead of hanging a request when the pooler is full.
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
    application_name: "watchboard",
  };
}

/** Deploy-time migrator: one connection, short-lived process. */
/** @param {string} connectionString */
export function migratorPoolOptions(connectionString) {
  return {
    connectionString,
    max: 1,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 15_000,
    application_name: "watchboard-migrate",
  };
}
