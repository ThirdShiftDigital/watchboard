/**
 * Startup roster seeds: insert-only, once per shift.
 *
 * The September RDO sheets used to be re-applied on every server cold start:
 * existing officers were overwritten (name, unit, role, hire date, rdo_days),
 * officers added later were deleted with their zones and requests, and shift
 * settings were reset. Now a seed only fills a shift that has no officers yet
 * (fresh DB), never updates or deletes anything, and records a one-time marker
 * in schedule_meta so it never runs again for that shift.
 */

type Sql = {
  <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>;
  query: (text: string, params?: unknown[]) => Promise<unknown[]>;
};

export function rosterSeedMarker(shiftKey: string): string {
  return `roster_seed_done:${shiftKey}`;
}

async function ensureMeta(sql: Sql) {
  await sql.query(
    `create table if not exists schedule_meta (key text primary key, value text not null)`,
  );
}

export async function rosterSeedDone(sql: Sql, shiftKey: string): Promise<boolean> {
  await ensureMeta(sql);
  const rows = await sql<{ value: string }>`
    select value from schedule_meta where key = ${rosterSeedMarker(shiftKey)}
  `;
  return rows.length > 0;
}

export async function markRosterSeedDone(sql: Sql, shiftKey: string): Promise<void> {
  await ensureMeta(sql);
  await sql`
    insert into schedule_meta (key, value) values (${rosterSeedMarker(shiftKey)}, ${"1"})
    on conflict (key) do nothing
  `;
}

/**
 * True when this seed may insert its sheet officers: it has never run, and the
 * shift is empty. A shift that already has officers is an existing roster
 * (possibly edited), so it is only marked done and left alone.
 */
export async function shouldSeedRoster(
  sql: Sql,
  shiftKey: string,
  shiftId: string,
): Promise<boolean> {
  if (await rosterSeedDone(sql, shiftKey)) return false;
  const n = await sql<{ n: number }>`
    select count(*)::int as n from officers where shift_id = ${shiftId}
  `;
  if ((n[0]?.n ?? 0) > 0) {
    await markRosterSeedDone(sql, shiftKey);
    return false;
  }
  return true;
}
