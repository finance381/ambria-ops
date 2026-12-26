-- New "Exports" permission group (src/lib/permissions.js) gates every
-- data-report export in the system (Excel/CSV/PDF) behind its own dedicated,
-- independently-grantable key, separate from whatever screen permission
-- already controls reaching that report. Default rollout per the user's own
-- request: everyone who can already reach an export today keeps it, backfilled
-- here onto whoever already holds the permission that currently gates it --
-- the user will manually restrict people afterward.
--
-- Also fixes a real gap found while building this: events.contracts.export_
-- details/export_addons (shipped in ea644e5a, the previous commit) went out
-- with NO backfill migration at all -- anyone who didn't already have
-- events.list before that deploy, and hasn't been hand-granted since, has
-- been silently missing both buttons since. Backfilled here alongside
-- everything else.
--
-- IMPORTANT: run this BEFORE deploying the frontend change that adds the new
-- hasPerm(...) gates. hasPerm has no admin bypass -- if the gated frontend
-- ships first, every export vanishes for everyone, admins included, until
-- this backfill lands. Run this migration, confirm it completed, THEN push
-- the frontend.
--
-- IMPORTANT: run this file exactly once. A second run after the user has
-- started manually restricting individual users would silently grant
-- everything back to everyone who still holds the old gating permission.
--
-- Before running: confirm profiles/role_defaults/approved_emails all have
-- mobile_permissions/desktop_permissions as text[] (and approved_emails has
-- a role column) with:
--
--   SELECT table_name, column_name, data_type, udt_name
--   FROM information_schema.columns
--   WHERE table_schema = 'public'
--     AND table_name IN ('profiles','role_defaults','approved_emails')
--     AND column_name IN ('mobile_permissions','desktop_permissions','role');
--
-- If approved_emails doesn't have these columns, remove it from the `tbl`
-- array below before running.

BEGIN;

DO $mig$
DECLARE
  tbl text;
  col text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['profiles','role_defaults','approved_emails'] LOOP
    FOREACH col IN ARRAY ARRAY['mobile_permissions','desktop_permissions'] LOOP
      EXECUTE format($q$
        UPDATE public.%1$I t
        SET %2$I = ARRAY(
          SELECT DISTINCT unnest(t.%2$I || ARRAY(
            SELECT m.k FROM (VALUES
              ('events.contracts.export_details', t.%2$I @> ARRAY['events.contracts','events.list']),
              ('events.contracts.export_addons',  t.%2$I @> ARRAY['events.contracts','events.list']),
              ('exports.contract_statement',      t.%2$I @> ARRAY['events.contracts','events.list']),
              ('exports.event_ledger',            t.%2$I && ARRAY['finance.ledgers.event','events.list']),
              ('exports.extra_plates',            t.%2$I @> ARRAY['events.extra_plate_collect']),
              ('exports.rate_card_calendar',       t.%2$I @> ARRAY['events.ratecard']
                                                   OR (t.role = 'admin' AND t.%2$I @> ARRAY['admin.masters'])),
              ('exports.wallet',                   t.%2$I @> ARRAY['finance.wallet']),
              ('exports.expenses_all',             t.%2$I @> ARRAY['finance.expenses']
                                                   AND (t.role IN ('admin','auditor')
                                                        OR t.%2$I && ARRAY['finance.expenses.approve','review.dept.approve'])),
              ('exports.expenses_mine',            t.%2$I @> ARRAY['finance.expenses']),
              ('exports.expense_ledger',           t.%2$I @> ARRAY['finance.ledgers.expense']),
              ('exports.vendor_ledger',            t.%2$I @> ARRAY['finance.ledgers.vendor']),
              ('exports.inventory_ledger',         t.%2$I @> ARRAY['finance.ledgers.inventory']),
              ('exports.payments',                 t.%2$I @> ARRAY['finance.payments']),
              ('exports.decor_var_cost',           t.%2$I @> ARRAY['finance.decor_var_cost']),
              ('exports.salary_register',          t.%2$I @> ARRAY['finance.ledgers.salary']
                                                   AND t.%2$I && ARRAY['hr.employees.salary_view','admin.dashboard']),
              ('exports.salary_statement',         t.%2$I @> ARRAY['finance.ledgers.salary']
                                                   AND t.%2$I && ARRAY['hr.employees.salary_view','admin.dashboard']),
              ('exports.requisition_report',       t.%2$I @> ARRAY['procurement.requisitions']),
              ('exports.ordering_sheet',           t.%2$I @> ARRAY['procurement.ordering_sheets']),
              ('exports.purchase_receiving',       t.%2$I && ARRAY['procurement.purchase_orders','inventory.receive']),
              ('exports.po_documents',             t.%2$I @> ARRAY['procurement.purchase_orders']),
              ('exports.vendors',                  t.%2$I @> ARRAY['procurement.vendors']),
              ('exports.challan',                  t.%2$I @> ARRAY['inventory.challans']),
              -- desktop-only keys: skip entirely on the mobile_permissions
              -- pass, so a user never ends up with an orphaned mobile grant
              -- the permissions editor has no toggle to remove.
              ('exports.jv_log',          %3$L::boolean AND t.%2$I @> ARRAY['finance.ledgers.gv']),
              ('exports.inventory_items', %3$L::boolean AND t.%2$I @> ARRAY['inventory.items']),
              ('exports.users',           %3$L::boolean AND t.%2$I @> ARRAY['admin.users']),
              ('exports.categories',      %3$L::boolean AND t.%2$I @> ARRAY['admin.masters'])
            ) AS m(k, ok) WHERE m.ok
          ))
        )
        WHERE cardinality(t.%2$I) > 0
      $q$, tbl, col, (col = 'desktop_permissions'));
    END LOOP;
  END LOOP;
END
$mig$;

COMMIT;
