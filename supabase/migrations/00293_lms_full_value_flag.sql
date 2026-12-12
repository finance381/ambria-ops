-- LMS carries a per-contract "entered at full value" indicator
-- ({h}_factor_0, e.g. fisc_factor_0/chc_factor_0/dhc_factor_0/ehc_factor_0)
-- on every department's contract-list API response. When it's set, LMS's
-- usual half-value package-entry habit doesn't apply to that contract, so
-- Ambria Ops' own "double the LMS figure" logic (deriveAgreedCash, the print
-- statement, the on-screen Surplus calc, the manual pkgX2 reveal toggles)
-- must skip the x2 for it. This column is the sync-side source of truth for
-- that flag; sync-events (mapRow) populates it, client code reads it off
-- events_safe.
ALTER TABLE public.events
  ADD COLUMN IF NOT EXISTS lms_full_value boolean NOT NULL DEFAULT false;

-- events_safe column list must be appended-only (see migration 00274's
-- comment: CREATE OR REPLACE VIEW can't reorder/insert a column mid-list
-- without Postgres treating it as a rename of whatever already sits at that
-- ordinal position) -- lms_full_value goes on the end, copying 00274's
-- definition verbatim otherwise.
-- Copied verbatim from 00274's own definition (the latest that redefined
-- this view), with lms_full_value appended as the new last column.
CREATE OR REPLACE VIEW events_safe AS
 SELECT id,
    lms_event_id,
    contract_no,
    contract_date,
    department,
    contract_type,
    venue_name,
    location,
    contact_person,
    contact_number,
    event_name,
    client_name,
    session,
    catering,
    total_plates,
    complementary_plates,
    extra_plates_charge,
    balance_received,
    balance_bank,
    balance_amount,
    status,
    synced_at,
    created_user_name,
    ppt_link,
    pdf_link,
    secondary_contact,
    enquiry_mode,
    priority,
    address,
    function_date,
    lms_head_id,
    is_tentative,
    pax,
    function_type,
    merged_into_id,
    tally_entered_by,
    tally_entered_at,
    manual_plate_rate_paise,
    manual_plate_rate_set_by,
    manual_plate_rate_set_at,
    menu_rate_paise,
    venue_rental_paise,
    decor_amount_paise,
    entertainment_amount_paise,
    tentative_created_by,
    tentative_created_at,
    billing_name,
    billing_address,
    venue_menu_paise,
    addons_json,
    total_amount_paise,
    net_amount_paise,
    tax_amount_paise,
    manual_addon_contract_no,
    manual_addon_department,
    manual_venue_link_contract_no,
    created_by_lms_id,
    lms_full_value
   FROM events
  WHERE lms_cancelled_at IS NULL;

NOTIFY pgrst, 'reload schema';
