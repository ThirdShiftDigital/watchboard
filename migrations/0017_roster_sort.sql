-- Shift roster sort: the shift's commander picks how the roster is ordered.
--   null / 'seniority' = Seniority: earliest hire date first; no hire date last; ties by unit
--   'unit'             = Unit number: lowest unit number first
-- Idempotent: safe to re-run by hand in the Supabase SQL editor. The app also
-- adds the column at startup (src/lib/schema-ensure.ts).

alter table shifts add column if not exists roster_sort text;

alter table shifts drop constraint if exists shifts_roster_sort_check;
alter table shifts add constraint shifts_roster_sort_check
  check (roster_sort is null or roster_sort in ('seniority', 'unit'));
