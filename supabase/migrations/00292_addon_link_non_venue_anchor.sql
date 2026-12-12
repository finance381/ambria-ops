-- fn_link_addon_contract (00201, last replaced by 00289) required the merge
-- target to be a Venue contract. Outdoor work routinely has only Decor/
-- Entertainment contracts and no Venue contract booked through Ambria at
-- all -- those still need one combined balance, so ContractList.jsx's merge
-- UI now lets one Decor/Entertainment contract stand in as the anchor when
-- no Venue contract is in the selection. This relaxes the RPC's own
-- department check to match (Venue/Decor/Entertainment can all anchor; only
-- the add-on side stays restricted to Decor/Entertainment), adds a
-- self-link guard, and fixes the tally-mark-clearing side of the function
-- (00289) to clear the ANCHOR's own department instead of hardcoding
-- 'Venue', since the anchor is no longer always a Venue contract.
--
-- fn_unlink_addon_contract and fn_merge_events/fn_link_venue_contracts/
-- fn_unlink_venue_contract are untouched -- the two-Venue-contract link is a
-- separate, Venue-only feature.

CREATE OR REPLACE FUNCTION public.fn_link_addon_contract(p_addon_event_id bigint, p_venue_event_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_addon public.events%rowtype;
  v_venue public.events%rowtype;
  v_old_anchor_contract_no text;
  v_old_anchor_department text;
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
  IF NOT FOUND THEN RAISE EXCEPTION 'target event not found'; END IF;
  IF v_venue.department NOT IN ('Venue', 'Decor', 'Entertainment') THEN
    RAISE EXCEPTION 'target contract has an unexpected department';
  END IF;
  IF v_venue.contract_no IS NULL THEN
    RAISE EXCEPTION 'target contract has no LMS contract number yet';
  END IF;
  IF v_venue.contract_no = v_addon.contract_no AND v_venue.department = v_addon.department THEN
    RAISE EXCEPTION 'cannot link a contract to itself';
  END IF;
  -- A Venue target can never itself be an add-on (manual_addon_contract_no
  -- is only ever written onto Decor/Entertainment rows, checked above), so
  -- this is only reachable for a Decor/Entertainment target -- but once a
  -- non-Venue anchor is possible, chaining through one becomes possible too
  -- (A -> target -> target's own anchor), and the display/balance
  -- consolidation (ContractList.jsx, functionPicker.js) only ever folds one
  -- level deep, so a chain's far end would silently vanish rather than
  -- error. Refuse both directions of a chain outright instead.
  -- Pool-wide, not just v_venue's own single row -- a sibling function row
  -- under the same target contract can carry the link while the specific
  -- row passed in doesn't yet (e.g. one added later by LMS sync, which
  -- never writes this column itself). Rows are listed newest-first in
  -- ContractList.jsx, so the row the UI actually passes as the anchor is
  -- routinely exactly such a later-synced row -- checking only that one row
  -- would let a chain through.
  IF EXISTS (
    SELECT 1 FROM public.events
    WHERE contract_no = v_venue.contract_no AND department = v_venue.department AND manual_addon_contract_no IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'target contract is itself linked as an add-on to another contract -- unlink it first, or link directly to its own anchor instead';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.events
    WHERE manual_addon_contract_no = v_addon.contract_no AND manual_addon_department = v_addon.department
  ) THEN
    RAISE EXCEPTION 'this contract already has other add-on contracts linked to it -- link those to the new target directly instead of chaining through this one';
  END IF;

  -- Pool-wide, not just this one row's own column -- a sibling function row
  -- under the same add-on contract can carry the link while the specific
  -- row passed in doesn't (e.g. one added later by LMS sync). Captured
  -- before the UPDATE below overwrites it, so a re-link away from an
  -- existing target (no "already linked" guard on this path, unlike the
  -- Venue+Venue link below) can still clear that old target's mark too.
  SELECT max(manual_addon_contract_no), max(manual_addon_department) INTO v_old_anchor_contract_no, v_old_anchor_department
  FROM public.events WHERE contract_no = v_addon.contract_no AND department = v_addon.department;

  UPDATE public.events
  SET manual_addon_contract_no = v_venue.contract_no,
      manual_addon_department = v_venue.department
  WHERE contract_no = v_addon.contract_no AND department = v_addon.department;

  -- The anchor's pooled Total Deal/Balance just picked up this add-on's
  -- figures (and vice versa, since the consolidated view shows a single
  -- combined total) -- clear both pools' marks.
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_addon.contract_no AND department = v_addon.department AND tally_entered_by IS NOT NULL;
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_venue.contract_no AND department = v_venue.department AND tally_entered_by IS NOT NULL;
  IF v_old_anchor_contract_no IS NOT NULL
     AND (v_old_anchor_contract_no <> v_venue.contract_no OR COALESCE(v_old_anchor_department, 'Venue') <> v_venue.department) THEN
    UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
    WHERE contract_no = v_old_anchor_contract_no AND department = COALESCE(v_old_anchor_department, 'Venue') AND tally_entered_by IS NOT NULL;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_unlink_addon_contract(p_addon_event_id bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_addon public.events%rowtype;
  v_old_anchor_contract_no text;
  v_old_anchor_department text;
BEGIN
  IF NOT user_can('events.list.merge') THEN
    RAISE EXCEPTION 'permission denied' USING errcode = '42501';
  END IF;

  SELECT * INTO v_addon FROM public.events WHERE id = p_addon_event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'add-on event not found'; END IF;
  -- Pool-wide, same reasoning as fn_link_addon_contract above.
  SELECT max(manual_addon_contract_no), max(manual_addon_department) INTO v_old_anchor_contract_no, v_old_anchor_department
  FROM public.events WHERE contract_no = v_addon.contract_no AND department = v_addon.department;

  UPDATE public.events
  SET manual_addon_contract_no = NULL,
      manual_addon_department = NULL
  WHERE contract_no = v_addon.contract_no AND department = v_addon.department;

  -- Same reasoning in reverse: unlinking drops this add-on's figures back
  -- out of the anchor's pooled total (and vice versa).
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_addon.contract_no AND department = v_addon.department AND tally_entered_by IS NOT NULL;
  IF v_old_anchor_contract_no IS NOT NULL THEN
    UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
    WHERE contract_no = v_old_anchor_contract_no AND department = COALESCE(v_old_anchor_department, 'Venue') AND tally_entered_by IS NOT NULL;
  END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';
