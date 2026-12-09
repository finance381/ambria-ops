-- 00264 introduced a type bug: committed_paise's 'deducted' branch divides by
-- ROUND(...), which returns numeric, so the CASE expression (and therefore
-- the view's whole committed_paise column) resolved to numeric instead of
-- the bigint every other branch, and every prior version of this column,
-- used. CREATE OR REPLACE VIEW refuses to change a column's output type, so
-- 00264 cannot have applied successfully against the bigint column 00250
-- left in place -- it would have errored with "cannot change data type of
-- view column committed_paise from bigint to numeric", blocking every
-- migration after it in a straight sequential run.
--
-- Fix: cast the ROUND() result back to bigint before subtracting, so the
-- CASE's branches all agree on bigint again. Everything else in 00264's
-- view body (including pending_paise, which was never affected) is
-- otherwise unchanged.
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
