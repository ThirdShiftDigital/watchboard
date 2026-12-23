-- Shift roster sort: the shift's commander picks how the roster is ordered.
--   null / 'unit'      = Unit number (default): lowest unit number first
--   'seniority'        = Seniority: supervisors first by rank (LT, SGT, CPL), same rank by
--                        hire date; then FTOs / deputies by hire date; no hire date last
--                        within its group; ties by unit, then name
-- Idempotent: safe to re-run by hand in the Supabase SQL editor. The app also
-- adds the column at startup (src/lib/schema-ensure.ts).

alter table shifts add column if not exists roster_sort text;

alter table shifts drop constraint if exists shifts_roster_sort_check;
alter table shifts add constraint shifts_roster_sort_check
  check (roster_sort is null or roster_sort in ('seniority', 'unit'));
