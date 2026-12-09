-- MEDIUM #6: purchase_order_items can be updated directly by any authenticated
-- user holding 'inventory.receive' (poi_receive) or admin/auditor/assigned_to
-- (poi_update) via plain REST, bypassing record_po_purchase entirely. That RPC
-- is the only legitimate path to status='purchased' (atomic: PO item update +
-- wallet debit + expense + allocations). A direct client UPDATE setting
-- status='purchased' + actual_cost_paise=<anything> would still fire the
-- unconditional auto_expense_from_purchase_trg trigger (BEFORE UPDATE, no WHEN
-- clause) and create a real expenses row for an attacker-chosen amount, with
-- NO corresponding wallet debit ever happening (wallet_self_debit is called
-- explicitly by record_po_purchase itself, not from inside the trigger) — an
-- invisible, untracked, orphaned expense.
--
-- Every current legitimate direct client write to this table (vendor-info
-- edits, status -> 'cancelled'/'pending_return'/'received') never sets
-- status to 'purchased', so blocking that one transition at the RLS layer
-- is safe: it only closes the exploit path, not any real workflow.
alter policy poi_receive on public.purchase_order_items
  using (user_can('inventory.receive'::text))
  with check (status is distinct from 'purchased');

alter policy poi_update on public.purchase_order_items
  using (
    exists (
      select 1 from purchase_orders
      where purchase_orders.id = purchase_order_items.po_id
        and (
          user_role() = any (array['admin'::text, 'auditor'::text])
          or purchase_orders.assigned_to = auth.uid()
        )
    )
  )
  with check (status is distinct from 'purchased');

-- Defense in depth: these columns are never legitimately written by a direct
-- client update anywhere in the app (record_po_purchase/record_po_return set
-- them as the SECURITY DEFINER function owner, which bypasses grants). Note
-- actual_qty and status are intentionally NOT revoked here — receiveExistingItem
-- and receiveNewDone legitimately write actual_qty while transitioning
-- status to 'received' (guarded by the WITH CHECK above, not a column revoke).
revoke update (actual_cost_paise, purchased_by, purchased_at, receipt_path)
  on public.purchase_order_items from authenticated, anon;
