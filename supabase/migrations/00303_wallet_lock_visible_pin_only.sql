-- 00301 still let whoever SET a wallet's lock (wallet_locks.set_by) see it
-- with no PIN at all -- meant to preserve the locker's own ability to manage
-- it. Now explicitly not wanted: nobody, locker included, should be able to
-- see a locked wallet's real balance/transactions without an actual PIN
-- entry (a live wallet_unlock_sessions row). Dropping that bypass clause
-- entirely -- fn_wallet_lock_visible is now just "not locked" OR "this
-- viewer currently holds an unexpired unlock session for it".
--
-- fn_set_wallet_pin/fn_get_wallet_pin/fn_remove_wallet_lock/fn_unlock_wallet
-- remain untouched -- the locker can still retrieve/rotate/remove the PIN
-- via those (a separate "manage the lock" concern), they just no longer get
-- a free pass around the PIN screen to look at the money itself.
CREATE OR REPLACE FUNCTION public.fn_wallet_lock_visible(p_wallet_id uuid)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path TO 'public' AS $$
  SELECT
    NOT EXISTS (SELECT 1 FROM public.wallet_locks wl WHERE wl.wallet_id = p_wallet_id)
    OR EXISTS (
      SELECT 1 FROM public.wallet_unlock_sessions us
      WHERE us.wallet_id = p_wallet_id AND us.unlocked_by = auth.uid() AND us.unlocked_until > now()
    )
$$;

NOTIFY pgrst, 'reload schema';
