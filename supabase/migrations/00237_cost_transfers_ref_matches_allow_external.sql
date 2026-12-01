-- Same feature, same gap as 00236: fn_wallet_collect_other_income (00220)
-- posts to_party_type='external' with every to_*_id left NULL (external has
-- no ref id of its own -- see 00236's comment). cost_transfers_to_ref_matches
-- only ever covered the four original party types (expense/event/vendor/
-- employee), each requiring its own matching ref id NOT NULL, with no branch
-- for 'external' at all -- so every Department-tagged Other Income collection
-- fails here too, right after 00236 cleared the first constraint.
ALTER TABLE public.cost_transfers DROP CONSTRAINT cost_transfers_to_ref_matches;
ALTER TABLE public.cost_transfers
  ADD CONSTRAINT cost_transfers_to_ref_matches
  CHECK (
    ((to_party_type = 'expense'::text) AND (to_expense_type_id IS NOT NULL))
    OR ((to_party_type = 'event'::text) AND (to_event_id IS NOT NULL))
    OR ((to_party_type = 'vendor'::text) AND (to_vendor_id IS NOT NULL))
    OR ((to_party_type = 'employee'::text) AND (to_employee_id IS NOT NULL))
    OR ((to_party_type = 'external'::text)
        AND to_expense_type_id IS NULL AND to_event_id IS NULL
        AND to_vendor_id IS NULL AND to_employee_id IS NULL)
  );
