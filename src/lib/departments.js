import { supabase } from './supabase'

// Departments offered in any "pick a department" dropdown or filter in the
// app -- active ones, excluding anything marked hide_from_lists (an
// internal-only bucket like Inventory Master, which still exists and is
// still used by admin master-data screens such as Categories, Expense Type
// Master, Inventory Items, and permission/data-scope editors -- just never
// offered as a everyday pick here). A screen resolving the name of a
// department an existing record already points at (an expense's own
// allocation, a ledger entry) should keep reading 'departments' directly --
// this is only for the list a person chooses FROM.
//
// New pickers should call this instead of querying 'departments' inline, so
// a hidden department can't silently reappear by someone forgetting the
// filter the way the Other Income collect form (WalletManager.jsx) did.
export function fetchPickableDepartments() {
  return supabase.from('departments').select('id, name').eq('active', true).eq('hide_from_lists', false).order('name')
}
