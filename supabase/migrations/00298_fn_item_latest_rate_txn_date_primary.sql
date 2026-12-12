-- 00297 made fn_item_latest_rate order by logged_at (when the purchase was
-- typed into the system) as the PRIMARY key, on the wrong assumption that
-- it always agrees with txn_date (the real transaction date) just with
-- finer precision. That holds for the PO branch (logged_at is literally
-- purchased_at/received_at, same instant txn_date is truncated from) but
-- NOT for the expense branch, where txn_date comes from the submitter's
-- own expense_date and logged_at is the system's created_at -- an expense
-- entered a day or two late (a real, common case) then had its late entry
-- timestamp outrank a same-day purchase that was logged on time, even
-- though it happened earlier.
--
-- txn_date must stay the primary sort key (matching Inventory Ledger's own
-- "Last purchase rate", which this function is meant to agree with);
-- logged_at only breaks a tie between two purchases dated the same day.
CREATE OR REPLACE FUNCTION public.fn_item_latest_rate(p_item_id bigint, p_item_source text)
 RETURNS bigint
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $$
  SELECT COALESCE(
    (SELECT rate_paise
     FROM public.v_item_purchase_history
     WHERE item_id = p_item_id AND item_source = p_item_source AND rate_paise IS NOT NULL
     ORDER BY txn_date DESC NULLS LAST, logged_at DESC NULLS LAST, source_id DESC
     LIMIT 1),
    (SELECT rate_paise
     FROM public.stock_batches
     WHERE item_id = p_item_id AND item_source = p_item_source AND rate_paise IS NOT NULL
     ORDER BY created_at DESC
     LIMIT 1)
  )
$$;

NOTIFY pgrst, 'reload schema';
