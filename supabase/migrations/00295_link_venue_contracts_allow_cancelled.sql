-- ContractList.jsx's "Merge selected" can now show cancelled contracts (a
-- new "Show cancelled" filter, reading straight off the raw `events` table
-- since events_safe's own WHERE lms_cancelled_at IS NULL can never answer
-- it) specifically so a contract LMS cancelled by mistake can still be
-- linked to its corrected replacement -- the collections already recorded
-- against it (wallet_transactions, keyed by the raw event id, never the
-- view) are never touched by cancellation itself, but without a link the
-- two contracts' balances never pool together.
--
-- fn_link_venue_contracts (last redefined 00289, not 00227 -- 00289 added
-- the tally_entered clearing below and is the live version this replaces)
-- decides which of the two is "primary" by comparing each side's earliest
-- NON-cancelled function_date -- when a
-- side is fully cancelled that comes back NULL, and the old logic treated
-- NULL on either side as "can't tell, ask the user to pick manually" and
-- raised. A fully-cancelled contract has no manual date to pick: it must
-- always fold into the live one, regardless of which side happens to carry
-- the earlier date (the wrong contract and its correction can land on
-- either side of each other). Only reject when BOTH sides are fully
-- cancelled -- nothing live left to link into.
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

  -- Cancelled/resync-duplicate rows excluded from the date comparison
  -- (not from the final UPDATE's reach below, same scope 00201's own
  -- add-on link UPDATE uses) -- a stale duplicate can carry an earlier
  -- date than the function actually being linked, which would otherwise
  -- pick the wrong contract as primary.
  SELECT min(function_date) INTO v_a_date FROM public.events WHERE contract_no = v_a.contract_no AND department = 'Venue' AND lms_cancelled_at IS NULL AND merged_into_id IS NULL;
  SELECT min(function_date) INTO v_b_date FROM public.events WHERE contract_no = v_b.contract_no AND department = 'Venue' AND lms_cancelled_at IS NULL AND merged_into_id IS NULL;

  IF v_a_date IS NULL AND v_b_date IS NULL THEN
    RAISE EXCEPTION 'both contracts are fully cancelled in LMS -- nothing live to link them into';
  ELSIF v_a_date IS NULL THEN
    -- a is fully cancelled (no non-cancelled row to source a date from) --
    -- it always folds into the live b, never the other way round.
    v_primary := v_b; v_secondary := v_a;
  ELSIF v_b_date IS NULL THEN
    v_primary := v_a; v_secondary := v_b;
  ELSIF v_a_date = v_b_date THEN
    RAISE EXCEPTION 'both contracts have the same function date -- pick which one is primary manually';
  ELSIF v_a_date < v_b_date THEN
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

  -- Carried over from 00289 -- the actual live version this migration
  -- replaces (not 00227, which 00289 itself already superseded). Dropping
  -- this would leave a stale "entered in Tally" mark sitting on a deal
  -- whose pooled total just changed by linking it.
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_primary.contract_no AND department = 'Venue' AND tally_entered_by IS NOT NULL;
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_secondary.contract_no AND department = 'Venue' AND tally_entered_by IS NOT NULL;
END;
$$;

NOTIFY pgrst, 'reload schema';
