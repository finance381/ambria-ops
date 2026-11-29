-- fn_merge_events (00188) repoints event_items/event_manpower/challans/
-- event_ledger/extra_plate_issues/extra_plate_collections/expenses/
-- requisitions/projects/cost_transfers/production_orders/wallet_transactions/
-- store_requisitions off a tentative event onto its real LMS merge target --
-- event_addons (00232, added after 00188) was missing from that list.
-- ContractList.jsx's own pooling (poolIdsFor) excludes a merged-away event's
-- id once merged_into_id is set, so a Function Add-on created on a tentative
-- function before it's merged would silently vanish from every Total Deal/
-- Balance total the moment the merge happens, with no error either side.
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
END;
$$;

NOTIFY pgrst, 'reload schema';
