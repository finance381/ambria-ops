// Shared permissions catalog + helpers.
// Consumed by Users.jsx (per-user perms), RoleTemplates.jsx (role defaults),
// and runtime perm hooks (useHasPerm, useDataScope).
//
// SCOPES:      'mobile' | 'desktop' | 'both' — which UI surface exposes the feature.
// DATA SCOPES: 'all' | 'own_dept' | 'own_venue' | 'own' — row-level filter,
//              enforced in RLS via public.user_scope(feature_key).

export var DEFAULT_ROLES = ['admin', 'auditor', 'sales', 'production', 'logistics']

// ---- Data scope options (used by editor chip dropdown) ----
export var DATA_SCOPE_OPTIONS = [
  { value: 'all',       label: 'All',       icon: 'ti-world',    note: 'No restriction' },
  { value: 'own_dept',  label: 'My dept',   icon: 'ti-building', note: 'profiles.department_ids' },
  { value: 'own_venue', label: 'My venue',  icon: 'ti-home',     note: 'profiles.default_venue_id' },
  { value: 'own',       label: 'Mine only', icon: 'ti-user',     note: 'created_by = auth.uid()' },
]

// Finance dataScope rows (Expenses, Payments, Salary Payouts, Cost Transfers,
// Ledgers) use this set instead — venue-based scoping doesn't fit finance
// rows the way sub-department/expense-type restriction does, and those
// restriction lists already exist on profiles (edited in Users.jsx > Expense tab).
export var FINANCE_SCOPE_OPTIONS = [
  { value: 'all',            label: 'All',            icon: 'ti-world',    note: 'No restriction' },
  { value: 'own',            label: 'Mine',           icon: 'ti-user',     note: 'created_by = auth.uid()' },
  { value: 'own_sub_dept',   label: 'Sub-Dept',       icon: 'ti-sitemap',  note: 'profiles.sub_department_ids' },
  { value: 'own_expense_type', label: 'Expense Type', icon: 'ti-tag',      note: 'profiles.expense_type_ids' },
]

// Inventory's own "View & Edit" row — same own_sub_dept/own_expense_type
// values and profile fields Finance already reads, just relabelled for
// this surface and matched against an item's own category chain
// (category -> sub_department, category -> ... -> expense type) instead
// of an expense's own allocation/type. Also what the expense form's Item
// Name picker reads — it queries inventory_items/catering_store_items
// directly, so the same RLS scope narrows that dropdown for free.
export var INVENTORY_SCOPE_OPTIONS = [
  { value: 'all',              label: 'All',           icon: 'ti-world',   note: 'No restriction' },
  { value: 'own',              label: 'Mine',          icon: 'ti-user',    note: 'created_by = auth.uid()' },
  { value: 'own_sub_dept',     label: 'Inventory Sub', icon: 'ti-sitemap', note: 'profiles.sub_category_ids (Assigned Sub-categories), matched directly on the item\'s own sub-category — the finest-grained assignment available' },
  { value: 'own_expense_type', label: 'Expense Type',  icon: 'ti-tag',     note: 'profiles.expense_type_ids, matched via the item\'s category' },
]

// ---- Nested feature catalog (mirrors Shell.jsx + AdminShell.jsx UI) ----
// Node fields:
//   key        — new namespaced identifier (finance.wallet, finance.ledgers.expense)
//   label      — human display name
//   scope      — 'mobile' | 'desktop' | 'both'
//   dataScope? — true if this feature supports row-level scoping
//   children?  — nested toggles (e.g. individual ledgers under Ledgers)
//   optional?  — sub-actions (approve, delete) rendered as extra toggles under the row
//   note?      — small helper text under the toggle row

export var PERM_GROUPS = [
  { group: 'Personal', icon: '🪪', scope: 'both', children: [
    { key: 'personal.profile', label: 'My Profile', scope: 'both' },
  ]},
  { group: 'Inventory', icon: '📦', scope: 'both', children: [
    { key: 'inventory.add',        label: 'Add Items',         scope: 'both' },
    { key: 'inventory.items',      label: 'View & Edit',       scope: 'both', dataScope: true, scopeOptions: INVENTORY_SCOPE_OPTIONS,
      note: 'This scope also narrows the Item Name picker in the expense form (it queries inventory_items/catering_store_items directly) — not just the Inventory module itself.',
      optional: [{ key: 'inventory.items.delete', label: 'Delete items' }] },
    { key: 'inventory.production', label: 'Production Orders', scope: 'both', dataScope: true },
    { key: 'inventory.boxes',      label: 'Boxes',             scope: 'both' },
    { key: 'inventory.challans',   label: 'Challans',          scope: 'both' },
    { key: 'inventory.receive',    label: 'Receiving',         scope: 'both' },
  ]},
  { group: 'Review', icon: '✅', scope: 'both', children: [
    { key: 'review.inventory',       label: 'Inventory Review',       scope: 'both',
      note: 'No longer used for Inventory (that\'s dept-head-only now — see review.dept.approve) — still gates the Reviews tab for admins/auditors on domains that keep an admin tier, and Inventory Review comment history visibility.' },
    { key: 'review.dept.approve',    label: 'Department Head (Dept-tier Approve)', scope: 'both',
      note: 'Cross-module: in Inventory, this IS the approval — there is no admin tier any more. Requires role = "dept. head" AND the item\'s category in Assigned Categories (below); a category with no dept head assigned auto-approves (no fallback approver). In Expenses, unlocks the "Dept" tab to review their department\'s submissions. Which categories/departments apply comes from Assigned Categories / Event Departments below, not this toggle.' },
    { key: 'review.item_receipts',   label: 'Item Receipts Review',   scope: 'both' },
    { key: 'review.expenses',        label: 'Expenses Review',        scope: 'both',
      note: 'Read-only audit — anyone with Finance → Expenses can also raise a concern on their own view' },
    { key: 'review.requisitions',    label: 'Requisitions Review',    scope: 'both' },
    { key: 'review.vendor_payments', label: 'Vendor Payments Review', scope: 'both',
      note: 'Read-only audit — anyone with Finance → Payments can also raise a concern on their own view' },
    { key: 'review.masters', label: 'Category/Sub-category Review', scope: 'both',
      note: 'Approve/reject new category and sub-category name submissions — reject permanently deletes the pending entry, matching the old Pending Review screen' },
    { key: 'review.bulk',    label: 'Bulk Approve/Reject', scope: 'both',
      note: 'Gates the multi-select bulk action bar within a single domain' },
    { key: 'review.reopen',  label: 'Reopen Reviewed Items', scope: 'both' },
    { key: 'review.history', label: 'Review History', scope: 'both' },
  ]},
  { group: 'Events', icon: '📅', scope: 'both', children: [
    { key: 'events.list',                label: 'Events',                 scope: 'both', dataScope: true,
      optional: [
        { key: 'events.list.setup_teardown', label: 'Set setup/teardown days' },
        { key: 'events.list.create_tentative', label: 'Create tentative events' },
        { key: 'events.list.merge', label: 'Merge tentative events into LMS events' },
        { key: 'events.list.addon', label: 'Add Function Add-on',
          note: 'A simple line-item charge (name/qty/rate/amount) tagged to one function — adds to that contract\'s collection needed in Contracts. Also lets you edit/remove one.' },
      ] },
    { key: 'events.extra_plate_collect', label: 'Extra Plate Collection', scope: 'both', dataScope: true,
      note: 'F&B floor staff collecting extra plate revenue on event day' },
    { key: 'events.contracts',           label: 'Contracts',              scope: 'both',
      note: 'The raw per-contract list (balances, pax, venue rental/decor/entertainment breakdown) — separate from events.list so it can be restricted on its own' },
    { key: 'events.sync_issues',         label: 'Sync Issues',            scope: 'desktop',
      note: 'LMS contracts the sync job had to auto-cancel because LMS\'s own list stopped returning them — a known LMS-side gap, not something our sync can fix on its own' },
    { key: 'events.quote',               label: 'Quote Calculator',       scope: 'both' },
    { key: 'events.ratecard',            label: 'Rate Card Editor',       scope: 'both' },
  ]},
  { group: 'Procurement', icon: '🛒', scope: 'both', children: [
    { key: 'procurement.requisitions',   label: 'Requisitions',    scope: 'both', dataScope: true,
      optional: [
        { key: 'procurement.requisitions.dept_approve',  label: 'Dept-tier approve' },
        { key: 'procurement.requisitions.admin_approve', label: 'Admin-tier approve' },
      ]},
    { key: 'procurement.store_transfers', label: 'Store Transfer', scope: 'both',
      note: 'One venue store requests stock items from another; fulfilling moves the venue allocation and posts a credit to the sending venue and a debit to the receiving venue in the Expense Ledger, at the last purchase rate.',
      optional: [
        { key: 'procurement.store_transfers.fulfil',  label: 'Fulfil / reject requests' },
        { key: 'procurement.store_transfers.reverse', label: 'Reverse fulfilled transfers' },
      ]},
    { key: 'procurement.ordering_sheets', label: 'Ordering Sheets', scope: 'both',
      note: 'Splits a KIT-Purchase expense\'s items across the kitchen\'s serving sections for a function, before converting them into a Store Requisition.',
      optional: [
        { key: 'procurement.ordering_sheets.manage', label: 'Edit/delete another user\'s sheets' },
      ]},
    { key: 'procurement.purchase_orders', label: 'Purchase Orders', scope: 'both', dataScope: true },
    { key: 'procurement.vendors',         label: 'Vendors Master',  scope: 'both' },
    { key: 'procurement.vendors.quick_create', label: 'Quick-add Vendor', scope: 'both',
      note: 'Lets someone create a bare-name vendor stub on the fly — from the expense form\'s vendor field, or from Finance → Pay Vendor — without needing full Vendors Master access. The stub is marked "incomplete" until someone fills in GST/bank/categories later.' },
  ]},
  { group: 'Projects', icon: '🏗️', scope: 'both', children: [
    { key: 'projects.view',         label: 'Projects',            scope: 'both', dataScope: true },
    { key: 'projects.create',       label: 'Create Projects',     scope: 'both' },
    { key: 'projects.edit',         label: 'Edit Projects',       scope: 'both', dataScope: true },
    { key: 'projects.approve',      label: 'Approve Projects',    scope: 'both',
      note: 'Gates moving a project from Pending to Approved' },
    { key: 'projects.ledger.view',  label: 'Project Ledger',      scope: 'both', dataScope: true },
    { key: 'projects.ledger.write', label: 'Post Ledger Entries', scope: 'both' },
    { key: 'projects.delete',       label: 'Delete Projects',     scope: 'both',
      note: 'Admin-only in practice — enforced at the database level regardless of this toggle' },
  ]},
  { group: 'Finance', icon: '💰', scope: 'both', children: [
    { key: 'finance.wallet',         label: 'Wallet',         scope: 'both',
      optional: [
        { key: 'finance.wallet.admin', label: 'Manage all wallets (cross-user)' },
        { key: 'finance.wallet.mark_checked', label: 'Mark entries as checked',
          note: 'Also applies to vendor/salary ledger entries (Vendor Ledger, Salary Ledger, Payments), not just Wallet' },
        { key: 'finance.wallet.mark_checked2', label: 'Mark entries as checked (2nd check)',
          note: 'A second, independent checked-mark — Transfer and Vendor Payment entries only — for a separate reviewer from whoever does the first check' },
        { key: 'finance.wallet.mark_entered', label: 'Mark entries as entered in Tally',
          note: 'A separate mark from Checked, same surfaces — for bookkeeping entry into Tally rather than finance review' },
        { key: 'finance.wallet.cancel_transfer', label: 'Cancel/reject transfers',
          note: 'Admins can always do this regardless of this toggle; this grants it to a non-admin without full wallet admin access' },
        { key: 'finance.wallet.mark_matched', label: 'Mark wallet as reconciled',
          note: 'Adds a "Wallet Matched" checkpoint row into a wallet\'s transaction history — a visual marker only, no money moves. Can also remove a marker they added themselves.' },
        { key: 'finance.wallet.restro_collection', label: 'Restro Collection',
          note: 'Collect cash/card/UPI/Zomato/Swiggy payments for Restro Cafe Palam or Cafe Janakpuri. Admins/auditors always have this regardless of this toggle.' },
        { key: 'finance.wallet.manage_lock', label: 'Manage wallet PIN locks',
          note: 'Can lock any wallet behind a PIN, change or remove that lock, and re-view a PIN later if forgotten — and can always view a locked wallet without entering its PIN.' },
      ] },
    { key: 'finance.view_costs',     label: 'View Item Costs', scope: 'both',
      note: 'See ₹ rates on inventory items across the app' },
    { key: 'finance.expenses',       label: 'Expenses',       scope: 'both', dataScope: true, scopeOptions: FINANCE_SCOPE_OPTIONS,
      optional: [
        { key: 'finance.expenses.approve', label: 'Approve/reject expenses' },
        { key: 'finance.gv',               label: 'Raise/reverse JVs (General Vouchers)' },
      ]},
    { key: 'finance.decor_var_cost', label: 'Decor Var Cost', scope: 'both',
      note: "The decor team's per-function cost sheets",
      optional: [
        { key: 'finance.decor_var_cost.approve', label: "See everyone's sheets, change any draft, delete submitted ones" },
      ]},
    { key: 'finance.payments',       label: 'Payments',       scope: 'both', dataScope: true, scopeOptions: FINANCE_SCOPE_OPTIONS },
    { key: 'finance.salary_payouts', label: 'Salary Payouts', scope: 'both', dataScope: true, scopeOptions: FINANCE_SCOPE_OPTIONS,
      note: 'Also grant "See salaries" in HR → Employees' },
    { key: 'finance.cost_transfers', label: 'Cost Transfers', scope: 'both', dataScope: true, scopeOptions: FINANCE_SCOPE_OPTIONS },
    { key: 'finance.pay_vendor',     label: 'Pay Vendor',     scope: 'both',
      note: 'Quick-pay shortcut — search any active vendor and pay them directly, without opening the full Vendor Ledger. Same balances and the same Pay Vendor action as Vendor Ledger\'s own detail view; grant Vendor Ledger too if they also need the full ledger/history.' },
    { key: 'finance.ledgers',        label: 'Ledgers',        scope: 'both', children: [
      { key: 'finance.ledgers.expense',       label: 'Expense Ledger',       scope: 'both', dataScope: true, scopeOptions: FINANCE_SCOPE_OPTIONS },
      { key: 'finance.ledgers.event',         label: 'Event Ledger',         scope: 'both', dataScope: true, scopeOptions: FINANCE_SCOPE_OPTIONS },
      { key: 'finance.ledgers.vendor',        label: 'Vendor Ledger',        scope: 'both', dataScope: true, scopeOptions: FINANCE_SCOPE_OPTIONS },
      { key: 'finance.ledgers.salary',        label: 'Salary Ledger',        scope: 'both', dataScope: true, scopeOptions: FINANCE_SCOPE_OPTIONS },
      { key: 'finance.ledgers.inventory',     label: 'Inventory Ledger',     scope: 'both', dataScope: true, scopeOptions: FINANCE_SCOPE_OPTIONS },
      { key: 'finance.ledgers.cost_transfer', label: 'Cost Transfer Ledger', scope: 'both', dataScope: true, scopeOptions: FINANCE_SCOPE_OPTIONS },
      { key: 'finance.ledgers.gv',            label: 'JV Log',               scope: 'both', dataScope: true, scopeOptions: FINANCE_SCOPE_OPTIONS },
    ]},
  ]},
  { group: 'API Marketing', icon: '📣', scope: 'both', children: [
    { key: 'broadcast.templates.view', label: 'Templates', scope: 'both',
      optional: [
        { key: 'broadcast.templates.edit',   label: 'Create/edit templates' },
        { key: 'broadcast.templates.submit', label: 'Submit to Meta for approval' },
      ]},
    { key: 'broadcast.contacts.view', label: 'Contacts', scope: 'both',
      optional: [
        { key: 'broadcast.contacts.edit',    label: 'Edit contacts' },
        { key: 'broadcast.contacts.import',  label: 'Import (CSV / LMS pull)' },
        { key: 'broadcast.contacts.opt_out', label: 'Manually opt out a contact' },
      ]},
    { key: 'broadcast.campaigns.view', label: 'Campaigns', scope: 'both',
      optional: [
        { key: 'broadcast.campaigns.create', label: 'Create/edit campaigns' },
        { key: 'broadcast.campaigns.send',   label: 'Send campaigns' },
        { key: 'broadcast.campaigns.cancel', label: 'Cancel scheduled campaigns' },
      ]},
    { key: 'broadcast.inbox.view', label: 'Inbox', scope: 'both',
      note: 'Single-user inbox in v1 — this perm exists for a future multi-user rollout',
      optional: [{ key: 'broadcast.inbox.reply', label: 'Reply in inbox' }] },
    { key: 'broadcast.quicksend', label: 'Sales Quick Send', scope: 'both',
      note: 'Send only sales_approved templates from QuoteCalc/Events/Contracts — no other API Marketing access implied' },
    { key: 'broadcast.analytics.view', label: 'Analytics', scope: 'both' },
    { key: 'broadcast.settings', label: 'Settings', scope: 'desktop',
      note: 'WABA config, frequency cap, send window — admin-only in practice' },
    { key: 'broadcast.automations.view', label: 'Automations', scope: 'desktop',
      note: 'Deferred — schema scaffolded (wa_automation_rules), no consumer yet',
      optional: [{ key: 'broadcast.automations.edit', label: 'Edit automation rules' }] },
  ]},
  { group: 'HR', icon: '👔', scope: 'both', children: [
    { key: 'hr.employees', label: 'Employees', scope: 'both', dataScope: true,
      optional: [{ key: 'hr.employees.salary_view', label: 'See salaries' }] },
    { key: 'hr.casual_roster', label: 'Casual Roster', scope: 'desktop',
      note: 'Department/sub-department/rate master for casual labor — grantable without the rest of Manage Masters' },
  ]},
  // Every data-report export in the system (Excel/CSV/PDF downloads of lists
  // and ledgers) gets its own dedicated, independently-grantable key here,
  // separate from whatever screen permission already controls reaching that
  // report. Deliberately flat, not nested by module — a parent node with its
  // own `children` also carries its own live toggle (see PermMatrix.jsx), so
  // nesting would need dummy group keys whose own on/off would look like it
  // gates its children without actually doing anything. Guest-facing
  // collection receipt PDFs and browser print buttons are deliberately left
  // out — those are receipts/printing, not data reports, and gating them
  // risks disrupting event-day collection if a permission lapses mid-event.
  { group: 'Exports', icon: '📤', scope: 'both', children: [
    { key: 'events.contracts.export_details', label: 'Events · Contract Details', scope: 'both',
      note: 'Download the full per-contract spreadsheet (deal breakdown, balances, plates) for every contract matching the active filters' },
    { key: 'events.contracts.export_addons', label: 'Events · Add-on List', scope: 'both',
      note: 'Download the Decor/Entertainment add-on spreadsheet' },
    { key: 'exports.contract_statement', label: 'Events · Contract Statement (PDF)', scope: 'both' },
    { key: 'exports.event_ledger', label: 'Events · Event Ledger', scope: 'both',
      note: 'Also covers the Show financials panel inside Events and Contracts' },
    { key: 'exports.extra_plates', label: 'Events · Extra Plate Collection', scope: 'both' },
    { key: 'exports.rate_card_calendar', label: 'Sales · Rate Card Season Calendar', scope: 'both' },
    { key: 'exports.wallet', label: 'Finance · Wallet', scope: 'both' },
    { key: 'exports.expenses_all', label: 'Finance · All / Dept Expenses', scope: 'both' },
    { key: 'exports.expenses_mine', label: 'Finance · My Expenses', scope: 'both' },
    { key: 'exports.expense_ledger', label: 'Finance · Expense Ledger', scope: 'both' },
    { key: 'exports.vendor_ledger', label: 'Finance · Vendor Ledger', scope: 'both' },
    { key: 'exports.inventory_ledger', label: 'Finance · Inventory Ledger', scope: 'both' },
    { key: 'exports.payments', label: 'Finance · Cash & Bank', scope: 'both' },
    { key: 'exports.jv_log', label: 'Finance · JV Log', scope: 'desktop' },
    { key: 'exports.decor_var_cost', label: 'Finance · Decor Var Cost', scope: 'both' },
    { key: 'exports.salary_register', label: 'HR · Salary Register (all employees)', scope: 'both',
      note: 'Every employee, regardless of the viewer\'s own data scope' },
    { key: 'exports.salary_statement', label: 'HR · Salary Statement (one employee)', scope: 'both' },
    { key: 'exports.requisition_report', label: 'Procurement · Store Requisition Report', scope: 'both' },
    { key: 'exports.ordering_sheet', label: 'Procurement · Ordering Sheet', scope: 'both' },
    { key: 'exports.purchase_receiving', label: 'Procurement · Receiving List', scope: 'both' },
    { key: 'exports.po_documents', label: 'Procurement · PO PDFs (PO / Comparison / Receiving)', scope: 'both' },
    { key: 'exports.vendors', label: 'Procurement · Vendors Master', scope: 'both',
      note: 'Includes GST, PAN and bank details for every vendor' },
    { key: 'exports.inventory_items', label: 'Inventory · Items', scope: 'desktop',
      note: 'The CSV is also the starting file for bulk update by import' },
    { key: 'exports.challan', label: 'Inventory · Challan (PDF)', scope: 'both' },
    { key: 'exports.users', label: 'Admin · Users List', scope: 'desktop' },
    { key: 'exports.categories', label: 'Admin · Categories Master', scope: 'desktop' },
  ]},
  { group: 'Admin', icon: '⚙️', scope: 'both', children: [
    { key: 'admin.dashboard', label: 'Admin Panel',        scope: 'both' },
    { key: 'admin.overview',  label: 'Overview Dashboard', scope: 'desktop' },
    { key: 'admin.analytics', label: 'Analytics',          scope: 'desktop' },
    { key: 'admin.masters',   label: 'Manage Masters',     scope: 'desktop' },
    { key: 'admin.users',     label: 'Manage Users',       scope: 'desktop' },
  ]},
]

// ---- Helpers ----

// True for the two roles that bypass per-row/category/vendor gating everywhere.
export function isPrivilegedRole(profile) {
  return !!profile && (profile.role === 'admin' || profile.role === 'auditor')
}

// Normalize a raw perms array into a deduped list. Runtime callers use this
// before membership checks.
export function normalizePerms(perms) {
  if (!Array.isArray(perms)) return []
  var out = []
  perms.forEach(function (k) {
    if (out.indexOf(k) === -1) out.push(k)
  })
  return out
}

// Check a permission key against a scoped perms array. Callers pass the
// surface-specific array (mobile_permissions on Shell, desktop_permissions on AdminShell).
export function hasPerm(scopedPerms, key) {
  if (!Array.isArray(scopedPerms)) return false
  var normalized = normalizePerms(scopedPerms)
  return normalized.indexOf(key) !== -1
}

// Count distinct feature rows fully on in a scoped perms array. Counts
// top-level children + their grandchildren; skips optional sub-toggles.
export function countActiveFeatures(scopedPerms) {
  if (!Array.isArray(scopedPerms)) return 0
  var normalized = normalizePerms(scopedPerms)
  var n = 0
  PERM_GROUPS.forEach(function (g) {
    ;(g.children || []).forEach(function (c) {
      if (c.key && normalized.indexOf(c.key) !== -1) n += 1
      ;(c.children || []).forEach(function (gc) {
        if (gc.key && normalized.indexOf(gc.key) !== -1) n += 1
      })
    })
  })
  return n
}