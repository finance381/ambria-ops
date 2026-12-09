-- "Wallet Matched" checkpoints (00231) always landed at `now()`, i.e. the
-- very top of the transaction history — there was no way to say "I matched
-- the balance as of THIS entry, a few rows down" after the fact. Finance
-- asked for a per-row "mark balanced up to here" action instead of always
-- adding it at the top and reordering afterward (that would need a real
-- drag/reorder model; this needs nothing new since the marker's position in
-- the list is already derived purely from its created_at timestamp).
--
-- Adds an optional p_anchor_at: when given, the marker's created_at is that
-- timestamp instead of now() -- the client computes it as the midpoint
-- between the anchor transaction and whichever one is chronologically next
-- after it, so the new checkpoint always lands in exactly that gap with no
-- collision risk, however the list happens to sort.
--
-- CREATE OR REPLACE only replaces a function with the exact same argument
-- signature — adding p_anchor_at makes this a distinct overload instead,
-- same overload-ambiguity bug 00079/00102 already hit for other wallet RPCs.
-- Drop the old 1-arg signature first so only one remains.
DROP FUNCTION IF EXISTS public.fn_add_wallet_matched_marker(uuid);

CREATE OR REPLACE FUNCTION public.fn_add_wallet_matched_marker(p_user_id uuid, p_anchor_at timestamptz DEFAULT NULL)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
DECLARE
  v_id bigint;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF NOT user_can('finance.wallet.mark_matched') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user_id) THEN
    RAISE EXCEPTION 'user not found';
  END IF;

  INSERT INTO public.wallet_reconciliation_markers (user_id, created_by, created_at)
  VALUES (p_user_id, auth.uid(), COALESCE(p_anchor_at, now()))
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_add_wallet_matched_marker(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_add_wallet_matched_marker(uuid, timestamptz) TO authenticated;

NOTIFY pgrst, 'reload schema';
