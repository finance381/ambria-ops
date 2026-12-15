import { isPrivilegedRole, hasPerm } from './permissions'

function filterUserCategories(categories, profile) {
  var ids = profile?.category_ids || []
  if (!ids.length || isPrivilegedRole(profile)) return categories
  return categories.filter(function (c) { return ids.indexOf(c.id) !== -1 })
}

// Narrows a live inventory_items/catering_store_items name-search query
// (StoreRequisitionForm/StoreTransferForm's "Add Inventory", ExpenseForm/
// GVForm/ItemReceipts' Item Name picker, Requisitions.jsx's existing-item
// cart picker) to what this user is allowed to pick from -- without it,
// every user sees every department's items in these dropdowns and can add
// them to a requisition/expense by mistake (confirmed live: kitchen staff
// adding Decor's own items).
//
// Gated on the user's own 'inventory.items' scope chip (profile.dataScopes,
// same field Ledgers.jsx reads), NOT just on whether category_ids/
// sub_category_ids happen to be non-empty -- a cross-department store
// keeper/receiver/purchaser can hold inventory.items with scope 'all' (or
// no scope chip set at all, which fn_inventory_item_scope_visible also
// treats as unrestricted) while still carrying a leftover category_ids/
// sub_category_ids list from an unrelated past assignment; narrowing them
// here by that stale list would hide legitimate cross-department items and
// push them toward creating accidental duplicate catalog items instead.
//
// hasPerm must be checked against BOTH mobile_permissions and
// desktop_permissions, not just whichever surface's permsNew this component
// happens to be rendered under -- user_can() on the database side (which
// fn_inventory_item_scope_visible runs under) treats the permission as held
// if it's on EITHER surface, so a user granted inventory.items only on
// desktop must still be treated as unrestricted here when searching from a
// mobile screen, or they hit exactly the over-narrowing this guards against.
//
// Only 'own_sub_dept' (exactly the list fn_inventory_item_scope_visible
// itself matches against) and 'own' narrow here, same as "no inventory.items
// permission at all" (mirrors Inventory.jsx's own myCatIds fallback) --
// every OTHER scope value, known (e.g. 'all', 'own_expense_type' -- no cheap
// client-side equivalent, left to RLS) or not yet invented, is left
// unrestricted, matching fn_inventory_item_scope_visible's own fallback
// ("unknown scope: log-and-allow"). An admin/auditor is always unrestricted.
function scopeItemSearchQuery(query, profile) {
  if (isPrivilegedRole(profile)) return query
  var hasInvPerm = hasPerm(profile?.mobile_permissions, 'inventory.items') || hasPerm(profile?.desktop_permissions, 'inventory.items')
  var scope = (profile?.dataScopes && profile.dataScopes['inventory.items']) || null
  if (hasInvPerm && scope !== 'own_sub_dept' && scope !== 'own') return query
  var subIds = (profile?.sub_category_ids || []).map(Number).filter(function (n) { return !isNaN(n) })
  if (subIds.length > 0) return query.in('sub_category_id', subIds)
  var catIds = (profile?.category_ids || []).map(Number).filter(function (n) { return !isNaN(n) })
  if (catIds.length > 0) return query.in('category_id', catIds)
  return query
}

export { filterUserCategories, scopeItemSearchQuery }