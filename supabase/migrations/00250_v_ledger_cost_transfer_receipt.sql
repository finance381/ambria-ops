-- Bug: a cost-transfer-sourced ledger row (e.g. a Restro Collection's
-- non-cash leg, shown in Ledgers.jsx's drill-down as a "Transfer" badge
-- row) has no receipt visible anywhere. Root cause: useExpenseDetailModal's
-- own click handler is keyed on expense_id, and a cost_transfer row has none
-- (it's a credit against an expense TYPE, not a specific expense) -- so
-- clicking it silently does nothing, and the receipt_path that
-- fn_wallet_collect_restro/fn_wallet_collect_other_income already store on
-- the cost_transfers row (confirmed via pg_get_viewdef: v_ledger never
-- selected it) never reaches the UI at all.
--
-- v_ledger predates this repo's migration history (confirmed live via
-- pg_get_viewdef, 2026-12-05) -- recreating it here from that exact
-- definition, adding two trailing columns (receipt_path, cost_transfer_id)
-- to the two cost_transfer-sourced branches so Ledgers.jsx can show/open the
-- receipt on those rows. NULL on the other two branches (expense_allocations
-- rows already show their own expense's receipts via the existing
-- ExpenseDetail click-through; store_req_adjustment rows have no receipt of
-- their own). Every known caller selects columns by name (none does
-- `select('*')`), so adding trailing columns is additive and safe.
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
            WHEN e.status = ANY (ARRAY['acknowledged'::text, 'deducted'::text]) THEN ea.amount_paise
            ELSE 0::bigint
        END AS committed_paise,
        CASE
            WHEN e.status = ANY (ARRAY['recorded'::text, 'flagged'::text]) THEN ea.amount_paise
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
