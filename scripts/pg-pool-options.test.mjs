import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dbPoolMax, migratorPoolOptions, runtimePoolOptions } from "./pg-pool-options.mjs";
import { projectRoot } from "./with-app-env.mjs";

test("DB_POOL_MAX defaults to 2 and can only lower it to 1", () => {
  assert.equal(dbPoolMax({}), 2);
  assert.equal(dbPoolMax({ DB_POOL_MAX: "" }), 2);
  assert.equal(dbPoolMax({ DB_POOL_MAX: "1" }), 1);
  assert.equal(dbPoolMax({ DB_POOL_MAX: "2" }), 2);
  // A bigger value must never bring back EMAXCONNSESSION.
  assert.equal(dbPoolMax({ DB_POOL_MAX: "10" }), 2);
  assert.equal(dbPoolMax({ DB_POOL_MAX: "abc" }), 2);
  assert.equal(dbPoolMax({ DB_POOL_MAX: "0" }), 2);
  assert.equal(dbPoolMax({ DB_POOL_MAX: "-3" }), 2);
  assert.equal(dbPoolMax({ DB_POOL_MAX: "1.5" }), 2);
});

test("runtime pool options are small, release idle clients and fail fast", () => {
  const o = runtimePoolOptions("postgres://example", {});
  assert.equal(o.max, 2);
  assert.ok(o.idleTimeoutMillis <= 10_000 && o.idleTimeoutMillis > 0);
  assert.ok(o.connectionTimeoutMillis > 0);
  assert.equal(o.allowExitOnIdle, true);
  assert.equal(migratorPoolOptions("postgres://example").max, 1);
});

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\./.test(name)) out.push(p);
  }
  return out;
}

const root = projectRoot();
const sources = ["src", "server", "scripts"]
  .map((d) => join(root, d))
  .filter((d) => {
    try {
      return statSync(d).isDirectory();
    } catch {
      return false;
    }
  })
  .flatMap((d) => walk(d));

test("only the shared pool module creates a runtime pg Pool", () => {
  const creators = sources
    .filter((f) => /new\s+(pg\.)?Pool\s*\(/.test(readFileSync(f, "utf8")))
    .map((f) => f.slice(root.length + 1))
    .sort();
  assert.deepEqual(creators, ["scripts/migrate.mjs", "src/lib/pg-pool.ts"]);
});

test("transaction-pooler safe: no named prepared statements or session-level features", () => {
  const offenders = [];
  for (const f of sources) {
    const text = readFileSync(f, "utf8");
    // node-postgres / Kysely: a query config object with a name is a named prepared statement.
    if (/\.query\(\s*\{[^}]*\bname\s*:/s.test(text)) offenders.push(f + ": named query");
    if (/\bpg_advisory_lock\s*\(|(?<!xact_)\bpg_advisory_lock_shared\s*\(/.test(text))
      offenders.push(f + ": session advisory lock");
    if (/["'`]\s*listen\s+/i.test(text)) offenders.push(f + ": LISTEN");
    if (/create\s+(temp|temporary)\s+table/i.test(text)) offenders.push(f + ": temp table");
    if (
      /\bset\s+(session\s+)?(role|search_path|statement_timeout|lock_timeout|timezone)\b/i.test(
        text,
      )
    )
      offenders.push(f + ": session SET");
  }
  assert.deepEqual(offenders, []);
});
