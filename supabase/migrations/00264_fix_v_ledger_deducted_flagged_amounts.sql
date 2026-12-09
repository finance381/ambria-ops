-- v_ledger's committed_paise/pending_paise were written before the atomic
-- review-flow rewrite (00244) and never updated to match what that rewrite
-- actually does with the money:
--
-- 1. committed_paise for a 'deducted' expense showed the FULL ea.amount_paise
--    -- but fn_deduct_expense only ever keeps (exposure - deduction) debited
--    (crediting the rest back, or only re-debiting the kept portion if it
--    was flagged first). The department ledger was overstating every
--    deducted expense's real cost by exactly the deducted/refunded amount.
--    Fixed by prorating the expense's penalty_paise across its allocations
--    by each allocation's share of the total (allocations already sum to
--    amount_paise by construction -- the same auto_default-remainder
--    invariant fn_submit_expense/fn_edit_expense maintain), same logic
--    fn_deduct_expense itself uses (v_keep = exposure - deduction).
-- 2. pending_paise for a 'flagged' expense showed ea.amount_paise, i.e.
--    "still outstanding" -- but fn_flag_expense refunds the full exposure
--    back to the wallet the moment it's flagged (00244:117-125). A flagged
--    expense has zero dollars actually committed anywhere until it's either
--    resubmitted (back to 'recorded', pending again) or accepted/deducted.
--    Showing it as pending double-counted money that was already returned.
--    Now flagged shows 0 for both columns -- the row still appears (by
--    status/remarks) for audit visibility, just with no $ impact, matching
--    every other transition fn_acknowledge_expense/fn_deduct_expense/
--    fn_resubmit_expense already handle correctly on the wallet side.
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
            WHEN e.status = 'deducted'::text THEN ea.amount_paise
              - COALESCE(ROUND(COALESCE(e.penalty_paise, 0)::numeric * ea.amount_paise / NULLIF(e.amount_paise, 0))::bigint, 0)
            ELSE 0::bigint
        END AS committed_paise,
        CASE
            WHEN e.status = 'recorded'::text THEN ea.amount_paise
            ELSE 0::bigint
        END AS pending_paise,
    ea.source,
    NULL::text AS receipt_path,
    NULL::bigint AS cost_transfer_id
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
    ct.id AS cost_transfer_id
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
    ct.id AS cost_transfer_id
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
    NULL::bigint AS cost_transfer_id
   FROM store_requisition_expense_adjustments sea
     JOIN store_requisition_dept_rows drow ON drow.id = sea.dept_row_id
     JOIN store_requisitions sr ON sr.id = drow.store_requisition_id
     LEFT JOIN expense_types et ON et.id = sea.expense_type_id
     LEFT JOIN sub_departments sd ON sd.id = et.sub_department_id;
