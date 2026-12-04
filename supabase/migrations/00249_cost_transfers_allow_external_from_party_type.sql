-- Bug: cancelling a Restro Collection entry that had a non-cash leg fails
-- with "new row for relation cost_transfers violates check constraint
-- cost_transfers_from_party_type_check".
--
-- fn_wallet_collect_restro (00246) posts its income cost_transfers row as
-- from_party_type='expense', to_party_type='external' (same shape Other
-- Income already uses, see 00220). Its cancel function
-- (fn_wallet_collect_restro_cancel) reverses that row by swapping the two
-- legs -- the reversal's from_party_type becomes the original's
-- to_party_type, i.e. 'external'. fn_wallet_collect_other_income_cancel
-- (00238) does the exact same swap for the exact same reason, so any
-- Department-tagged Other Income entry with a cost_transfer would hit this
-- identical failure on cancel too -- this was never exercised live before
-- today.
--
-- 00236 already widened cost_transfers_to_party_type_check to allow
-- 'external' for exactly this reason (the forward insert's to_party_type).
-- Its sibling, cost_transfers_from_party_type_check, predates this repo's
-- migration history and never got the same widening -- it still only
-- allows ('expense','event','vendor','employee'), which the reversal
-- insert's swapped from_party_type now needs 'external' added to as well.
ALTER TABLE public.cost_transfers DROP CONSTRAINT cost_transfers_from_party_type_check;
ALTER TABLE public.cost_transfers
  ADD CONSTRAINT cost_transfers_from_party_type_check
  CHECK (from_party_type = ANY (ARRAY['expense'::text, 'event'::text, 'vendor'::text, 'employee'::text, 'external'::text]));
