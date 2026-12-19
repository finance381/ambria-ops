// Shared between Store Requisition (StoreRequisitionForm.jsx) and Ordering
// Sheet (src/modules/ordering) so the two screens' kitchen-section lists
// can't drift apart.

// The kitchen's 9-value picklist -- only shown on a Store Requisition dept
// row scoped to Catering -> Kitchen (see StoreRequisitionForm.jsx's
// isKitchenRow). Relocated here unchanged.
export var KITCHEN_SECTIONS = ['Indian', 'Chinese', 'Chaat', 'Tandoor', 'Conti', 'Halwai', 'Staff Food', 'KST', 'Bakery']

export var KITCHEN_DEPT = 'Catering'

// An Ordering Sheet's own 7-way split. Six of these feed a Store
// Requisition dept row scoped to Catering -> Kitchen, tagged with the same
// `section` value KITCHEN_SECTIONS above already uses (Halwai's label reads
// "Sweet (Halwai)" since that's what the kitchen itself calls it, but the
// stored value stays "Halwai" so it lines up with the existing Store
// Requisition section exactly). F&B is the odd one out -- it routes to
// Catering -> Beverages instead, with no kitchen section tag at all, same
// as Fnbapp's own Beverages station sync (00169_fnb_beverages_subdepartment.sql).
export var ORDERING_SECTIONS = [
  { key: 'Chinese', label: 'Chinese', subDepartment: 'Kitchen', kitchenSection: 'Chinese' },
  { key: 'Conti', label: 'Conti', subDepartment: 'Kitchen', kitchenSection: 'Conti' },
  { key: 'Indian', label: 'Indian', subDepartment: 'Kitchen', kitchenSection: 'Indian' },
  { key: 'Tandoor', label: 'Tandoor', subDepartment: 'Kitchen', kitchenSection: 'Tandoor' },
  { key: 'Halwai', label: 'Sweet (Halwai)', subDepartment: 'Kitchen', kitchenSection: 'Halwai' },
  { key: 'Chaat', label: 'Chaat', subDepartment: 'Kitchen', kitchenSection: 'Chaat' },
  { key: 'F&B', label: 'F&B', subDepartment: 'Beverages', kitchenSection: null },
]

// Shared by OrderingSheetForm.jsx and OrderingSheetDetail.jsx (previously
// two independent copies that quietly disagreed -- the Form tested
// "unresolved" with !l.item_source while the Detail tested !l.item_id).
// item_id is the real "resolved to a catalog item" signal; item_source can
// be set (and even default to 'inventory', see migration 00324's derive
// function) on a line that still has no item_id at all.
export function isUnresolvedOrderingLine(l) { return !l.item_id }

// Float math on allowed-fractional quantities (0.1 + 0.2, etc.) produces
// noise like 5.551115123125783e-17 -- round away anything finer than three
// decimal places before comparing or displaying an allocated/left total.
export function roundQty(n) { return Math.round((Number(n) || 0) * 1000) / 1000 }
