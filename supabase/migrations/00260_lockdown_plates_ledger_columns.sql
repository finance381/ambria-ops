-- Same systemic gap as 00257/00258/00259: blanket column-level write grants
-- to `authenticated`/`anon` on every column, confirmed live, regardless of
-- each table's RLS row-level intent.
--
-- extra_plate_collections / extra_plate_issues: confirmed zero legitimate
-- client INSERT/UPDATE/DELETE anywhere in src (every reference is a plain
-- .select -- plateInfo.js, Events.jsx, ContractList.jsx, ExtraPlateCollect.jsx,
-- EventLedger.jsx, StoreRequisitionForm.jsx, PaymentsLedger.jsx,
-- WalletManager.jsx). Every real write (issue, collect, cancel, the
-- wallet_tx_id/cancel_wallet_tx_id linkage, cancel_ledger_id) already goes
-- through dedicated SECURITY DEFINER RPCs, which bypass grants entirely
-- since they run as the function owner. Without this, any user could
-- directly rewrite their own plate collection's total_paise/discount_paise/
-- extras_charged/plates_returned/status after the fact, or an issue's
-- plates_count/status, with zero trace and no corresponding wallet/ledger
-- movement. Revoking all direct write access outright.
REVOKE INSERT, UPDATE, DELETE ON public.extra_plate_collections FROM authenticated, anon;
REVOKE INSERT, UPDATE, DELETE ON public.extra_plate_issues FROM authenticated, anon;

-- ledger_entries: confirmed zero legitimate client INSERT/UPDATE/DELETE
-- anywhere in src (AccrueSalariesModal.jsx, EmployeeDetail.jsx,
-- SalaryLedger.jsx, PayVendor(Modal).jsx, Payments(Ledger).jsx,
-- VendorLedger.jsx, WalletManager.jsx, vendorPayment.jsx adapter -- every
-- single one is a .select). Every real write goes through
-- reverse_ledger_entry, fn_record_salary_payout, fn_merge_vendors, and the
-- other dedicated SECURITY DEFINER ledger-posting RPCs. Without this, any
-- user could directly insert/edit a correction-free debit or credit row
-- against any party, or edit amounts on an existing entry, with no
-- reversal trail and no wallet-side counterpart -- the single most
-- consequential gap in this whole sweep given ledger_entries is becoming
-- the system of record this app is meant to replace Tally with. Revoking
-- all direct write access outright.
REVOKE INSERT, UPDATE, DELETE ON public.ledger_entries FROM authenticated, anon;

NOTIFY pgrst, 'reload schema';
