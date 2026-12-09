-- Same display-order issue as 00221 (Harsh Sharma) and 00223 (correction
-- batches): every wallet screen sorts by created_at to determine true
-- chronological order, but this row's created_at (2026-11-23 05:27:54 UTC)
-- is when an admin-issued "Pending Issue" credit (reference_type is null --
-- WalletManager.jsx's own term for this: an admin-issued credit sitting
-- pending until the recipient confirms it, distinct from a wallet_transfers-
-- linked transfer) was first created, not when it actually settled.
-- confirm_wallet_receive only sets balance_after_paise/received_at at
-- confirm time, leaving created_at untouched -- so this row's
-- balance_after_paise (66205200, the real wallet state as of 2026-12-07)
-- sorted in among transactions from two weeks earlier, next to balances
-- that don't relate to it at all. Reported directly: "his balance on the
-- 10,000 entry is 662052 while the previous entry 119303."
--
-- The underlying display bug (every screen using bare created_at instead of
-- received_at for rows that settle later than they're created) is fixed in
-- WalletManager.jsx itself; this is the one-time data correction for the
-- row that already exists with the wrong created_at, same as 00221/00223.
-- No amount or balance_after_paise is touched -- only the timestamp that
-- controls display order, re-stamped to the exact moment the balance
-- actually moved (its own received_at).
UPDATE public.wallet_transactions
SET created_at = received_at
WHERE id = 'cf58d919-33cf-4749-bad3-7df4f04f6e1b'
  AND created_at = '2026-11-23 05:27:54.027659+00'
  AND received_at = '2026-12-07 13:26:30.35902+00';
