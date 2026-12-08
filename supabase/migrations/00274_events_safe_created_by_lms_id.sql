-- events_safe (last redefined 00227) never carried created_by_lms_id, so
-- ContractList.jsx had no way to resolve a contract's real salesperson
-- through profiles.lms_user_id the way fn_analytics_contracts (00210)
-- already does -- it was stuck reading events.created_user_name, the name
-- frozen in at sync time (null whenever the LMS user id wasn't mapped to a
-- profile yet, and never re-resolved afterwards). Adding the one column;
-- everything else is copied from 00227 unchanged.
--
-- CREATE OR REPLACE VIEW can't reorder or insert a column among the existing
-- ones -- confirmed live: putting it right after created_user_name pushed
-- every later column one position down, and Postgres read that as renaming
-- "ppt_link" (whatever sat at that same position before) to
-- "created_by_lms_id" and refused. New column has to go at the very end.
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
    created_by_lms_id
   FROM events
  WHERE lms_cancelled_at IS NULL;
