-- fn_wallet_lock_visible's bypass was `OR public.user_can('finance.wallet.
-- manage_lock')` -- but user_can() short-circuits to TRUE for every admin/
-- auditor role before it ever looks at the caller's actual granted
-- permissions (confirmed live: `IF r IN ('admin','auditor') THEN RETURN
-- TRUE; END IF;`). So this bypass let EVERY admin/auditor see ANY locked
-- wallet without ever entering the PIN -- not just Rajnish, and including
-- the wallet's own owner whenever that owner happens to be an admin
-- themselves. Confirmed live: locking a fellow admin's own wallet, he could
-- still see his own balance with no unlock at all. That's the opposite of
-- 00296's own stated goal ("neither the wallet's own owner nor any
-- fn_can_view_user() admin/auditor can pull the real balance... without
-- first unlocking it").
--
-- Replaced with a per-wallet check: only whoever actually SET that specific
-- wallet's lock (wallet_locks.set_by) bypasses it without a PIN -- matches
-- the feature's real intent ("known only to Rajnish") exactly, generalizes
-- correctly to a future lock set by someone else on a different wallet, and
-- closes the owner-is-admin gap along with every other admin/auditor's gap.
--
-- fn_set_wallet_pin/fn_get_wallet_pin/fn_remove_wallet_lock/fn_unlock_wallet
-- are untouched -- those are lock-management actions (set/rotate/remove the
-- PIN, or attempt an unlock), a separate concern from "can silently view the
-- money with no PIN at all", and keeping them admin/auditor-manageable is
-- intentional.
CREATE OR REPLACE FUNCTION public.fn_wallet_lock_visible(p_wallet_id uuid)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path TO 'public' AS $$
  SELECT
    NOT EXISTS (SELECT 1 FROM public.wallet_locks wl WHERE wl.wallet_id = p_wallet_id)
    OR EXISTS (SELECT 1 FROM public.wallet_locks wl WHERE wl.wallet_id = p_wallet_id AND wl.set_by = auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.wallet_unlock_sessions us
      WHERE us.wallet_id = p_wallet_id AND us.unlocked_by = auth.uid() AND us.unlocked_until > now()
    )
$$;

NOTIFY pgrst, 'reload schema';
