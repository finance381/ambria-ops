-- fn_merge_events repoints expenses.event_id from a tentative event onto its
-- real LMS target, but never touched expense_allocations.event_id (added in
-- 00183 for Period-mode splits, after the merge function was written). A
-- split row kept pointing at the merged-away tentative row, which every
-- reader excludes via merged_into_id IS NULL -- so the cost vanished from the
-- contract's ledger pool and from ambria-ims-expenses (Decor IMS). Confirmed
-- live: expenses 2610 and 2658 (Rs 11,000) sit on merged event 8313471
-- (via the expense's own event_id -- see the repair at the bottom).
--
-- 1) fn_merge_events now moves expense_allocations too. Same body as 00289
--    otherwise. The expense_allocations trigger from 00184 rebuilds the
--    expense's event_ledger rows off the new event_id.
-- 2) One-time repair: every expense or allocation still pointing at a
--    merged event is moved to that event's merge target.

CREATE OR REPLACE FUNCTION public.fn_merge_events(p_tentative_id bigint, p_target_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_source events%rowtype;
  v_target events%rowtype;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'auth required' USING errcode = '28000';
  END IF;
  IF NOT user_can('events.list.merge') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;
  IF p_tentative_id = p_target_id THEN
    RAISE EXCEPTION 'cannot merge an event into itself';
  END IF;

  SELECT * INTO v_source FROM events WHERE id = p_tentative_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'source event not found'; END IF;
  IF NOT v_source.is_tentative THEN RAISE EXCEPTION 'source event is not a tentative event'; END IF;
  IF v_source.merged_into_id IS NOT NULL THEN RAISE EXCEPTION 'source event has already been merged'; END IF;

  SELECT * INTO v_target FROM events WHERE id = p_target_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'target event not found'; END IF;
  IF v_target.merged_into_id IS NOT NULL THEN
    RAISE EXCEPTION 'target event has itself been merged elsewhere — pick its merge target instead';
  END IF;

  UPDATE event_items SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE event_manpower SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE challans SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE event_ledger SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE extra_plate_issues SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE extra_plate_collections SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE expenses SET event_id = p_target_id::integer WHERE event_id = p_tentative_id::integer;
  UPDATE expense_allocations SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE requisitions SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE projects SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE cost_transfers SET from_event_id = p_target_id WHERE from_event_id = p_tentative_id;
  UPDATE cost_transfers SET to_event_id = p_target_id WHERE to_event_id = p_tentative_id;
  UPDATE production_orders SET event_id = p_target_id WHERE event_id = p_tentative_id;
  UPDATE wallet_transactions SET reference_id = p_target_id::text
    WHERE reference_type = 'collection' AND reference_id = p_tentative_id::text;
  UPDATE store_requisitions SET event_ids = array_replace(event_ids, p_tentative_id, p_target_id)
    WHERE p_tentative_id = ANY(event_ids);
  UPDATE event_addons SET event_id = p_target_id WHERE event_id = p_tentative_id;

  UPDATE events SET merged_into_id = p_target_id WHERE id = p_tentative_id;

  -- The merge just moved real money (add-ons, expenses, collections, ...)
  -- onto the target -- whatever was already entered in Tally against its
  -- old total is now stale.
  UPDATE events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE id = p_target_id AND tally_entered_by IS NOT NULL;
END;
$$;

-- One-time repair of rows left behind by earlier merges. Live check before
-- writing this: 0 allocations, but 2 expenses (2610, 2658 -- Decor,
-- Rs 11,000) whose own event_id is tentative 8313471, merged into 8801502
-- (Venue 00818, Chirag Narula, 31 Oct). Their allocations carry no event_id,
-- so they fall back to the merged-away row and match no contract. The
-- expenses trigger rebuilds their event_ledger rows off the new event_id.
UPDATE public.expenses x
SET event_id = e.merged_into_id
FROM public.events e
WHERE x.event_id = e.id
  AND e.merged_into_id IS NOT NULL;

UPDATE public.expense_allocations a
SET event_id = e.merged_into_id
FROM public.events e
WHERE a.event_id = e.id
  AND e.merged_into_id IS NOT NULL;

NOTIFY pgrst, 'reload schema';
