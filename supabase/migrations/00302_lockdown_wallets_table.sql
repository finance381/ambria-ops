-- QA MEDIUM #7: public.wallets has no lockdown migration at all -- every
-- other money table in this pass (wallet_transactions 00257, cost_transfers/
-- expense_allocations 00258, wallet_transfers 00261, purchase_order_items
-- 00280) got one, but wallets itself was missed. Confirmed via grep across
-- src/: every client-side use of this table, with no exception, is a plain
-- .select('balance_paise'/'id, balance_paise, user_id'/...) -- nothing
-- anywhere ever inserts, updates, or deletes a wallets row directly. Every
-- real write (balance_paise itself, above all) goes through a SECURITY
-- DEFINER RPC (issue_money, deduct_money, confirm_wallet_receive, the
-- transfer/collection/salary/PO functions, ...), which bypasses table grants
-- entirely as the function owner -- so revoking direct client writes here
-- closes the gap with zero effect on any real workflow, same as every
-- sibling lockdown migration already did for its own table.
--
-- The doc's specific complaint about wallet_transactions itself ("INSERT and
-- DELETE... are still allowed") also still holds: 00257 only narrowed
-- UPDATE (to issued_image_path), leaving INSERT/DELETE untouched. Confirmed
-- via the same grep: no client code anywhere inserts or deletes a
-- wallet_transactions row directly either (every real insert goes through
-- the same RPCs above; wallet_collect_cancel/reverse_ledger_entry etc. all
-- insert the reversal row themselves as SECURITY DEFINER).
REVOKE INSERT, UPDATE, DELETE ON public.wallets FROM authenticated, anon;
REVOKE INSERT, DELETE ON public.wallet_transactions FROM authenticated, anon;

NOTIFY pgrst, 'reload schema';
