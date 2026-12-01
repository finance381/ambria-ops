-- fn_wallet_collect_other_income (00220) posts a cost_transfers row with
-- to_party_type='external' for a Department + Expense Type tagged Other
-- Income collection (money arriving from OUTSIDE the system, the one case
-- cost_transfers' existing party types -- expense/event/vendor/employee --
-- never had to model before). 00220's own comment assumed from_party_type/
-- to_party_type had no CHECK constraint, so 'external' would "just work" --
-- confirmed live that's wrong, same gap as receipt_counters (00235): a
-- cost_transfers_to_party_type_check constraint predates this repo's
-- migration history and only ever allowed ('expense','event','vendor',
-- 'employee'), so every Department-tagged Other Income collection fails on
-- its first insert with "violates check constraint
-- cost_transfers_to_party_type_check".
ALTER TABLE public.cost_transfers DROP CONSTRAINT cost_transfers_to_party_type_check;
ALTER TABLE public.cost_transfers
  ADD CONSTRAINT cost_transfers_to_party_type_check
  CHECK (to_party_type = ANY (ARRAY['expense'::text, 'event'::text, 'vendor'::text, 'employee'::text, 'external'::text]));
