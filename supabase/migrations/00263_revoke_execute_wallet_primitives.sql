-- Item 1b of the wallet audit remediation (Finding B): wallet_admin_credit,
-- wallet_admin_debit, wallet_self_credit, and wallet_self_debit are
-- SECURITY DEFINER functions with zero internal permission check -- unlike
-- issue_money/deduct_money (00253), they can't just add one, because
-- auth.uid() inside a SECURITY DEFINER function still reflects the ORIGINAL
-- caller, not the function owner, so an internal check would also need
-- every legitimate internal caller (reverse_ledger_entry, pay_vendor,
-- fn_record_salary_payout, fn_submit_expense, fn_edit_expense,
-- record_po_return, etc. -- confirmed via the live SECURITY DEFINER caller
-- list) to themselves hold whatever permission got added, breaking all of
-- them for no reason: those callers are already individually permission-
-- checked at their own entry point (the "self" pair takes no p_user_id and
-- keys off auth.uid() internally, but every caller confirmed in src now
-- goes through a wrapping RPC like fn_submit_expense/pay_vendor, never a
-- direct client rpc() call to wallet_self_credit/debit itself).
--
-- Until now these were directly callable via `supabase.rpc(...)` from any
-- authenticated client with no gate at all -- confirmed exploitable at
-- Purchase.jsx:529 (wallet_admin_credit), which is why 00262
-- (record_po_return) had to ship first and replace that call before this
-- revoke could go in safely. With that done, and confirmed zero other
-- direct client call sites anywhere in src for any of the four, the correct
-- fix is to cut off direct client access entirely: REVOKE EXECUTE blocks
-- `supabase.rpc()` calls outright while leaving every internal
-- PERFORM/SELECT call from other SECURITY DEFINER functions fully intact,
-- since those execute as the function owner and EXECUTE privilege checks
-- happen against the CALLING role, not auth.uid().
REVOKE EXECUTE ON FUNCTION public.wallet_admin_credit(uuid, bigint, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.wallet_admin_debit(uuid, integer, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.wallet_self_credit(bigint, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.wallet_self_debit(bigint, text, text, text) FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
