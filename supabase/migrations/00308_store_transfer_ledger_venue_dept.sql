-- Store Transfer's four v_ledger branches (00304) posted under
-- store_transfer_items.department_id (whatever cost-center tag was picked
-- on the transfer line itself -- e.g. "Inventory Master") with no
-- expense_type/sub_type, so both legs of every transfer always showed as
-- "Untyped" under that one generic department, with no way to see a
-- transfer split out as a recognizable line in either venue's own expense
-- breakdown.
--
-- Confirmed with the user: these four rows should instead post under the
-- "Venue" department, in EACH leg's own venue's expense type (every real
-- venue already has one -- e.g. "PA Expenses", "ARC Expenses (Restro Cafe
-- Palam)" -- confirmed live, named "<venue code> Expenses..."), and in that
-- venue's own "<code>-Purchase..." sub-type where one exists (confirmed
-- live: only ARC and ACJ currently have one -- "ARC-Purchase",
-- "ACJ-Purchase Expense"). The sender's leg keeps its existing negative
-- amount (a credit) and the receiver's leg its positive amount (a debit) --
-- only department/type/sub-type resolution changes, not the sign
-- convention, which was already correct. A venue with no matching expense
-- type, or no matching Purchase sub-type, naturally falls back to NULL
-- there via the LEFT JOINs below -- still correctly under the Venue
-- department, just Untyped (or typed with no sub-type) until one is added,
-- per the user's own call rather than guessing a wrong fallback.
--
-- Matched by name pattern (department_id + "<code> Expenses%" /
-- "<code>-Purchase%"), not by hardcoded expense_type/sub_type id -- ids
-- in this live-edited config table are not a stable reference (confirmed
-- elsewhere this session: the venues table itself has already been fully
-- reseeded once with new ids).
--
-- Every other branch of this view (expense_allocations, the two
-- cost_transfer branches, the store_req_adjustment branch) is copied
-- byte-for-byte unchanged from the live definition (confirmed via
-- pg_get_viewdef before writing this), per the 00264 -> 00268
-- type-mismatch lesson noted in 00304 -- CREATE OR REPLACE VIEW requires
-- every branch's column list/types to match exactly.
CREATE OR REPLACE VIEW public.v_ledger AS
 SELECT ea.id AS allocation_id,
    ea.expense_id,
    COALESCE(ea.department_id, et.department_id, sd.department_id::bigint) AS department_id,
    COALESCE(ea.expense_type_id, e.expense_type_id::bigint) AS expense_type_id,
    COALESCE(ea.expense_sub_type_id, e.expense_sub_type_id::bigint) AS expense_sub_type_id,
    ea.venue_id,
    ea.amount_paise,
    ea.remarks,
    e.expense_date,
    e.description,
    e.status,
    e.user_id,
    e.created_at,
        CASE
            WHEN e.status = 'acknowledged'::text THEN ea.amount_paise
            WHEN e.status = 'deducted'::text THEN ea.amount_paise - COALESCE(round(COALESCE(e.penalty_paise, 0)::numeric * ea.amount_paise::numeric / NULLIF(e.amount_paise, 0)::numeric)::bigint, 0::bigint)
            ELSE 0::bigint
        END AS committed_paise,
        CASE
            WHEN e.status = 'recorded'::text THEN ea.amount_paise
            ELSE 0::bigint
        END AS pending_paise,
    ea.source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    NULL::bigint AS store_transfer_id
   FROM expense_allocations ea
     JOIN expenses e ON e.id = ea.expense_id
     LEFT JOIN expense_types et ON et.id = COALESCE(ea.expense_type_id, e.expense_type_id::bigint)
     LEFT JOIN sub_departments sd ON sd.id = et.sub_department_id
  WHERE e.deleted_at IS NULL
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    COALESCE(et.department_id, sd.department_id::bigint) AS department_id,
    ct.from_expense_type_id::bigint AS expense_type_id,
    ct.from_expense_sub_type_id::bigint AS expense_sub_type_id,
    NULL::integer AS venue_id,
    - ct.amount_paise AS amount_paise,
    ('Cost transfer #'::text || ct.id) || ' out'::text AS remarks,
    ct.effective_date AS expense_date,
    ct.description,
    'acknowledged'::text AS status,
    ct.created_by AS user_id,
    ct.created_at,
    - ct.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'cost_transfer'::text AS source,
    ct.receipt_path,
    ct.id AS cost_transfer_id,
    NULL::bigint AS store_transfer_id
   FROM cost_transfers ct
     LEFT JOIN expense_types et ON et.id = ct.from_expense_type_id
     LEFT JOIN sub_departments sd ON sd.id = et.sub_department_id
  WHERE ct.from_party_type = 'expense'::text
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    COALESCE(et.department_id, sd.department_id::bigint) AS department_id,
    ct.to_expense_type_id::bigint AS expense_type_id,
    ct.to_expense_sub_type_id::bigint AS expense_sub_type_id,
    NULL::integer AS venue_id,
    ct.amount_paise,
    ('Cost transfer #'::text || ct.id) || ' in'::text AS remarks,
    ct.effective_date AS expense_date,
    ct.description,
    'acknowledged'::text AS status,
    ct.created_by AS user_id,
    ct.created_at,
    ct.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'cost_transfer'::text AS source,
    ct.receipt_path,
    ct.id AS cost_transfer_id,
    NULL::bigint AS store_transfer_id
   FROM cost_transfers ct
     LEFT JOIN expense_types et ON et.id = ct.to_expense_type_id
     LEFT JOIN sub_departments sd ON sd.id = et.sub_department_id
  WHERE ct.to_party_type = 'expense'::text
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    COALESCE(et.department_id, sd.department_id::bigint) AS department_id,
    sea.expense_type_id,
    sea.expense_sub_type_id,
    NULL::integer AS venue_id,
    - sea.amount_paise AS amount_paise,
    COALESCE(NULLIF(sea.remarks, ''::text), ('Store Requisition #'::text || sr.id) || ' adjustment'::text) AS remarks,
    sr.date_from AS expense_date,
    'Store Requisition adjustment'::text AS description,
    'acknowledged'::text AS status,
    sr.created_by AS user_id,
    sea.created_at,
    - sea.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'store_req_adjustment'::text AS source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    NULL::bigint AS store_transfer_id
   FROM store_requisition_expense_adjustments sea
     JOIN store_requisition_dept_rows drow ON drow.id = sea.dept_row_id
     JOIN store_requisitions sr ON sr.id = drow.store_requisition_id
     LEFT JOIN expense_types et ON et.id = sea.expense_type_id
     LEFT JOIN sub_departments sd ON sd.id = et.sub_department_id
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    vd.id::bigint AS department_id,
    pet1.id::bigint AS expense_type_id,
    pest1.id::bigint AS expense_sub_type_id,
    st.from_venue_id AS venue_id,
    - sti.amount_paise AS amount_paise,
    ((('Store transfer #'::text || st.id) || ' out to '::text) || COALESCE(tv.code, '?'::text)) AS remarks,
    st.posted_on AS expense_date,
    ((sti.item_name || ' x '::text) || sti.qty::text) || COALESCE(' ' || sti.unit, ''::text) AS description,
    'acknowledged'::text AS status,
    st.fulfilled_by AS user_id,
    st.fulfilled_at AS created_at,
    - sti.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'store_transfer'::text AS source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    st.id AS store_transfer_id
   FROM store_transfer_items sti
     JOIN store_transfers st ON st.id = sti.store_transfer_id
     LEFT JOIN venues tv ON tv.id = st.to_venue_id
     LEFT JOIN venues fv1 ON fv1.id = st.from_venue_id
     LEFT JOIN departments vd ON vd.name = 'Venue'
     LEFT JOIN expense_types pet1 ON pet1.department_id = vd.id AND pet1.name LIKE (fv1.code || ' Expenses%')
     LEFT JOIN expense_sub_types pest1 ON pest1.expense_type_id = pet1.id AND pest1.name LIKE (fv1.code || '-Purchase%')
  WHERE st.status IN ('fulfilled', 'reversed')
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    vd.id::bigint AS department_id,
    pet2.id::bigint AS expense_type_id,
    pest2.id::bigint AS expense_sub_type_id,
    st.to_venue_id AS venue_id,
    sti.amount_paise,
    ((('Store transfer #'::text || st.id) || ' in from '::text) || COALESCE(fv.code, '?'::text)) AS remarks,
    st.posted_on AS expense_date,
    ((sti.item_name || ' x '::text) || sti.qty::text) || COALESCE(' ' || sti.unit, ''::text) AS description,
    'acknowledged'::text AS status,
    st.fulfilled_by AS user_id,
    st.fulfilled_at AS created_at,
    sti.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'store_transfer'::text AS source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    st.id AS store_transfer_id
   FROM store_transfer_items sti
     JOIN store_transfers st ON st.id = sti.store_transfer_id
     LEFT JOIN venues fv ON fv.id = st.from_venue_id
     LEFT JOIN venues tv2 ON tv2.id = st.to_venue_id
     LEFT JOIN departments vd ON vd.name = 'Venue'
     LEFT JOIN expense_types pet2 ON pet2.department_id = vd.id AND pet2.name LIKE (tv2.code || ' Expenses%')
     LEFT JOIN expense_sub_types pest2 ON pest2.expense_type_id = pet2.id AND pest2.name LIKE (tv2.code || '-Purchase%')
  WHERE st.status IN ('fulfilled', 'reversed')
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    vd.id::bigint AS department_id,
    pet3.id::bigint AS expense_type_id,
    pest3.id::bigint AS expense_sub_type_id,
    st.from_venue_id AS venue_id,
    sti.amount_paise AS amount_paise,
    ('Store transfer #'::text || st.id) || ' reversal'::text AS remarks,
    st.reversed_on AS expense_date,
    ((sti.item_name || ' x '::text) || sti.qty::text) || COALESCE(' ' || sti.unit, ''::text) AS description,
    'acknowledged'::text AS status,
    st.reversed_by AS user_id,
    st.reversed_at AS created_at,
    sti.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'store_transfer'::text AS source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    st.id AS store_transfer_id
   FROM store_transfer_items sti
     JOIN store_transfers st ON st.id = sti.store_transfer_id
     LEFT JOIN venues fv3 ON fv3.id = st.from_venue_id
     LEFT JOIN departments vd ON vd.name = 'Venue'
     LEFT JOIN expense_types pet3 ON pet3.department_id = vd.id AND pet3.name LIKE (fv3.code || ' Expenses%')
     LEFT JOIN expense_sub_types pest3 ON pest3.expense_type_id = pet3.id AND pest3.name LIKE (fv3.code || '-Purchase%')
  WHERE st.status = 'reversed'
UNION ALL
 SELECT NULL::integer AS allocation_id,
    NULL::integer AS expense_id,
    vd.id::bigint AS department_id,
    pet4.id::bigint AS expense_type_id,
    pest4.id::bigint AS expense_sub_type_id,
    st.to_venue_id AS venue_id,
    - sti.amount_paise AS amount_paise,
    ('Store transfer #'::text || st.id) || ' reversal'::text AS remarks,
    st.reversed_on AS expense_date,
    ((sti.item_name || ' x '::text) || sti.qty::text) || COALESCE(' ' || sti.unit, ''::text) AS description,
    'acknowledged'::text AS status,
    st.reversed_by AS user_id,
    st.reversed_at AS created_at,
    - sti.amount_paise AS committed_paise,
    0::bigint AS pending_paise,
    'store_transfer'::text AS source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id,
    st.id AS store_transfer_id
   FROM store_transfer_items sti
     JOIN store_transfers st ON st.id = sti.store_transfer_id
     LEFT JOIN venues tv4 ON tv4.id = st.to_venue_id
     LEFT JOIN departments vd ON vd.name = 'Venue'
     LEFT JOIN expense_types pet4 ON pet4.department_id = vd.id AND pet4.name LIKE (tv4.code || ' Expenses%')
     LEFT JOIN expense_sub_types pest4 ON pest4.expense_type_id = pet4.id AND pest4.name LIKE (tv4.code || '-Purchase%')
  WHERE st.status = 'reversed';

NOTIFY pgrst, 'reload schema';
