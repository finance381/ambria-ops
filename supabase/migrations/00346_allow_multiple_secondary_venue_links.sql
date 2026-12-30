-- ContractList.jsx's "Merge selected" can now link 3+ real Venue contracts for the
-- same deal into one pooled balance/statement (previously capped at exactly one
-- primary + one secondary). The data model itself already supports this -- a single
-- nullable manual_venue_link_contract_no column per contract, pointing at one
-- primary, is already a correct N-way "star" regardless of how many secondaries
-- point at the same primary (EventLedger.jsx's own pooling is a union-find and
-- already merges transitively, no change needed there).
--
-- fn_link_venue_contracts (last redefined 00295, not 00289 -- 00295 added the
-- fully-cancelled-always-folds-in handling and is the live version this replaces)
-- was the one thing stopping that: it explicitly refused to let a primary take a
-- SECOND secondary ("contract #% already has a different Venue contract linked to
-- it -- unlink that one first"). Removing only that one check (every other
-- validation stays exactly as it was): a primary must still not itself already be
-- someone else's secondary, a secondary must still not already be linked elsewhere,
-- and a secondary must still not already have its own secondary (so the model stays
-- a flat one-level star, never a chain).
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
  -- Removed: the old "primary already has a different Venue contract linked to it"
  -- check -- that was the one-secondary-per-primary cap. A primary can now take any
  -- number of secondaries (a 3+ way merge), as long as each one individually passes
  -- the remaining checks below.
  IF EXISTS (SELECT 1 FROM public.events WHERE contract_no = v_secondary.contract_no AND department = 'Venue' AND manual_venue_link_contract_no IS NOT NULL) THEN
    RAISE EXCEPTION 'contract #% is already linked to another Venue contract -- unlink it first', v_secondary.contract_no;
  END IF;
  IF EXISTS (SELECT 1 FROM public.events WHERE department = 'Venue' AND manual_venue_link_contract_no = v_secondary.contract_no) THEN
    RAISE EXCEPTION 'contract #% already has a different Venue contract linked to it -- only one level of linking is supported', v_secondary.contract_no;
  END IF;

  UPDATE public.events
  SET manual_venue_link_contract_no = v_primary.contract_no
  WHERE contract_no = v_secondary.contract_no AND department = 'Venue';

  -- Carried over from 00289 -- dropping this would leave a stale "entered in
  -- Tally" mark sitting on a deal whose pooled total just changed by linking it.
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_primary.contract_no AND department = 'Venue' AND tally_entered_by IS NOT NULL;
  UPDATE public.events SET tally_entered_by = NULL, tally_entered_at = NULL
  WHERE contract_no = v_secondary.contract_no AND department = 'Venue' AND tally_entered_by IS NOT NULL;
END;
$$;
