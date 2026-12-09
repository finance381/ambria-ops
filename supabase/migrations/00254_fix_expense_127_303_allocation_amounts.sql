-- Two allocation rows whose amount doesn't match their own expense's
-- amount_paise (found via a reconciliation audit: expense_allocations should
-- always sum to the parent expense's amount_paise, since that's the only
-- invariant that makes a "split" meaningful -- both are isolated one-row
-- entry errors, not legitimate multi-way splits, confirmed by only one
-- allocation row existing for each expense).
--
-- #127 (Virendra, "Total bill is 14643, 10K Advance Already Paid"): the
-- expense correctly recorded the 4,643 remainder after the advance
-- (amount_paise 464300), but allocation #197 was entered for the full gross
-- bill (1,464,300) instead -- double-counting the 10,000 advance into
-- Decor's cost.
--
-- #303 ("kapde wale section Mein Jali Lagaye"): allocation #437 is exactly
-- 10x the expense's own amount_paise (600000 vs 60000) -- a unit-entry
-- slip, not a real split.
update expense_allocations set amount_paise = 464300 where id = 197 and expense_id = 127 and amount_paise = 1464300;
update expense_allocations set amount_paise = 60000  where id = 437 and expense_id = 303 and amount_paise = 600000;
