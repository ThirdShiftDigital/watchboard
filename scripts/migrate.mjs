#!/usr/bin/env node
/**
 * Deploy-time database migrator (node-postgres, `pg`).
 *
 * Runs during `npm run build` — on every Vercel deploy — applying pending files
 * in ../migrations to DATABASE_URL. Each file is applied in one transaction and
 * recorded in a `_migrations` table, so it runs once and is safe to re-run.
 *
 * The read is non-recursive, so the opt-in auth schema under migrations/auth/
 * is not applied to an app that never asked for sign-in.
 *
 * No DATABASE_URL (local / preview builds) -> skip; the PGLite fallback applies
 * the same files at startup instead (see src/lib/db.ts).
 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg from "pg";
import { pendingMigrations } from "./migration-plan.mjs";
import { migratorPoolOptions } from "./pg-pool-options.mjs";

// Netlify sets CONTEXT on every build (production, deploy-preview, branch-deploy, dev).
// Deploy previews and branch deploys share the production DATABASE_URL, so only the
// production build may change the schema. Unreviewed PRs must never migrate prod.
const buildContext = process.env.CONTEXT;
if (buildContext && buildContext !== "production") {
  console.log(
    `[migrate] Netlify context "${buildContext}" is not production — skipping migrations.`,
  );
  process.exit(0);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.log(
    "[migrate] DATABASE_URL not set — skipping (the PGLite fallback migrates itself).",
  );
  process.exit(0);
}

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPoolExhausted(err) {
  const code = err?.code;
  const message = String(err?.message || err || "");
  return (
    /EMAXCONNSESSION|max clients reached|remaining connection slots|timeout exceeded when trying to connect/i.test(
      message,
    ) ||
    code === "53300" || // too_many_connections
    code === "57P03" // cannot_connect_now
  );
}

/** Connect, retrying a few times when the pooler is temporarily full. */
async function connectWithRetry(pool, attempts = 4) {
  for (let i = 1; ; i += 1) {
    try {
      return await pool.connect();
    } catch (err) {
      if (i >= attempts || !isPoolExhausted(err)) throw err;
      const wait = 2000 * i;
      console.warn(
        `[migrate] database pool busy (attempt ${i}/${attempts}): ${err?.message || err} — retrying in ${wait / 1000}s`,
      );
      await sleep(wait);
    }
  }
}

function loudSkipBanner(reason) {
  const line = "!".repeat(78);
  console.error(
    [
      "",
      line,
      "!! [migrate] MIGRATIONS WERE NOT APPLIED — " + reason,
      "!! The deploy continues, so the new app code may run against an OLD schema.",
      "!! Check: select name, applied_at from _migrations order by name;",
      "!! Then apply any missing files from migrations/ in the Supabase SQL editor.",
      line,
      "",
    ].join("\n"),
  );
}

async function main() {
  let entries;
  try {
    entries = await readdir(migrationsDir);
  } catch {
    console.log("[migrate] no migrations/ directory — nothing to do.");
    return;
  }
  // An app with no schema of its own must not pay for a database connection.
  if (pendingMigrations(entries, []).length === 0) {
    console.log("[migrate] no migrations — nothing to do.");
    return;
  }

  const pool = new pg.Pool(migratorPoolOptions(databaseUrl));
  pool.on("error", (err) => {
    console.error("[migrate] idle client error:", err?.message || err);
  });
  let client;
  try {
    client = await connectWithRetry(pool);
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
  try {
    await client.query(
      "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    const applied = (await client.query("SELECT name FROM _migrations")).rows.map(
      (r) => r.name,
    );

    let count = 0;
    for (const { name } of pendingMigrations(entries, applied)) {
      const text = await readFile(join(migrationsDir, name), "utf8");
      try {
        await client.query("BEGIN");
        // pg's simple-query protocol runs a whole multi-statement file at once.
        await client.query(text);
        await client.query("INSERT INTO _migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (err) {
        console.error(`[migrate] error applying ${name}`);
        try {
          await client.query("ROLLBACK");
        } catch {
          // ROLLBACK fails when the connection died — keep the original error.
        }
        throw err;
      }
      console.log(`[migrate] applied ${name}`);
      count += 1;
    }
    console.log(count ? `[migrate] done — ${count} migration(s) applied.` : "[migrate] up to date.");
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[migrate] failed:", err?.message || err);
  // pg errors carry the context needed to debug a bad SQL file.
  for (const key of ["code", "detail", "hint", "position", "where"]) {
    if (err?.[key] != null) console.error(`[migrate]   ${key}: ${err[key]}`);
  }
  // Netlify build machines often cannot reach Supabase direct (IPv6) hosts.
  // Don't fail the whole deploy — apply SQL via Supabase SQL editor / pooler URL.
  const code = err?.code;
  const message = String(err?.message || err || "");
  const poolExhausted =
    /EMAXCONNSESSION|max clients reached|remaining connection slots/i.test(message) ||
    code === "53300" || // too_many_connections
    code === "57P03"; // cannot_connect_now
  if (
    code === "ENETUNREACH" ||
    code === "EHOSTUNREACH" ||
    code === "ENOTFOUND" ||
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    poolExhausted
  ) {
    loudSkipBanner(
      poolExhausted
        ? "database pool exhausted (session mode)"
        : "network error talking to DATABASE_URL",
    );
    process.exit(0);
  }
  process.exit(1);
});
