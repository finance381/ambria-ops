-- Extends the tally_entered clearing from 00288 to the three other places
-- that change what's pooled under a contract's own displayed total:
-- fn_merge_events (tentative function merged into a real contract -- its
-- add-ons/expenses/etc. move onto the target), and the manual add-on/venue
-- link pair (00201/00227 -- ContractList.jsx pools a linked contract's
-- figures into the one it's linked to, even though no row actually moves).
-- Same no-op-safe pattern as 00288: every clear is gated on
-- tally_entered_by IS NOT NULL, so nothing changes for a contract that was
-- never marked entered to begin with. Both sides of a link/merge are
-- cleared, since ContractList.jsx displays them as one consolidated deal --
-- a stale mark on either side would otherwise survive.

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

  -- The merge just moved real money (add-ons, expenses, collections, ...)
  -- onto the target -- whatever was already entered in Tally against its
  -- old total is now stale.
  UPDATE events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE id = p_target_id AND tally_entered_by IS NOT NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_link_addon_contract(p_addon_event_id bigint, p_venue_event_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_addon public.events%rowtype;
  v_venue public.events%rowtype;
  v_old_venue_contract_no text;
BEGIN
  IF NOT user_can('events.list.merge') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;

  SELECT * INTO v_addon FROM public.events WHERE id = p_addon_event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'add-on event not found'; END IF;
  IF v_addon.department NOT IN ('Decor', 'Entertainment') THEN
    RAISE EXCEPTION 'only a Decor or Entertainment contract can be linked as an add-on';
  END IF;
  IF v_addon.contract_no IS NULL THEN
    RAISE EXCEPTION 'add-on contract has no LMS contract number yet';
  END IF;

  SELECT * INTO v_venue FROM public.events WHERE id = p_venue_event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'venue event not found'; END IF;
  IF v_venue.department <> 'Venue' THEN RAISE EXCEPTION 'target must be a Venue contract'; END IF;
  IF v_venue.contract_no IS NULL THEN
    RAISE EXCEPTION 'target contract has no LMS contract number yet';
  END IF;

  -- Pool-wide, not just this one row's own column -- a sibling function row
  -- under the same add-on contract can carry the link while the specific
  -- row passed in doesn't (e.g. one added later by LMS sync). Captured
  -- before the UPDATE below overwrites it, so a re-link away from an
  -- existing Venue target (no "already linked" guard on this path, unlike
  -- the Venue+Venue link below) can still clear that old target's mark too.
  SELECT max(manual_addon_contract_no) INTO v_old_venue_contract_no
  FROM public.events WHERE contract_no = v_addon.contract_no AND department = v_addon.department;

  UPDATE public.events
  SET manual_addon_contract_no = v_venue.contract_no,
      manual_addon_department = v_venue.department
  WHERE contract_no = v_addon.contract_no AND department = v_addon.department;

  -- The Venue contract's pooled Total Deal/Balance just picked up this
  -- add-on's figures (and vice versa, since the consolidated view shows a
  -- single combined total) -- clear both pools' marks.
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_addon.contract_no AND department = v_addon.department AND tally_entered_by IS NOT NULL;
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_venue.contract_no AND department = 'Venue' AND tally_entered_by IS NOT NULL;
  IF v_old_venue_contract_no IS NOT NULL AND v_old_venue_contract_no <> v_venue.contract_no THEN
    UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
    WHERE contract_no = v_old_venue_contract_no AND department = 'Venue' AND tally_entered_by IS NOT NULL;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_unlink_addon_contract(p_addon_event_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_addon public.events%rowtype;
  v_old_venue_contract_no text;
BEGIN
  IF NOT user_can('events.list.merge') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;

  SELECT * INTO v_addon FROM public.events WHERE id = p_addon_event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'add-on event not found'; END IF;
  -- Pool-wide, same reasoning as fn_link_addon_contract above.
  SELECT max(manual_addon_contract_no) INTO v_old_venue_contract_no
  FROM public.events WHERE contract_no = v_addon.contract_no AND department = v_addon.department;

  UPDATE public.events
  SET manual_addon_contract_no = NULL,
      manual_addon_department = NULL
  WHERE contract_no = v_addon.contract_no AND department = v_addon.department;

  -- Same reasoning in reverse: unlinking drops this add-on's figures back
  -- out of the Venue contract's pooled total (and vice versa).
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_addon.contract_no AND department = v_addon.department AND tally_entered_by IS NOT NULL;
  IF v_old_venue_contract_no IS NOT NULL THEN
    UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
    WHERE contract_no = v_old_venue_contract_no AND department = 'Venue' AND tally_entered_by IS NOT NULL;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_link_venue_contracts(p_event_id_a bigint, p_event_id_b bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_a public.events%rowtype;
  v_b public.events%rowtype;
  v_primary public.events%rowtype;
  v_secondary public.events%rowtype;
  v_a_date date;
  v_b_date date;
BEGIN
  IF NOT user_can('events.list.merge') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;

  SELECT * INTO v_a FROM public.events WHERE id = p_event_id_a;
  IF NOT FOUND THEN RAISE EXCEPTION 'first event not found'; END IF;
  SELECT * INTO v_b FROM public.events WHERE id = p_event_id_b;
  IF NOT FOUND THEN RAISE EXCEPTION 'second event not found'; END IF;

  IF v_a.department <> 'Venue' OR v_b.department <> 'Venue' THEN
    RAISE EXCEPTION 'both contracts must be Venue contracts';
  END IF;
  IF v_a.contract_no IS NULL OR v_b.contract_no IS NULL THEN
    RAISE EXCEPTION 'both contracts must already have an LMS contract number';
  END IF;
  IF v_a.contract_no = v_b.contract_no THEN
    RAISE EXCEPTION 'these are already the same contract';
  END IF;

  SELECT min(function_date) INTO v_a_date FROM public.events WHERE contract_no = v_a.contract_no AND department = 'Venue' AND lms_cancelled_at IS NULL AND merged_into_id IS NULL;
  SELECT min(function_date) INTO v_b_date FROM public.events WHERE contract_no = v_b.contract_no AND department = 'Venue' AND lms_cancelled_at IS NULL AND merged_into_id IS NULL;
  IF v_a_date IS NULL OR v_b_date IS NULL THEN
    RAISE EXCEPTION 'both contracts need a function date to decide which one is primary';
  END IF;
  IF v_a_date = v_b_date THEN
    RAISE EXCEPTION 'both contracts have the same function date -- pick which one is primary manually';
  END IF;

  IF v_a_date < v_b_date THEN
    v_primary := v_a; v_secondary := v_b;
  ELSE
    v_primary := v_b; v_secondary := v_a;
  END IF;

  IF EXISTS (SELECT 1 FROM public.events WHERE contract_no = v_primary.contract_no AND department = 'Venue' AND manual_venue_link_contract_no IS NOT NULL) THEN
    RAISE EXCEPTION 'contract #% is already linked to another Venue contract -- unlink it first', v_primary.contract_no;
  END IF;
  IF EXISTS (SELECT 1 FROM public.events WHERE department = 'Venue' AND manual_venue_link_contract_no = v_primary.contract_no) THEN
    RAISE EXCEPTION 'contract #% already has a different Venue contract linked to it -- unlink that one first', v_primary.contract_no;
  END IF;
  IF EXISTS (SELECT 1 FROM public.events WHERE contract_no = v_secondary.contract_no AND department = 'Venue' AND manual_venue_link_contract_no IS NOT NULL) THEN
    RAISE EXCEPTION 'contract #% is already linked to another Venue contract -- unlink it first', v_secondary.contract_no;
  END IF;
  IF EXISTS (SELECT 1 FROM public.events WHERE department = 'Venue' AND manual_venue_link_contract_no = v_secondary.contract_no) THEN
    RAISE EXCEPTION 'contract #% already has a different Venue contract linked to it -- only one level of linking is supported', v_secondary.contract_no;
  END IF;

  UPDATE public.events
  SET manual_venue_link_contract_no = v_primary.contract_no
  WHERE contract_no = v_secondary.contract_no AND department = 'Venue';

  -- Same consolidated-deal reasoning as the add-on link above.
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_primary.contract_no AND department = 'Venue' AND tally_entered_by IS NOT NULL;
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_secondary.contract_no AND department = 'Venue' AND tally_entered_by IS NOT NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_unlink_venue_contract(p_event_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_event public.events%rowtype;
  v_old_primary_contract_no text;
BEGIN
  IF NOT user_can('events.list.merge') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;

  SELECT * INTO v_event FROM public.events WHERE id = p_event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'event not found'; END IF;
  -- Pool-wide, same reasoning as fn_link_addon_contract above.
  SELECT max(manual_venue_link_contract_no) INTO v_old_primary_contract_no
  FROM public.events WHERE contract_no = v_event.contract_no AND department = 'Venue';

  UPDATE public.events
  SET manual_venue_link_contract_no = NULL
  WHERE contract_no = v_event.contract_no AND department = 'Venue';

  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_event.contract_no AND department = 'Venue' AND tally_entered_by IS NOT NULL;
  IF v_old_primary_contract_no IS NOT NULL THEN
    UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
    WHERE contract_no = v_old_primary_contract_no AND department = 'Venue' AND tally_entered_by IS NOT NULL;
  END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';
