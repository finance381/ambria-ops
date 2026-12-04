-- Same gap as 00237, one constraint over: cancelling a Restro Collection
-- (or Department-tagged Other Income) entry's cost_transfer reverses it by
-- swapping the two legs, putting 'external' into from_party_type with every
-- from_*_id left NULL (00249 already cleared cost_transfers_from_party_type_
-- check for this). cost_transfers_from_ref_matches only ever covered the
-- four original party types (expense/event/vendor/employee), each requiring
-- its own matching ref id NOT NULL, with no branch for 'external' at all --
-- so the reversal insert still fails, one constraint later. Mirrors 00237's
-- exact fix for cost_transfers_to_ref_matches.
ALTER TABLE public.cost_transfers DROP CONSTRAINT cost_transfers_from_ref_matches;
ALTER TABLE public.cost_transfers
  ADD CONSTRAINT cost_transfers_from_ref_matches
  CHECK (
    ((from_party_type = 'expense'::text) AND (from_expense_type_id IS NOT NULL))
    OR ((from_party_type = 'event'::text) AND (from_event_id IS NOT NULL))
    OR ((from_party_type = 'vendor'::text) AND (from_vendor_id IS NOT NULL))
    OR ((from_party_type = 'employee'::text) AND (from_employee_id IS NOT NULL))
    OR ((from_party_type = 'external'::text)
        AND from_expense_type_id IS NULL AND from_event_id IS NULL
        AND from_vendor_id IS NULL AND from_employee_id IS NULL)
  );
