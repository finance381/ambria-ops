-- CRITICAL: wallet_transactions had blanket column-level UPDATE grants to
-- `authenticated` on every column, including amount_paise and
-- balance_after_paise. The RLS policy "Users can confirm receipt on own
-- wallet txns" only checks wallet ownership, not which columns or values
-- change -- so any user could directly PATCH their own wallet's PENDING
-- credit row (e.g. an admin-issued "Pending Issue" awaiting their
-- confirmation -- an entirely routine, legitimate state, no special
-- permission needed to have one) to inflate amount_paise, then call
-- confirm_wallet_receive, which trusts the stored amount_paise and credits
-- it for real. Confirmed live: the only legitimate client-side write to
-- this table anywhere in the app is WalletManager.jsx:1196 setting
-- issued_image_path (every other mutation already goes through a
-- SECURITY DEFINER RPC, which bypasses column grants entirely since it
-- runs as the function owner, not the client's own role).
REVOKE UPDATE ON public.wallet_transactions FROM authenticated, anon;
GRANT UPDATE (issued_image_path) ON public.wallet_transactions TO authenticated;

NOTIFY pgrst, 'reload schema';
