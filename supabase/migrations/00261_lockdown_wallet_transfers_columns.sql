-- Same systemic gap as 00257/00258/00259/00260: blanket column-level write
-- grants to `authenticated`/`anon` on every column of wallet_transfers,
-- including amount_paise/from_user_id/to_user_id/status.
--
-- Confirmed zero legitimate client INSERT/UPDATE/DELETE anywhere in src
-- (Shell.jsx, WalletManager.jsx -- every reference is a .select, including
-- of sender_image_path/receiver_image_path, which are set server-side at
-- creation and never patched by the client, unlike
-- wallet_transactions.issued_image_path, which is the one legitimate
-- client-side write found in that sibling table). Every real write
-- (initiate, confirm/cancel a peer-to-peer transfer) already goes through
-- its SECURITY DEFINER RPCs, which bypass grants entirely since they run as
-- the function owner. Without this, the receiving party could directly
-- inflate a pending transfer's amount_paise before confirming it, crediting
-- their own wallet for more than the sender actually sent, or rewrite
-- from_user_id/to_user_id/status outright. Revoking all direct write access.
REVOKE INSERT, UPDATE, DELETE ON public.wallet_transfers FROM authenticated, anon;

NOTIFY pgrst, 'reload schema';
