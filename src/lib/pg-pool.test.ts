import assert from "node:assert/strict";
import { test } from "node:test";

// The shared pool must be one instance per server process, reused by the app
// DB layer and Better Auth and across warm invocations / HMR reloads.
test("getSharedPgPool returns one capped pool per process", async () => {
  const g = globalThis as typeof globalThis & { __watchboardPgPool__?: unknown };
  delete g.__watchboardPgPool__;
  const { getSharedPgPool } = await import("./pg-pool.ts");
  const a = getSharedPgPool("postgres://user:pass@127.0.0.1:1/none");
  const b = getSharedPgPool("postgres://user:pass@127.0.0.1:1/none");
  assert.equal(a, b);
  assert.equal(g.__watchboardPgPool__, a);
  assert.ok(a.options.max! <= 2, "pool max must be <= 2");
  assert.equal(a.listenerCount("error") > 0, true, "idle client errors must be handled");
  // A fresh module instance (as dev HMR creates) still reuses the global pool.
  const again = await import("./pg-pool.ts?reload=" + Date.now());
  assert.equal(again.getSharedPgPool("postgres://user:pass@127.0.0.1:1/none"), a);
  await a.end();
  delete g.__watchboardPgPool__;
});
