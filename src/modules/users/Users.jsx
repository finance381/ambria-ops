import SmartSelect from '../../components/ui/SmartSelect'
import { useState, useEffect, useRef } from 'react'
import { supabase } from '../../lib/supabase'
import Modal from '../../components/ui/Modal'
import { logActivity } from '../../lib/logger'
import { prepUpload } from '../../lib/uploadHelper'
import { DEFAULT_ROLES, hasPerm } from '../../lib/permissions'
import { useReferenceData } from '../../lib/referenceData.jsx'
import PermMatrix from '../../components/PermMatrix'
import { generateUsersListPdf } from '../../lib/pdf'
import { appConfirm } from '../../components/ui/AppDialog'

function Users({ profile }) {
  var [users, setUsers] = useState([])
  var [loading, setLoading] = useState(true)
  var [search, setSearch] = useState('')
  var [statusFilter, setStatusFilter] = useState('all')
  var [exportingPdf, setExportingPdf] = useState(false)
  var [saving, setSaving] = useState(false)
  var [error, setError] = useState('')

  // Only Rajnish (or whoever else is granted this) can set/change/reveal/
  // remove a wallet PIN lock -- see migration 00296. Every actual read/write
  // of the PIN itself goes through an RPC gated on this same permission
  // server-side too, so this is just what decides whether the tab shows up.
  var canManageWalletLock = hasPerm(profile?.permsNew, 'finance.wallet.manage_lock')
  var walletLockReqRef = useRef(0)
  var [editWalletId, setEditWalletId] = useState(null)
  var [editWalletLocked, setEditWalletLocked] = useState(false)
  var [editPinInput, setEditPinInput] = useState('')
  var [editPinRevealed, setEditPinRevealed] = useState(null)
  var [editPinBusy, setEditPinBusy] = useState(false)
  var [editPinMsg, setEditPinMsg] = useState('')

  // Edit user state
  var [editUser, setEditUser] = useState(null)
  var [editRole, setEditRole] = useState('')
  var [editAuditeeIds, setEditAuditeeIds] = useState([])
  var [originalAuditeeIds, setOriginalAuditeeIds] = useState([])
  var [auditeeSearch, setAuditeeSearch] = useState('')
  var [editPhone, setEditPhone] = useState('')
  var [editValue, setEditValue] = useState({ mobile: [], desktop: [], scopes: {} })
  var [editVenueIds, setEditVenueIds] = useState([])
  var [editActive, setEditActive] = useState(true)
  var [editCatIds, setEditCatIds] = useState([])
  var [editSubCatIds, setEditSubCatIds] = useState([])
  var [editExpenseTypeIds, setEditExpenseTypeIds] = useState([])
  var [editExpenseSubTypeIds, setEditExpenseSubTypeIds] = useState([])
  // Reviews module — per-domain tag filters for review.* permissions (separate from the
  // generic data_scopes/editValue.scopes chip mechanism; see profiles.review_scopes).
  // departments holds NAME strings (requisitions.department is free text, not an FK) —
  // every other key here holds integer ids.
  var [editReviewScopes, setEditReviewScopes] = useState({ expense_types: [], categories: [], departments: [], vendor_ids: [] })
  var [reviewExpTypeSearch, setReviewExpTypeSearch] = useState('')
  var [reviewVendorSearch, setReviewVendorSearch] = useState('')

  // Employee link
  var [editEmployeeId, setEditEmployeeId] = useState('')
  var [originalEmployeeId, setOriginalEmployeeId] = useState('')

  // Sidebar nav + per-list search filters
  var [activePanel, setActivePanel] = useState('identity')
  var [expTypeSearch, setExpTypeSearch] = useState('')
  var [expSubTypeSearch, setExpSubTypeSearch] = useState('')
  var [catFilter, setCatFilter] = useState('')
  var [subCatFilter, setSubCatFilter] = useState('')
  var [deleteConfirm, setDeleteConfirm] = useState(null)
  var [editEmail, setEditEmail] = useState('')
  var [editSignaturePath, setEditSignaturePath] = useState('')
  var [editSignatureUrl, setEditSignatureUrl] = useState('')
  var [sigUploading, setSigUploading] = useState(false)
  var [sigError, setSigError] = useState('')

  // Add user state
  var [addOpen, setAddOpen] = useState(false)
  var [addName, setAddName] = useState('')
  var [addRole, setAddRole] = useState('logistics')
  var [addEmail, setAddEmail] = useState('')
  var [pendingUsers, setPendingUsers] = useState([])

  // Lookups
  var [categories, setCategories] = useState([])
  var [subCategories, setSubCategories] = useState([])
  var [subDepartments, setSubDepartments] = useState([])
  var [editSubDeptIds, setEditSubDeptIds] = useState([])
  var [editEventDeptIds, setEditEventDeptIds] = useState([])
  var [departments, setDepartments] = useState([])
  var [vendors, setVendors] = useState([])
  var [roles, setRoles] = useState(DEFAULT_ROLES)
  var [roleSearch, setRoleSearch] = useState('')
  var [roleDropOpen, setRoleDropOpen] = useState(false)

  // Role → default permissions template (from public.role_defaults)
  var [roleDefaultsMap, setRoleDefaultsMap] = useState({})

  // Shared master-data cache — venues/expense types/sub-types/employees are
  // fetched once app-wide instead of re-queried per screen.
  var refData = useReferenceData()
  var venues = refData.venues.filter(function (v) { return v.active })
  var expenseTypes = refData.expenseTypes.filter(function (t) { return t.active })
  var expenseSubTypes = refData.expenseSubTypes.filter(function (t) { return t.active })
  var employees = refData.employees.filter(function (e) { return ['active', 'probation', 'on_leave'].indexOf(e.status) !== -1 })

  useEffect(function () { loadUsers(); loadLookups() }, [])

  async function loadUsers() {
    var [profRes, pendRes] = await Promise.all([
      supabase.from('profiles').select('*').order('name'),
      supabase.from('approved_emails').select('*').order('name'),
    ])
    var data = profRes.data || []
    setUsers(data || [])
    var customRoles = (data || []).map(function (u) { return u.role }).filter(function (r) {
      return r && !DEFAULT_ROLES.includes(r)
    })
    if (customRoles.length > 0) {
      setRoles(function (prev) {
        var merged = [...prev]
        customRoles.forEach(function (r) { if (!merged.includes(r)) merged.push(r) })
        return merged
      })
    }
    setPendingUsers((pendRes.data || []).map(function (p) {
      return {
        id: '__pending__' + p.email,
        _source: 'approved',
        _email_key: p.email,
        name: p.name || '',
        email: p.email,
        phone: p.phone || '',
        role: p.role || 'logistics',
        category_ids: p.category_ids || [],
        sub_category_ids: p.sub_category_ids || [],
        sub_department_ids: p.sub_department_ids || [],
        event_dept_ids: p.event_dept_ids || [],
        expense_type_ids: p.expense_type_ids || [],
        expense_sub_type_ids: p.expense_sub_type_ids || [],
        venue_ids: p.venue_ids || [],
        mobile_permissions: p.mobile_permissions || [],
        desktop_permissions: p.desktop_permissions || [],
        data_scopes: p.data_scopes || {},
        review_scopes: p.review_scopes || {},
        active: null,
      }
    }))
    setLoading(false)
  }

  async function loadLookups() {
    var [catRes, subCatRes, subDeptRes, deptRes, rdRes, vendorRes] = await Promise.all([
      supabase.from('categories').select('id, name, sub_department_id').order('name'),
      supabase.from('sub_categories').select('id, name, category_id').order('name'),
      supabase.from('sub_departments').select('id, name, department_id, active').order('name'),
      supabase.from('departments').select('id, name').eq('active', true).order('name'),
      supabase.from('role_defaults').select('role, mobile_permissions, desktop_permissions, data_scopes'),
      supabase.from('vendors').select('id, name').eq('active', true).order('name'),
    ])
    setCategories(catRes.data || [])
    setSubCategories(subCatRes.data || [])
    setSubDepartments(subDeptRes.data || [])
    setDepartments(deptRes.data || [])
    setVendors(vendorRes.data || [])
    var rdMap = {}
    ;(rdRes.data || []).forEach(function (r) {
      rdMap[r.role] = {
        mobile: r.mobile_permissions || [],
        desktop: r.desktop_permissions || [],
        scopes: r.data_scopes || {},
      }
    })
    setRoleDefaultsMap(rdMap)
  }

  // ═══ EDIT USER ═══
  function openEdit(user) {
    // Resolve linked employee (only signed-in profiles can be linked)
    if (user._source === 'approved') {
      setEditEmployeeId('')
      setOriginalEmployeeId('')
    } else {
      var linked = employees.find(function (e) { return e.profile_id === user.id })
      var eid = linked ? linked.id : ''
      setEditEmployeeId(eid)
      setOriginalEmployeeId(eid)
    }
    setEditUser(user)
    setEditRole(user.role)
    setAuditeeSearch('')
    if (user._source !== 'approved' && user.role === 'auditor') {
      supabase.from('auditor_scopes').select('auditee_id').eq('auditor_id', user.id).then(function (r) {
        var ids = (r.data || []).map(function (row) { return row.auditee_id })
        setEditAuditeeIds(ids); setOriginalAuditeeIds(ids)
      })
    } else {
      setEditAuditeeIds([]); setOriginalAuditeeIds([])
    }
    setEditPhone(user.phone || '')
    setEditValue({
      mobile: user.mobile_permissions || [],
      desktop: user.desktop_permissions || [],
      scopes: user.data_scopes || {},
    })
    setEditVenueIds(user.venue_ids || [])
    setEditActive(user.active)
    setEditCatIds(user.category_ids || [])
    setEditSubCatIds(user.sub_category_ids || [])
    setEditSubDeptIds(user.sub_department_ids || [])
    setEditEventDeptIds(user.event_dept_ids || [])
    setEditExpenseTypeIds(user.expense_type_ids || [])
    setEditExpenseSubTypeIds(user.expense_sub_type_ids || [])
    setEditReviewScopes(Object.assign({ expense_types: [], categories: [], departments: [], vendor_ids: [] }, user.review_scopes || {}))
    setReviewExpTypeSearch(''); setReviewVendorSearch('')
    setActivePanel('identity')
    setExpTypeSearch(''); setExpSubTypeSearch(''); setCatFilter(''); setSubCatFilter('')
    setError('')
    setRoleSearch('')
    setRoleDropOpen(false)
    setEditEmail(user.email || '')
    setEditSignaturePath(user.signature_path || '')
    setEditSignatureUrl('')
    setSigUploading(false)
    setSigError('')
    if (user.signature_path) {
      supabase.storage.from('images').createSignedUrl(user.signature_path, 300).then(function (res) {
        if (res && res.data && res.data.signedUrl) setEditSignatureUrl(res.data.signedUrl)
      })
    }
    setDeleteConfirm(null)
    setSaving(false)

    setEditWalletId(null)
    setEditWalletLocked(false)
    setEditPinInput('')
    setEditPinRevealed(null)
    setEditPinMsg('')
    setEditPinBusy(false)
    // Bumped unconditionally (even for a pending invite, or when this viewer
    // can't manage locks) so a slower response for whichever user was open
    // before this call can never land after and overwrite this one's state.
    var walletLockTicket = ++walletLockReqRef.current
    // 'approved' marks a pending invite (no profile row, no wallet, a
    // synthetic '__pending__'+email id) -- only a real signed-in user
    // (_source === 'profile') can have a wallet to lock.
    if (canManageWalletLock && user._source !== 'approved') {
      supabase.from('v_wallet_lock_status').select('wallet_id, is_locked').eq('user_id', user.id).maybeSingle()
        .then(function (res) {
          // A newer openEdit (switching to a different user before this
          // resolved) must not have its wallet state overwritten by a
          // slower, now-stale response for the previous one.
          if (walletLockTicket !== walletLockReqRef.current) return
          if (res.error) { console.error('WALLET_LOCK_STATUS_FETCH_FAIL', res.error); return }
          if (res.data) { setEditWalletId(res.data.wallet_id); setEditWalletLocked(res.data.is_locked) }
        })
    }
  }

  async function saveWalletPin() {
    if (!editWalletId || !editPinInput.trim() || editPinBusy) return
    setEditPinBusy(true)
    setEditPinMsg('')
    var { error: err } = await supabase.rpc('fn_set_wallet_pin', { p_wallet_id: editWalletId, p_pin: editPinInput.trim() })
    setEditPinBusy(false)
    if (err) { setEditPinMsg(err.message); return }
    setEditWalletLocked(true)
    setEditPinInput('')
    setEditPinRevealed(null)
    setEditPinMsg('PIN saved.')
    try { await logActivity('WALLET_PIN_SET', editUser?.name || editUser?.id) } catch (_) {}
  }

  async function revealWalletPin() {
    if (!editWalletId || editPinBusy) return
    setEditPinBusy(true)
    setEditPinMsg('')
    var { data, error: err } = await supabase.rpc('fn_get_wallet_pin', { p_wallet_id: editWalletId })
    setEditPinBusy(false)
    if (err) { setEditPinMsg(err.message); return }
    setEditPinRevealed(data || '(no PIN on record)')
    try { await logActivity('WALLET_PIN_REVEAL', editUser?.name || editUser?.id) } catch (_) {}
  }

  async function removeWalletLock() {
    if (!editWalletId || editPinBusy) return
    var ok = await appConfirm('Remove the PIN lock on this wallet? Its balance and history go back to being visible to everyone who normally has access.')
    if (!ok) return
    setEditPinBusy(true)
    setEditPinMsg('')
    var { error: err } = await supabase.rpc('fn_remove_wallet_lock', { p_wallet_id: editWalletId })
    setEditPinBusy(false)
    if (err) { setEditPinMsg(err.message); return }
    setEditWalletLocked(false)
    setEditPinRevealed(null)
    setEditPinMsg('Lock removed.')
    try { await logActivity('WALLET_PIN_REMOVE', editUser?.name || editUser?.id) } catch (_) {}
  }

  async function uploadSignature(file) {
    if (!file || !editUser || !editUser.id) return
    setSigUploading(true); setSigError('')
    try {
      var compressed = await prepUpload(file, 60)
      var ext = (compressed.name || file.name || 'sig.png').split('.').pop().toLowerCase()
      if (!/^(png|jpe?g|webp)$/.test(ext)) ext = 'png'
      var path = 'signatures/' + editUser.id + '.' + ext
      var { error: upErr } = await supabase.storage.from('images')
        .upload(path, compressed, { upsert: true, contentType: compressed.type || 'image/png' })
      if (upErr) throw upErr
      // Clean up sibling extensions (avoid stale files)
      var siblings = ['png', 'jpg', 'jpeg', 'webp'].filter(function (e) { return e !== ext })
      var sibPaths = siblings.map(function (e) { return 'signatures/' + editUser.id + '.' + e })
      try { await supabase.storage.from('images').remove(sibPaths) } catch (_) {}
      var { error: dbErr } = await supabase.from('profiles').update({ signature_path: path }).eq('id', editUser.id)
      if (dbErr) throw dbErr
      var { data: signed } = await supabase.storage.from('images').createSignedUrl(path, 300)
      setEditSignaturePath(path)
      setEditSignatureUrl(signed?.signedUrl || '')
      try { await logActivity('USER_SIGNATURE_UPLOAD', editUser.email || editUser.id) } catch (_) {}
    } catch (e) {
      setSigError(e.message || 'Upload failed')
    } finally {
      setSigUploading(false)
    }
  }

  async function removeSignature() {
    if (!editUser || !editUser.id || !editSignaturePath) return
    if (!(await appConfirm('Remove signature?'))) return
    setSigUploading(true); setSigError('')
    try {
      try { await supabase.storage.from('images').remove([editSignaturePath]) } catch (_) {}
      var { error: dbErr } = await supabase.from('profiles').update({ signature_path: null }).eq('id', editUser.id)
      if (dbErr) throw dbErr
      setEditSignaturePath('')
      setEditSignatureUrl('')
      try { await logActivity('USER_SIGNATURE_REMOVE', editUser.email || editUser.id) } catch (_) {}
    } catch (e) {
      setSigError(e.message || 'Remove failed')
    } finally {
      setSigUploading(false)
    }
  }

  function toggleCatId(id) {
    var removing = editCatIds.includes(id)

    // Get sub-categories under this category (cascade auto-select-all on add)
    var catSubCatIds = subCategories.filter(function (sc) { return sc.category_id === id }).map(function (sc) { return sc.id })

    if (removing) {
      // Remove category + its sub-cats
      setEditCatIds(function (prev) { return prev.filter(function (c) { return c !== id }) })
      setEditSubCatIds(function (prev) {
        return prev.filter(function (sid) { return !catSubCatIds.includes(sid) })
      })
    } else {
      // Add category + all its sub-cats
      setEditCatIds(function (prev) { return [...prev, id] })
      setEditSubCatIds(function (prev) {
        var merged = prev.slice()
        catSubCatIds.forEach(function (sid) { if (!merged.includes(sid)) merged.push(sid) })
        return merged
      })
    }
  }

  function toggleSubCatId(id) {
    setEditSubCatIds(function (prev) {
      if (prev.includes(id)) return prev.filter(function (c) { return c !== id })
      return [...prev, id]
    })
  }

  // Reviews module — toggles one value in/out of one review_scopes array (key is
  // 'expense_types' | 'categories' | 'departments' | 'vendor_ids'). departments compares
  // by name string, the rest by integer id — the caller passes whichever value type matches.
  function toggleReviewScopeValue(key, value) {
    setEditReviewScopes(function (prev) {
      var arr = prev[key] || []
      var next = arr.indexOf(value) !== -1 ? arr.filter(function (v) { return v !== value }) : arr.concat([value])
      var patch = {}
      patch[key] = next
      return Object.assign({}, prev, patch)
    })
  }

  function toggleInventorySubDeptId(sdId) {
    var sdCatIds = categories.filter(function (c) { return c.sub_department_id === sdId }).map(function (c) { return c.id })
    if (sdCatIds.length === 0) return
    var sdSubCatIds = subCategories.filter(function (sc) { return sdCatIds.indexOf(sc.category_id) !== -1 }).map(function (sc) { return sc.id })
    var allOn = sdCatIds.every(function (id) { return editCatIds.indexOf(id) !== -1 })
    if (allOn) {
      setEditCatIds(function (prev) { return prev.filter(function (id) { return sdCatIds.indexOf(id) === -1 }) })
      setEditSubCatIds(function (prev) { return prev.filter(function (id) { return sdSubCatIds.indexOf(id) === -1 }) })
    } else {
      setEditCatIds(function (prev) {
        var merged = prev.slice()
        sdCatIds.forEach(function (id) { if (merged.indexOf(id) === -1) merged.push(id) })
        return merged
      })
      setEditSubCatIds(function (prev) {
        var merged = prev.slice()
        sdSubCatIds.forEach(function (id) { if (merged.indexOf(id) === -1) merged.push(id) })
        return merged
      })
    }
  }

  function toggleExpenseTypeId(id) {
    var removing = editExpenseTypeIds.includes(id)
    // Sub-types under this type (cascade auto-select-all on add)
    var typeSubTypeIds = expenseSubTypes.filter(function (st) { return st.expense_type_id === id }).map(function (st) { return st.id })

    if (removing) {
      setEditExpenseTypeIds(function (prev) { return prev.filter(function (c) { return c !== id }) })
      setEditExpenseSubTypeIds(function (prev) { return prev.filter(function (sid) { return !typeSubTypeIds.includes(sid) }) })
    } else {
      setEditExpenseTypeIds(function (prev) { return [...prev, id] })
      setEditExpenseSubTypeIds(function (prev) {
        var merged = prev.slice()
        typeSubTypeIds.forEach(function (sid) { if (!merged.includes(sid)) merged.push(sid) })
        return merged
      })
    }
  }

  function toggleExpenseSubTypeId(id) {
    setEditExpenseSubTypeIds(function (prev) {
      if (prev.includes(id)) return prev.filter(function (c) { return c !== id })
      return [...prev, id]
    })
  }

  // Given a sub-dept id, return matching expense_type ids (inclusive: type tagged to sub-dept OR tagged to parent-dept when no sub-dept)
  function matchTypesForSubDept(sdId) {
    var sd = subDepartments.find(function (s) { return s.id === sdId })
    if (!sd) return []
    return expenseTypes.filter(function (et) {
      if (et.sub_department_id === sdId) return true
      if (!et.sub_department_id && sd.department_id && et.department_id === sd.department_id) return true
      return false
    }).map(function (et) { return et.id })
  }

  function toggleSubDeptId(id) {
    var removing = editSubDeptIds.includes(id)
    var thisTypeIds = matchTypesForSubDept(id)
    var thisSubTypeIds = expenseSubTypes.filter(function (st) { return thisTypeIds.indexOf(st.expense_type_id) !== -1 }).map(function (st) { return st.id })

    if (removing) {
      // Types/sub-types kept because another still-checked sub-dept also matches them
      var remainingSdIds = editSubDeptIds.filter(function (sid) { return sid !== id })
      var protectedTypeIds = []
      remainingSdIds.forEach(function (sid) {
        matchTypesForSubDept(sid).forEach(function (tid) {
          if (protectedTypeIds.indexOf(tid) === -1) protectedTypeIds.push(tid)
        })
      })
      var protectedSubTypeIds = expenseSubTypes.filter(function (st) { return protectedTypeIds.indexOf(st.expense_type_id) !== -1 }).map(function (st) { return st.id })

      setEditExpenseTypeIds(function (prev) {
        return prev.filter(function (tid) { return thisTypeIds.indexOf(tid) === -1 || protectedTypeIds.indexOf(tid) !== -1 })
      })
      setEditExpenseSubTypeIds(function (prev) {
        return prev.filter(function (sid) { return thisSubTypeIds.indexOf(sid) === -1 || protectedSubTypeIds.indexOf(sid) !== -1 })
      })
    } else {
      setEditExpenseTypeIds(function (prev) {
        var merged = prev.slice()
        thisTypeIds.forEach(function (tid) { if (merged.indexOf(tid) === -1) merged.push(tid) })
        return merged
      })
      setEditExpenseSubTypeIds(function (prev) {
        var merged = prev.slice()
        thisSubTypeIds.forEach(function (sid) { if (merged.indexOf(sid) === -1) merged.push(sid) })
        return merged
      })
    }

    setEditSubDeptIds(function (prev) {
      if (prev.includes(id)) return prev.filter(function (c) { return c !== id })
      return [...prev, id]
    })
  }

  function toggleEventDeptId(id) {
    var removing = editEventDeptIds.includes(id)
    if (removing) {
      // Cascade: sub-depts belong to this dept — clear them so orphans aren't saved silently
      var deptSdIds = subDepartments.filter(function (sd) { return sd.department_id === id }).map(function (sd) { return sd.id })
      if (deptSdIds.length > 0) {
        setEditSubDeptIds(function (prev) { return prev.filter(function (sid) { return deptSdIds.indexOf(sid) === -1 }) })
      }
    }
    setEditEventDeptIds(function (prev) {
      if (prev.includes(id)) return prev.filter(function (c) { return c !== id })
      return [...prev, id]
    })
  }

  function addCustomRole(val) {
    var trimmed = val.trim().toLowerCase()
    if (!trimmed) return
    if (!roles.includes(trimmed)) {
      setRoles(function (prev) { return [...prev, trimmed] })
    }
    setEditRole(trimmed)
    setRoleSearch('')
    setRoleDropOpen(false)
  }

  async function saveUser(e) {
    e.preventDefault()
    setSaving(true); setError('')

    // Handle employee link change (signed-in users only)
    if (editUser._source !== 'approved' && editEmployeeId !== originalEmployeeId) {
      var { error: linkErr } = await supabase.rpc('link_employee_to_profile', {
        p_employee_id: editEmployeeId || null,
        p_profile_id: editUser.id,
      })
      if (linkErr) {
        setError('Employee link failed: ' + linkErr.message)
        setSaving(false)
        return
      }
      try {
        await logActivity('EMPLOYEE_LINK',
          (editUser.name || editUser.email) + ' → ' +
          (editEmployeeId ? 'linked to ' + editEmployeeId : 'unlinked'))
      } catch (_) {}
      // loadEmployees() never existed here. The employee list this screen
      // reads is refData.employees — the shared cache — so refreshing that is
      // what makes a link or unlink show up without a reload.
      refData.refreshRefData()
    }

    var err
    if (editUser._source === 'approved') {
      var res = await supabase.from('approved_emails').update({
        name: editUser.name,
        role: editRole,
        phone: editPhone.trim() || null,
        mobile_permissions: editValue.mobile,
        desktop_permissions: editValue.desktop,
        data_scopes: editValue.scopes,
        venue_ids: editVenueIds,
        category_ids: editCatIds,
        sub_category_ids: editSubCatIds,
        sub_department_ids: editSubDeptIds,
        event_dept_ids: editEventDeptIds,
        expense_type_ids: editExpenseTypeIds,
        expense_sub_type_ids: editExpenseSubTypeIds,
        review_scopes: editReviewScopes,
      }).eq('email', editUser._email_key)
      err = res.error
    } else {
      var res = await supabase.from('profiles').update({
        role: editRole,
        phone: editPhone.trim() || null,
        mobile_permissions: editValue.mobile,
        desktop_permissions: editValue.desktop,
        data_scopes: editValue.scopes,
        venue_ids: editVenueIds,
        active: editActive,
        category_ids: editCatIds,
        sub_category_ids: editSubCatIds,
        sub_department_ids: editSubDeptIds,
        event_dept_ids: editEventDeptIds,
        expense_type_ids: editExpenseTypeIds,
        expense_sub_type_ids: editExpenseSubTypeIds,
        review_scopes: editReviewScopes,
        email: editEmail.trim().toLowerCase() || null,
      }).eq('id', editUser.id)
      err = res.error
    }

    if (err) { setError(err.message); setSaving(false); return }

    // Sync auditor_scopes if this profile is an auditor (not applicable to approved_emails)
    if (editUser._source !== 'approved') {
      if (editRole === 'auditor') {
        var toAdd = editAuditeeIds.filter(function (id) { return originalAuditeeIds.indexOf(id) === -1 })
        var toRemove = originalAuditeeIds.filter(function (id) { return editAuditeeIds.indexOf(id) === -1 })
        if (toRemove.length > 0) {
          var delRes = await supabase.from('auditor_scopes').delete().eq('auditor_id', editUser.id).in('auditee_id', toRemove)
          if (delRes.error) { setError('Scope remove failed: ' + delRes.error.message); setSaving(false); return }
        }
        if (toAdd.length > 0) {
          var insRes = await supabase.from('auditor_scopes').insert(toAdd.map(function (aid) {
            return { auditor_id: editUser.id, auditee_id: aid, created_by: profile.id }
          }))
          if (insRes.error) { setError('Scope add failed: ' + insRes.error.message); setSaving(false); return }
        }
      } else if (originalAuditeeIds.length > 0) {
        // Role changed away from auditor — wipe scopes
        var wipeRes = await supabase.from('auditor_scopes').delete().eq('auditor_id', editUser.id)
        if (wipeRes.error) { setError('Scope wipe failed: ' + wipeRes.error.message); setSaving(false); return }
      }
    }

    setEditUser(null)
    loadUsers()
    try { await logActivity('USER_UPDATE', editUser.email + ' → role:' + editRole) } catch (_) {}
    setSaving(false)
  }

  async function deleteUser(userId) {
    setSaving(true); setError('')
    var target = editUser
    // Never-signed-in invitations have no FK references — safe to hard delete.
    if (target && target._source === 'approved') {
      var res = await supabase.from('approved_emails').delete().eq('email', target._email_key)
      if (res.error) { setError(res.error.message); setSaving(false); return }
      setDeleteConfirm(null); setEditUser(null); loadUsers()
      try { await logActivity('USER_DELETE', target.email) } catch (_) {}
      setSaving(false); return
    }
    // Signed-in profile — attempt delete; on FK conflict surface actionable guidance.
    var res = await supabase.from('profiles').delete().eq('id', userId)
    if (res.error) {
      var msg = res.error.message || ''
      var isFk = res.error.code === '23503' || msg.indexOf('foreign key') !== -1 || msg.indexOf('violates') !== -1
      if (isFk) {
        setError('Cannot delete — this user has historical records (quotes, expenses, POs, etc.) that must be preserved for audit. Use the "Account Active" toggle above to deactivate them instead: they lose access, history stays intact.')
      } else {
        setError(msg)
      }
      setSaving(false); return
    }
    setDeleteConfirm(null); setEditUser(null); loadUsers()
    try { await logActivity('USER_DELETE', target?.email || userId) } catch (_) {}
    setSaving(false)
  }

  // ═══ ADD USER ═══
  async function addUser(e) {
    e.preventDefault()
    if (!addName.trim() || !addEmail.trim()) return
    setSaving(true); setError('')
    // Seed from role template if available; otherwise minimal (My Profile only).
    var _seedRD = roleDefaultsMap[addRole]
    var _seedMobile  = (_seedRD && _seedRD.mobile.length > 0)  ? _seedRD.mobile.slice()  : ['personal.profile']
    var _seedDesktop = (_seedRD && _seedRD.desktop.length > 0) ? _seedRD.desktop.slice() : ['personal.profile']
    var _seedScopes  = (_seedRD && _seedRD.scopes) ? Object.assign({}, _seedRD.scopes) : {}
    if (_seedMobile.indexOf('personal.profile')  === -1) _seedMobile.push('personal.profile')
    if (_seedDesktop.indexOf('personal.profile') === -1) _seedDesktop.push('personal.profile')
    var { error: err } = await supabase.from('approved_emails').insert({
      email: addEmail.trim().toLowerCase(),
      name: addName.trim(),
      role: addRole,
      mobile_permissions: _seedMobile,
      desktop_permissions: _seedDesktop,
      data_scopes: _seedScopes,
      venue_ids: [],
    })
    if (err) {
      setError(err.message)
    } else {
      setAddOpen(false)
      setAddName(''); setAddEmail(''); setAddRole('logistics')
      loadUsers()
      try { await logActivity('USER_ADD', addEmail.trim()) } catch (_) {}
    }
    setSaving(false)
  }

  // ═══ COMPUTED ═══
  var allUsers = users.map(function (u) { return Object.assign({}, u, { _source: 'profile' }) }).concat(pendingUsers)
  var searchLower = search.toLowerCase()
  function userStatus(u) {
    if (u._source === 'approved') return 'pending'
    return u.active ? 'active' : 'inactive'
  }
  var filtered = allUsers.filter(function (u) {
    var matchesSearch = !search ||
      (u.name || '').toLowerCase().includes(searchLower) ||
      (u.email || '').toLowerCase().includes(searchLower) ||
      (u.phone || '').includes(search) ||
      (u.role || '').toLowerCase().includes(searchLower)
    var matchesStatus = statusFilter === 'all' || userStatus(u) === statusFilter
    return matchesSearch && matchesStatus
  })

  async function exportUsersPdf() {
    if (exportingPdf) return
    setExportingPdf(true)
    setError('')
    try {
      var label = statusFilter === 'all' ? 'All' : statusFilter === 'active' ? 'Active' : statusFilter === 'inactive' ? 'Inactive' : 'Awaiting Sign-in'
      await generateUsersListPdf(filtered, label)
    } catch (err) {
      console.error('exportUsersPdf failed:', err)
      setError('PDF export failed: ' + (err && err.message ? err.message : String(err)))
    } finally {
      setExportingPdf(false)
    }
  }

  var filteredSubCats = editCatIds.length > 0
    ? subCategories.filter(function (sc) { return editCatIds.includes(sc.category_id) })
    : subCategories

  var filteredExpenseSubTypes = editExpenseTypeIds.length > 0
    ? expenseSubTypes.filter(function (st) { return editExpenseTypeIds.includes(st.expense_type_id) })
    : expenseSubTypes

  var roleColors = {
    admin: 'bg-purple-100 text-purple-700',
    auditor: 'bg-pink-100 text-pink-700',
    sales: 'bg-blue-100 text-blue-700',
    production: 'bg-amber-100 text-amber-700',
    logistics: 'bg-green-100 text-green-700',
  }

  var filteredRoles = roles.filter(function (r) {
    return !roleSearch || r.includes(roleSearch.toLowerCase())
  })
  var showAddRole = roleSearch.trim() && !roles.includes(roleSearch.trim().toLowerCase())

  if (loading) {
    return <p className="text-gray-400 text-sm">Loading users...</p>
  }

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="flex gap-3 flex-wrap">
        <input
          type="text"
          value={search}
          onChange={function (e) { setSearch(e.target.value) }}
          placeholder="Search by name, phone, role..."
          className="flex-1 min-w-[200px] px-4 py-2.5 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
        />
        <SmartSelect
          value={statusFilter}
          onChange={function (e) { setStatusFilter(e.target.value) }}
          className="px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 bg-white"
        >
          <option value="all">All statuses</option>
          <option value="active">Active</option>
          <option value="inactive">Inactive</option>
          <option value="pending">Awaiting Sign-in</option>
        </SmartSelect>
        <div className="text-sm text-gray-400 self-center">
          {filtered.length} user{filtered.length !== 1 ? 's' : ''}
        </div>
        <button
          onClick={exportUsersPdf}
          disabled={exportingPdf || filtered.length === 0}
          className="px-4 py-2.5 text-sm text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors font-medium disabled:opacity-50"
        >
          {exportingPdf ? 'Exporting…' : 'Export PDF'}
        </button>
        <button
          onClick={function () { setAddOpen(true); setError('') }}
          className="px-4 py-2.5 text-sm text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 transition-colors font-medium"
        >
          + Add User
        </button>
      </div>

      {error && (
        <div className="px-4 py-2.5 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
          {error}
        </div>
      )}

      {/* Table */}
      <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto shadow-sm">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-gray-50 border-b border-gray-200">
              <th className="text-left px-4 py-3 text-[11px] font-bold text-gray-500 uppercase tracking-wider">Name</th>
              <th className="text-left px-4 py-3 text-[11px] font-bold text-gray-500 uppercase tracking-wider">Email</th>
              <th className="text-left px-4 py-3 text-[11px] font-bold text-gray-500 uppercase tracking-wider">Phone</th>
              <th className="text-left px-4 py-3 text-[11px] font-bold text-gray-500 uppercase tracking-wider">Role</th>
              <th className="text-left px-4 py-3 text-[11px] font-bold text-gray-500 uppercase tracking-wider" title="LMS user_id mapped to profile">LMS</th>
              <th className="text-left px-4 py-3 text-[11px] font-bold text-gray-500 uppercase tracking-wider">Access</th>
              <th className="text-left px-4 py-3 text-[11px] font-bold text-gray-500 uppercase tracking-wider">Status</th>
              <th className="px-4 py-3" style={{ width: 80 }}></th>
            </tr>
          </thead>
          <tbody>
            {filtered.map(function (user) {
              var expTypeCount = (user.expense_type_ids || []).length
              var catCount = (user.category_ids || []).length
              var permCount = (user.mobile_permissions || []).length + (user.desktop_permissions || []).length

              return (
                <tr key={user.id} className="border-b border-gray-100 hover:bg-gray-50">
                  <td className="px-4 py-3 font-medium text-gray-900">{user.name}</td>
                  <td className="px-4 py-3 text-gray-500 text-[12px]">{user.email || '—'}</td>
                  <td className="px-4 py-3 text-gray-500 text-[12px]">{user.phone || '—'}</td>
                  <td className="px-4 py-3">
                    <div className="flex flex-col gap-1 items-start">
                      <span className={"text-[11px] font-bold uppercase px-2 py-0.5 rounded-full " + (roleColors[user.role] || 'bg-gray-100 text-gray-600')}>
                        {user.role}
                      </span>
                      {(user.venue_ids || []).length > 0 && (
                        <div className="flex flex-wrap gap-0.5">
                          {(user.venue_ids || []).map(function (vid) {
                            var v = venues.find(function (x) { return x.id === vid })
                            if (!v) return null
                            return (
                              <span key={vid}
                                className="text-[10px] font-semibold text-indigo-700 bg-indigo-50 border border-indigo-200 px-1 py-0 rounded"
                                title={v.name}>{v.code}</span>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    {user._source === 'approved' ? (
                      <span className="text-[10px] text-gray-300">—</span>
                    ) : user.lms_user_id ? (
                      <span className="text-[10px] font-bold text-green-700 bg-green-50 border border-green-200 px-1.5 py-0.5 rounded" title={'LMS ID: ' + user.lms_user_id}>Y</span>
                    ) : (
                      <span className="text-[10px] font-bold text-gray-500 bg-gray-100 border border-gray-200 px-1.5 py-0.5 rounded">N</span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-nowrap gap-1">
                      <span className="text-[10px] bg-amber-50 text-amber-700 px-1.5 py-0.5 rounded font-medium whitespace-nowrap" title="Expense types">
                        {expTypeCount} types
                      </span>
                      <span className="text-[10px] bg-indigo-50 text-indigo-600 px-1.5 py-0.5 rounded font-medium whitespace-nowrap" title="Inventory categories">
                        {catCount} categories
                      </span>
                      <span className="text-[10px] bg-emerald-50 text-emerald-700 px-1.5 py-0.5 rounded font-medium whitespace-nowrap" title="Mobile + desktop permissions">
                        {permCount} perms
                      </span>
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <span className={"text-[11px] font-bold uppercase px-2 py-0.5 rounded-full " +
                      (user._source === 'approved' ? "bg-blue-100 text-blue-700" :
                       user.active ? "bg-green-100 text-green-700" : "bg-red-100 text-red-700")}>
                      {user._source === 'approved' ? 'Awaiting Sign-in' : user.active ? 'Active' : 'Inactive'}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <button
                      onClick={function () { openEdit(user) }}
                      className="px-3 py-1 text-[12px] font-semibold border border-gray-200 rounded-md hover:border-gray-900 transition-colors"
                    >
                      Edit
                    </button>
                  </td>
                </tr>
              )
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan="8" className="px-4 py-8 text-center text-gray-400">No users found</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* ═══ EDIT USER MODAL ═══ */}
      <Modal open={!!editUser} onClose={function () { setEditUser(null) }} title={'Edit: ' + (editUser?.name || '')} wide>
        {editUser && (
          <div className="flex" style={{ minHeight: '440px' }}>
            {/* Sidebar */}
            <div className="w-40 border-r border-gray-200 bg-gray-50 p-2 flex-shrink-0 space-y-1 overflow-y-auto">
              {[
                { key: 'identity', label: 'Identity', icon: '👤', count: null },
                { key: 'employee', label: 'Employee', icon: '🪪', count: editEmployeeId ? 1 : null },
                { key: 'event', label: 'Event', icon: '📅', count: editEventDeptIds.length },
                { key: 'expense', label: 'Expense', icon: '💰', count: editSubDeptIds.length + editExpenseTypeIds.length + editExpenseSubTypeIds.length },
                { key: 'inventory', label: 'Inventory', icon: '📦', count: editCatIds.length + editSubCatIds.length },
                { key: 'reviewScopes', label: 'Review Scopes', icon: '🔍', count: (editReviewScopes.expense_types.length + editReviewScopes.categories.length + editReviewScopes.departments.length + editReviewScopes.vendor_ids.length) },
                { key: 'permissions', label: 'Permissions', icon: '🔑', count: (editValue.mobile.length + editValue.desktop.length) },
              ].concat(canManageWalletLock ? [
                { key: 'walletLock', label: 'Wallet Lock', icon: '🔒', count: editWalletLocked ? 1 : null },
              ] : []).map(function (nav) {
                var isActive = activePanel === nav.key
                return (
                  <button key={nav.key} type="button" onClick={function () { setActivePanel(nav.key) }}
                    className={"w-full flex items-center gap-2 px-2.5 py-2 rounded-md text-sm text-left transition-colors " +
                      (isActive ? "bg-white text-gray-900 font-medium border border-gray-200 shadow-sm" : "text-gray-500 hover:bg-white/60")}>
                    <span>{nav.icon}</span>
                    <span className="flex-1">{nav.label}</span>
                    {nav.count !== null && nav.count > 0 && (
                      <span className={"text-[10px] px-1.5 py-0.5 rounded-full font-medium " +
                        (isActive ? "bg-indigo-100 text-indigo-700" : "bg-gray-200 text-gray-500")}>{nav.count}</span>
                    )}
                  </button>
                )
              })}
            </div>
            {/* Main pane */}
            <form onSubmit={saveUser} className="flex-1 min-w-0 flex flex-col">
              <div className="flex-1 p-4 space-y-4 overflow-y-auto">
                {activePanel === 'identity' && (<div className="space-y-4">
            <div className="bg-gray-50 rounded-lg p-3">
              <p className="text-sm font-medium text-gray-800">{editUser.name}</p>
              <p className="text-xs text-gray-400 mb-2">{editUser.id}</p>
              <label className="block text-sm font-medium text-gray-700 mb-1">Email</label>
              <input type="email" value={editEmail} onChange={function (e) { setEditEmail(e.target.value) }}
                placeholder="user@ambria.in"
                className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
            </div>

            {/* Phone */}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Mobile Number</label>
              <input type="tel" value={editPhone} onChange={function (e) { setEditPhone(e.target.value) }}
                placeholder="+91 XXXXX XXXXX"
                className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
            </div>

            {/* Role — searchable with add-new */}
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Role</label>
              <div className="relative">
                <input type="text"
                  value={roleDropOpen ? roleSearch : editRole}
                  onChange={function (e) { setRoleSearch(e.target.value); setRoleDropOpen(true) }}
                  onFocus={function () { setRoleSearch(''); setRoleDropOpen(true) }}
                  placeholder="Search or add role..."
                  className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
                {roleDropOpen && (
                  <div className="absolute z-20 top-full left-0 right-0 mt-1 bg-white border border-gray-200 rounded-md shadow-lg max-h-48 overflow-y-auto">
                    {filteredRoles.map(function (r) {
                      return (
                        <button key={r} type="button"
                          onClick={function () { setEditRole(r); setRoleDropOpen(false); setRoleSearch('') }}
                          className={"w-full text-left px-3 py-2 text-sm hover:bg-gray-50 " +
                            (r === editRole ? "bg-indigo-50 text-indigo-700 font-medium" : "text-gray-700")}>
                          {r.charAt(0).toUpperCase() + r.slice(1)}
                        </button>
                      )
                    })}
                    {showAddRole && (
                      <button type="button" onClick={function () { addCustomRole(roleSearch) }}
                        className="w-full text-left px-3 py-2 text-sm text-indigo-600 font-medium hover:bg-indigo-50">
                        + Add "{roleSearch.trim()}"
                      </button>
                    )}
                    {filteredRoles.length === 0 && !showAddRole && (
                      <p className="px-3 py-2 text-sm text-gray-400">No roles found</p>
                    )}
                  </div>
                )}
              </div>
              {editRole && !roleDropOpen && (
                <span className={"inline-block mt-1 text-[11px] font-bold uppercase px-2 py-0.5 rounded-full " + (roleColors[editRole] || 'bg-gray-100 text-gray-600')}>
                  {editRole}
                </span>
              )}
            </div>

            {editRole === 'auditor' && editUser._source !== 'approved' && (
              <div className="border border-amber-200 bg-amber-50/40 rounded-lg p-3">
                <div className="flex items-center justify-between mb-2">
                  <div>
                    <label className="text-sm font-semibold text-gray-800">👁 Auditees</label>
                    <p className="text-[11px] text-gray-500 mt-0.5">This auditor will only see data for the users selected below.</p>
                  </div>
                  <span className="text-[11px] font-bold text-amber-700 bg-amber-100 border border-amber-300 px-2 py-0.5 rounded-full">
                    {editAuditeeIds.length} selected
                  </span>
                </div>
                <input type="text" value={auditeeSearch}
                  onChange={function (e) { setAuditeeSearch(e.target.value) }}
                  placeholder="Search users to audit..."
                  className="w-full px-3 py-2 border border-gray-200 rounded-md text-sm mb-2" style={{ fontSize: '16px' }} />
                <div className="max-h-56 overflow-y-auto border border-gray-200 rounded-md bg-white">
                  {(function () {
                    var q = auditeeSearch.toLowerCase()
                    var candidates = users.filter(function (u) {
                      if (u.id === editUser.id) return false
                      if (u.active === false) return false
                      if (!q) return true
                      return (u.name || '').toLowerCase().indexOf(q) !== -1 ||
                             (u.email || '').toLowerCase().indexOf(q) !== -1 ||
                             (u.role || '').toLowerCase().indexOf(q) !== -1
                    })
                    if (candidates.length === 0) return <p className="text-xs text-gray-400 text-center py-3">No matches</p>
                    return candidates.map(function (u) {
                      var checked = editAuditeeIds.indexOf(u.id) !== -1
                      return (
                        <label key={u.id}
                          className={"flex items-center gap-2 px-3 py-2 border-b border-gray-100 last:border-0 cursor-pointer " + (checked ? "bg-amber-50" : "hover:bg-gray-50")}>
                          <input type="checkbox" checked={checked}
                            onChange={function () {
                              if (checked) setEditAuditeeIds(editAuditeeIds.filter(function (id) { return id !== u.id }))
                              else setEditAuditeeIds(editAuditeeIds.concat([u.id]))
                            }}
                            className="rounded border-gray-300 text-amber-600 focus:ring-amber-500" />
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-gray-800 truncate">{u.name}</p>
                            <p className="text-[10px] text-gray-400 truncate">{u.email || '—'} · {u.role || '—'}</p>
                          </div>
                        </label>
                      )
                    })
                  })()}
                </div>
                {editAuditeeIds.length > 0 && (
                  <button type="button" onClick={function () { setEditAuditeeIds([]) }}
                    className="mt-2 text-[11px] font-semibold text-red-500 hover:text-red-700">Clear all</button>
                )}
              </div>
            )}
            </div>)}
            {activePanel === 'employee' && (
  <div className="p-5 space-y-4">
    <div className="text-[11px] font-bold text-gray-500 uppercase tracking-wider">Employee Record Link</div>

    {editUser._source === 'approved' ? (
      <div className="bg-amber-50 border border-amber-200 rounded-lg p-3">
        <p className="text-xs text-amber-800">
          Employee linking is available after the user first signs in with Google. Once signed in, edit them again to link.
        </p>
      </div>
    ) : (
      <>
        {editEmployeeId ? (() => {
          var linked = employees.find(function (e) { return e.id === editEmployeeId })
          return (
            <div className="bg-green-50 border border-green-200 rounded-lg p-3 flex items-start justify-between gap-3">
              <div>
                <div className="text-[10px] uppercase tracking-wider text-green-700 font-semibold">Currently linked</div>
                {linked ? (
                  <>
                    <div className="text-sm font-semibold text-gray-800 mt-0.5">{linked.full_name}</div>
                    <div className="text-xs font-mono text-gray-500">{linked.employee_code}</div>
                    <div className="text-xs text-gray-600">{linked.designation || '—'}</div>
                  </>
                ) : (
                  <div className="text-sm text-gray-500 mt-0.5">Linked (details loading...)</div>
                )}
              </div>
              <button type="button" onClick={function () { setEditEmployeeId('') }}
                className="text-xs px-2.5 py-1 bg-white border border-red-200 text-red-600 rounded hover:bg-red-50">
                Unlink
              </button>
            </div>
          )
        })() : (
          <div className="bg-gray-50 border border-gray-200 rounded-lg p-3">
            <p className="text-xs text-gray-500">This user is not linked to any employee record. Pick one below.</p>
          </div>
        )}

        <div>
          <div className="text-[10px] uppercase tracking-wider text-gray-500 font-semibold mb-1.5">
            {editEmployeeId ? 'Change to different employee' : 'Link to employee'}
          </div>
          {(function () {
            var options = employees
              .filter(function (e) {
                // Show unlinked + currently-selected
                if (e.id === editEmployeeId) return true
                return !e.profile_id
              })
              .map(function (e) {
                return { value: e.id, label: e.full_name + ' — ' + (e.designation || '—') + ' (' + e.employee_code + ')' }
              })
            return (
              <SmartSelect value={editEmployeeId}
                onChange={function (e) { setEditEmployeeId(e.target.value) }}
                style={{ fontSize: '16px' }}
                className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
                <option value="">— No linked employee —</option>
                {options.map(function (o) { return <option key={o.value} value={o.value}>{o.label}</option> })}
              </SmartSelect>
            )
          })()}
          <p className="text-[11px] text-gray-400 mt-1.5">
            Only active/probation/on-leave employees without an existing app link are shown. To link a terminated employee (rare), reactivate their status first.
          </p>
        </div>

        <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
          <p className="text-[11px] text-blue-800">
            Linking gives this user access to their own employee record — they can view personal info and update contact/address details via a self-service screen. Sensitive fields (bank/salary) remain visible only to admin & Finance/HR unless the user is the record's owner.
          </p>
        </div>
      </>
    )}
  </div>
)}

                {activePanel === 'event' && (<div className="space-y-3">
                  <p className="text-[11px] text-gray-400">Departments this user can see events for.</p>
            {/* Departments */}
            {departments.length > 0 && (
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">Departments</label>
                <div className="bg-gray-50 rounded-lg p-3 max-h-36 overflow-y-auto">
                  <div className="grid grid-cols-2 gap-2">
                    {departments.map(function (d) {
                      var isChecked = editEventDeptIds.includes(d.id)
                      return (
                        <label key={d.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                          <input type="checkbox" checked={isChecked} onChange={function () { toggleEventDeptId(d.id) }}
                            className="w-4 h-4 accent-indigo-600" />
                          <span>{d.name}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
                <p className="text-[11px] text-gray-500 mt-1">Assigned departments limit what user sees in requisition/expense forms</p>
              </div>
            )}
            </div>)}

                {activePanel === 'expense' && (<div className="space-y-4">
            {/* Sub-departments */}
            {subDepartments.length > 0 && editEventDeptIds.length > 0 && (
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">Sub-departments</label>
                <div className="bg-gray-50 rounded-lg p-3 max-h-36 overflow-y-auto">
                  <div className="grid grid-cols-2 gap-2">
                    {subDepartments.filter(function (sd) { return sd.active && editEventDeptIds.indexOf(sd.department_id) !== -1 }).map(function (sd) {
                      var isChecked = editSubDeptIds.includes(sd.id)
                      return (
                        <label key={sd.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                          <input type="checkbox" checked={isChecked} onChange={function () { toggleSubDeptId(sd.id) }}
                            className="w-4 h-4 accent-indigo-600" />
                          <span>{sd.name}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
                <p className="text-[11px] text-gray-400 mt-1">Sub-departments this user can log expenses against.</p>
              </div>
            )}

            {/* Expense Types */}
            {expenseTypes.length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-sm font-medium text-gray-700">Expense Types</label>
                  <span className="text-[11px] text-gray-500">{editExpenseTypeIds.length} of {expenseTypes.length}</span>
                </div>
                <p className="text-[11px] text-gray-400 mb-2">Expense types this user can log against.</p>
                <input type="text" value={expTypeSearch} onChange={function (e) { setExpTypeSearch(e.target.value) }}
                  placeholder={"Search " + expenseTypes.length + " types..."}
                  className="w-full mb-2 px-2 py-1.5 border border-gray-200 rounded-md text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500" />
                {(function () {
                  var visible = expenseTypes.filter(function (et) { return !expTypeSearch || et.name.toLowerCase().indexOf(expTypeSearch.toLowerCase()) !== -1 })
                  var visibleIds = visible.map(function (et) { return et.id })
                  var allVisibleOn = visible.length > 0 && visible.every(function (et) { return editExpenseTypeIds.includes(et.id) })
                  return (
                    <div>
                      <div className="flex gap-3 mb-1 text-[11px] text-indigo-600">
                        <button type="button" onClick={function () { visible.forEach(function (et) { if (!editExpenseTypeIds.includes(et.id)) toggleExpenseTypeId(et.id) }) }}
                          disabled={allVisibleOn}
                          className="hover:underline disabled:text-gray-300 disabled:no-underline">Select all{expTypeSearch ? ' visible' : ''}</button>
                        <button type="button" onClick={function () { visible.forEach(function (et) { if (editExpenseTypeIds.includes(et.id)) toggleExpenseTypeId(et.id) }) }}
                          className="hover:underline">Clear{expTypeSearch ? ' visible' : ''}</button>
                      </div>
                      <div className="bg-gray-50 rounded-lg p-3 max-h-48 overflow-y-auto">
                        {visible.length === 0 && <p className="text-xs text-gray-400">No matches</p>}
                        <div className="grid grid-cols-2 gap-2">
                          {visible.map(function (et) {
                            var isChecked = editExpenseTypeIds.includes(et.id)
                            return (
                              <label key={et.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                                <input type="checkbox" checked={isChecked} onChange={function () { toggleExpenseTypeId(et.id) }}
                                  className="w-4 h-4 accent-indigo-600" />
                                <span>{et.icon ? et.icon + ' ' : ''}{et.name}</span>
                              </label>
                            )
                          })}
                        </div>
                      </div>
                    </div>
                  )
                })()}
              </div>
            )}

            {/* Expense Sub-types */}
            {expenseTypes.length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-sm font-medium text-gray-700">
                    Expense Sub-types
                    {editExpenseTypeIds.length > 0 && <span className="text-xs text-gray-400 ml-1 font-normal">(filtered by selected types)</span>}
                  </label>
                  <span className="text-[11px] text-gray-500">{editExpenseSubTypeIds.length} of {filteredExpenseSubTypes.length}</span>
                </div>
                <input type="text" value={expSubTypeSearch} onChange={function (e) { setExpSubTypeSearch(e.target.value) }}
                  placeholder={"Search sub-types..."}
                  className="w-full mb-2 px-2 py-1.5 border border-gray-200 rounded-md text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500" />
                {(function () {
                  var visible = filteredExpenseSubTypes.filter(function (st) { return !expSubTypeSearch || st.name.toLowerCase().indexOf(expSubTypeSearch.toLowerCase()) !== -1 })
                  var allVisibleOn = visible.length > 0 && visible.every(function (st) { return editExpenseSubTypeIds.includes(st.id) })
                  return (
                    <div>
                      <div className="flex gap-3 mb-1 text-[11px] text-indigo-600">
                        <button type="button" onClick={function () { visible.forEach(function (st) { if (!editExpenseSubTypeIds.includes(st.id)) toggleExpenseSubTypeId(st.id) }) }}
                          disabled={allVisibleOn}
                          className="hover:underline disabled:text-gray-300 disabled:no-underline">Select all{expSubTypeSearch ? ' visible' : ''}</button>
                        <button type="button" onClick={function () { visible.forEach(function (st) { if (editExpenseSubTypeIds.includes(st.id)) toggleExpenseSubTypeId(st.id) }) }}
                          className="hover:underline">Clear{expSubTypeSearch ? ' visible' : ''}</button>
                      </div>
                      <div className="bg-gray-50 rounded-lg p-3 max-h-48 overflow-y-auto">
                        {visible.length === 0 && <p className="text-xs text-gray-400">No matches</p>}
                        <div className="grid grid-cols-2 gap-2">
                          {visible.map(function (st) {
                            var isChecked = editExpenseSubTypeIds.includes(st.id)
                            var parentType = expenseTypes.find(function (t) { return t.id === st.expense_type_id })
                            return (
                              <label key={st.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                                <input type="checkbox" checked={isChecked} onChange={function () { toggleExpenseSubTypeId(st.id) }}
                                  className="w-4 h-4 accent-indigo-600" />
                                <span>{st.name} {parentType ? <span className="text-[10px] text-gray-400">({parentType.name})</span> : ''}</span>
                              </label>
                            )
                          })}
                        </div>
                      </div>
                    </div>
                  )
                })()}
              </div>
            )}

            </div>)}

                {activePanel === 'inventory' && (<div className="space-y-4">
            {/* Sub-departments — inventory quick-picker */}
            {(function () {
              var invSubDepts = subDepartments.filter(function (sd) {
                if (!sd.active) return false
                return categories.some(function (c) { return c.sub_department_id === sd.id })
              })
              if (invSubDepts.length === 0) return null
              var onCount = invSubDepts.filter(function (sd) {
                var sdCatIds = categories.filter(function (c) { return c.sub_department_id === sd.id }).map(function (c) { return c.id })
                return sdCatIds.length > 0 && sdCatIds.every(function (id) { return editCatIds.indexOf(id) !== -1 })
              }).length
              return (
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-sm font-medium text-gray-700">Assigned Sub-departments</label>
                    <span className="text-[11px] text-gray-500">{onCount} of {invSubDepts.length}</span>
                  </div>
                  <p className="text-[11px] text-gray-400 mb-2">Selecting a sub-department auto-assigns its categories and sub-categories.</p>
                  <div className="bg-gray-50 rounded-lg p-3 max-h-40 overflow-y-auto">
                    <div className="grid grid-cols-2 gap-2">
                      {invSubDepts.map(function (sd) {
                        var sdCatIds = categories.filter(function (c) { return c.sub_department_id === sd.id }).map(function (c) { return c.id })
                        var isChecked = sdCatIds.length > 0 && sdCatIds.every(function (id) { return editCatIds.indexOf(id) !== -1 })
                        var parentDept = departments.find(function (d) { return d.id === sd.department_id })
                        return (
                          <label key={sd.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                            <input type="checkbox" checked={isChecked}
                              onChange={function () { toggleInventorySubDeptId(sd.id) }}
                              className="w-4 h-4 accent-indigo-600" />
                            <span>{sd.name} <span className="text-[10px] text-gray-400">({sdCatIds.length}{parentDept ? ' · ' + parentDept.name : ''})</span></span>
                          </label>
                        )
                      })}
                    </div>
                  </div>
                </div>
              )
            })()}

            {/* Categories — inventory access */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-sm font-medium text-gray-700">Assigned Categories</label>
                <span className="text-[11px] text-gray-500">{editCatIds.length} of {categories.length}</span>
              </div>
              <p className="text-[11px] text-gray-400 mb-2">Inventory categories this user can see and act on.</p>
              <input type="text" value={catFilter} onChange={function (e) { setCatFilter(e.target.value) }}
                placeholder={"Search " + categories.length + " categories..."}
                className="w-full mb-2 px-2 py-1.5 border border-gray-200 rounded-md text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500" />
              {(function () {
                var visible = categories.filter(function (c) { return !catFilter || c.name.toLowerCase().indexOf(catFilter.toLowerCase()) !== -1 })
                var allVisibleOn = visible.length > 0 && visible.every(function (c) { return editCatIds.includes(c.id) })
                return (
                  <div>
                    <div className="flex gap-3 mb-1 text-[11px] text-indigo-600">
                      <button type="button" onClick={function () { visible.forEach(function (c) { if (!editCatIds.includes(c.id)) toggleCatId(c.id) }) }}
                        disabled={allVisibleOn}
                        className="hover:underline disabled:text-gray-300 disabled:no-underline">Select all{catFilter ? ' visible' : ''}</button>
                      <button type="button" onClick={function () { visible.forEach(function (c) { if (editCatIds.includes(c.id)) toggleCatId(c.id) }) }}
                        className="hover:underline">Clear{catFilter ? ' visible' : ''}</button>
                    </div>
                    <div className="bg-gray-50 rounded-lg p-3 max-h-48 overflow-y-auto">
                      {visible.length === 0 && <p className="text-xs text-gray-400">No matches</p>}
                      <div className="grid grid-cols-2 gap-2">
                        {visible.map(function (cat) {
                          var isChecked = editCatIds.includes(cat.id)
                          return (
                            <label key={cat.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                              <input type="checkbox" checked={isChecked}
                                onChange={function () { toggleCatId(cat.id) }}
                                className="w-4 h-4 accent-indigo-600" />
                              <span>{cat.name}</span>
                            </label>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                )
              })()}
            </div>

            {/* Sub-categories */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-sm font-medium text-gray-700">
                  Assigned Sub-categories
                  {editCatIds.length > 0 && <span className="text-xs text-gray-400 ml-1 font-normal">(filtered by selected categories)</span>}
                </label>
                <span className="text-[11px] text-gray-500">{editSubCatIds.length} of {filteredSubCats.length}</span>
              </div>
              <input type="text" value={subCatFilter} onChange={function (e) { setSubCatFilter(e.target.value) }}
                placeholder="Search sub-categories..."
                className="w-full mb-2 px-2 py-1.5 border border-gray-200 rounded-md text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500" />
              {(function () {
                var visible = filteredSubCats.filter(function (sc) { return !subCatFilter || sc.name.toLowerCase().indexOf(subCatFilter.toLowerCase()) !== -1 })
                var allVisibleOn = visible.length > 0 && visible.every(function (sc) { return editSubCatIds.includes(sc.id) })
                return (
                  <div>
                    <div className="flex gap-3 mb-1 text-[11px] text-indigo-600">
                      <button type="button" onClick={function () { visible.forEach(function (sc) { if (!editSubCatIds.includes(sc.id)) toggleSubCatId(sc.id) }) }}
                        disabled={allVisibleOn}
                        className="hover:underline disabled:text-gray-300 disabled:no-underline">Select all{subCatFilter ? ' visible' : ''}</button>
                      <button type="button" onClick={function () { visible.forEach(function (sc) { if (editSubCatIds.includes(sc.id)) toggleSubCatId(sc.id) }) }}
                        className="hover:underline">Clear{subCatFilter ? ' visible' : ''}</button>
                    </div>
                    <div className="bg-gray-50 rounded-lg p-3 max-h-48 overflow-y-auto">
                      {visible.length === 0 && <p className="text-xs text-gray-400">No matches</p>}
                      <div className="grid grid-cols-2 gap-2">
                        {visible.map(function (sc) {
                          var isChecked = editSubCatIds.includes(sc.id)
                          var parentCat = categories.find(function (c) { return c.id === sc.category_id })
                          return (
                            <label key={sc.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                              <input type="checkbox" checked={isChecked}
                                onChange={function () { toggleSubCatId(sc.id) }}
                                className="w-4 h-4 accent-indigo-600" />
                              <span>{sc.name} {parentCat ? <span className="text-[10px] text-gray-400">({parentCat.name})</span> : ''}</span>
                            </label>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                )
              })()}
            </div>
            </div>)}

                {activePanel === 'reviewScopes' && (<div className="space-y-4">
            <p className="text-[11px] text-gray-400">
              Narrows what this user sees in the Reviews inbox for domains they hold a review.* permission for.
              Leave a picker empty to see everything in that dimension — these are additive filters, not required fields.
            </p>

            {/* Expense types */}
            {expenseTypes.length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-sm font-medium text-gray-700">Expense Types</label>
                  <span className="text-[11px] text-gray-500">{editReviewScopes.expense_types.length === 0 ? 'All' : editReviewScopes.expense_types.length + ' selected'}</span>
                </div>
                <input type="text" value={reviewExpTypeSearch} onChange={function (e) { setReviewExpTypeSearch(e.target.value) }}
                  placeholder={"Search " + expenseTypes.length + " types..."}
                  className="w-full mb-2 px-2 py-1.5 border border-gray-200 rounded-md text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500" />
                {(function () {
                  var visible = expenseTypes.filter(function (et) { return !reviewExpTypeSearch || et.name.toLowerCase().indexOf(reviewExpTypeSearch.toLowerCase()) !== -1 })
                  return (
                    <div className="bg-gray-50 rounded-lg p-3 max-h-40 overflow-y-auto">
                      {visible.length === 0 && <p className="text-xs text-gray-400">No matches</p>}
                      <div className="grid grid-cols-2 gap-2">
                        {visible.map(function (et) {
                          var isChecked = editReviewScopes.expense_types.indexOf(et.id) !== -1
                          return (
                            <label key={et.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                              <input type="checkbox" checked={isChecked} onChange={function () { toggleReviewScopeValue('expense_types', et.id) }}
                                className="w-4 h-4 accent-indigo-600" />
                              <span>{et.icon ? et.icon + ' ' : ''}{et.name}</span>
                            </label>
                          )
                        })}
                      </div>
                    </div>
                  )
                })()}
              </div>
            )}

            {/* Categories */}
            {categories.length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-sm font-medium text-gray-700">Categories</label>
                  <span className="text-[11px] text-gray-500">{editReviewScopes.categories.length === 0 ? 'All' : editReviewScopes.categories.length + ' selected'}</span>
                </div>
                <div className="bg-gray-50 rounded-lg p-3 max-h-40 overflow-y-auto">
                  <div className="grid grid-cols-2 gap-2">
                    {categories.map(function (c) {
                      var isChecked = editReviewScopes.categories.indexOf(c.id) !== -1
                      return (
                        <label key={c.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                          <input type="checkbox" checked={isChecked} onChange={function () { toggleReviewScopeValue('categories', c.id) }}
                            className="w-4 h-4 accent-indigo-600" />
                          <span>{c.name}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* Departments — stored as name strings, not ids */}
            {departments.length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-semibold text-gray-700">Departments</label>
                  <span className="text-[10px] text-gray-400">{editReviewScopes.departments.length === 0 ? 'All' : editReviewScopes.departments.length + ' selected'}</span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {departments.map(function (d) {
                    var on = editReviewScopes.departments.indexOf(d.name) !== -1
                    return (
                      <button key={d.id} type="button" onClick={function () { toggleReviewScopeValue('departments', d.name) }}
                        className={"px-2 py-0.5 rounded-md border transition-colors " +
                          (on ? "bg-indigo-100 border-indigo-300 text-indigo-800 font-semibold" : "bg-white border-gray-200 text-gray-500 hover:bg-gray-50")}
                        style={{ fontSize: '11px' }}>
                        {d.name}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Vendors */}
            {vendors.length > 0 && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-sm font-medium text-gray-700">Vendors</label>
                  <span className="text-[11px] text-gray-500">{editReviewScopes.vendor_ids.length === 0 ? 'All' : editReviewScopes.vendor_ids.length + ' selected'}</span>
                </div>
                <input type="text" value={reviewVendorSearch} onChange={function (e) { setReviewVendorSearch(e.target.value) }}
                  placeholder={"Search " + vendors.length + " vendors..."}
                  className="w-full mb-2 px-2 py-1.5 border border-gray-200 rounded-md text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500" />
                {(function () {
                  var visible = vendors.filter(function (v) { return !reviewVendorSearch || v.name.toLowerCase().indexOf(reviewVendorSearch.toLowerCase()) !== -1 })
                  return (
                    <div className="bg-gray-50 rounded-lg p-3 max-h-40 overflow-y-auto">
                      {visible.length === 0 && <p className="text-xs text-gray-400">No matches</p>}
                      <div className="grid grid-cols-2 gap-2">
                        {visible.map(function (v) {
                          var isChecked = editReviewScopes.vendor_ids.indexOf(v.id) !== -1
                          return (
                            <label key={v.id} className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
                              <input type="checkbox" checked={isChecked} onChange={function () { toggleReviewScopeValue('vendor_ids', v.id) }}
                                className="w-4 h-4 accent-indigo-600" />
                              <span>{v.name}</span>
                            </label>
                          )
                        })}
                      </div>
                    </div>
                  )
                })()}
              </div>
            )}
            </div>)}

                {activePanel === 'permissions' && (<div>
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="block text-sm font-medium text-gray-700">Permissions</label>
                {(function () {
                  var tpl = roleDefaultsMap[editRole]
                  if (!tpl) return null
                  var tplMobileCount  = (tpl.mobile  || []).length
                  var tplDesktopCount = (tpl.desktop || []).length
                  if (tplMobileCount === 0 && tplDesktopCount === 0) return null
                  var sameMobile  = tplMobileCount  === editValue.mobile.length  && tpl.mobile.every(function  (k) { return editValue.mobile.indexOf(k)  >= 0 })
                  var sameDesktop = tplDesktopCount === editValue.desktop.length && tpl.desktop.every(function (k) { return editValue.desktop.indexOf(k) >= 0 })
                  var sameScopes  = JSON.stringify(tpl.scopes || {}) === JSON.stringify(editValue.scopes || {})
                  if (sameMobile && sameDesktop && sameScopes) {
                    return <span className="text-[10px] text-green-600 font-semibold">✓ Matches {editRole} defaults</span>
                  }
                  return (
                    <button type="button"
                      onClick={async function () {
                        if (!(await appConfirm('Overwrite current permissions with the "' + editRole + '" role template? Individual toggles you set will be lost.'))) return
                        var nextMobile = (tpl.mobile || []).slice()
                        var nextDesktop = (tpl.desktop || []).slice()
                        if (nextMobile.indexOf('personal.profile')  === -1) nextMobile.push('personal.profile')
                        if (nextDesktop.indexOf('personal.profile') === -1) nextDesktop.push('personal.profile')
                        setEditValue({ mobile: nextMobile, desktop: nextDesktop, scopes: Object.assign({}, tpl.scopes || {}) })
                      }}
                      className="text-[11px] font-bold text-indigo-600 bg-indigo-50 border border-indigo-200 px-2.5 py-1 rounded-md hover:bg-indigo-100 transition-colors">
                      ⚡ Apply {editRole} defaults ({tplMobileCount}m / {tplDesktopCount}d)
                    </button>
                  )
                })()}
              </div>
              {venues.length > 0 && (
                <div className="mb-3 bg-gray-50 border border-gray-200 rounded-lg p-2.5">
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="block text-xs font-semibold text-gray-700">Venue access</label>
                    <span className="text-[10px] text-gray-400">
                      {editVenueIds.length === 0 ? 'No restriction' : editVenueIds.length + ' selected'}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {venues.map(function (v) {
                      var on = editVenueIds.indexOf(v.id) >= 0
                      return (
                        <button key={v.id} type="button"
                          onClick={function () {
                            if (on) {
                              setEditVenueIds(editVenueIds.filter(function (id) { return id !== v.id }))
                            } else {
                              setEditVenueIds(editVenueIds.concat([v.id]))
                            }
                          }}
                          className={"px-2 py-0.5 rounded-md border transition-colors " +
                            (on
                              ? "bg-indigo-100 border-indigo-300 text-indigo-800 font-semibold"
                              : "bg-white border-gray-200 text-gray-500 hover:bg-gray-50")}
                          style={{ fontSize: '11px' }}>
                          {v.code || v.name}
                        </button>
                      )
                    })}
                  </div>
                  <p className="text-[10px] text-gray-400 mt-1.5">
                    Restricts rows visible under any "My venue" scope chip below. Empty = all venues.
                  </p>
                </div>
              )}
              <PermMatrix value={editValue} onChange={setEditValue} />
            </div>
            </div>)}

                {activePanel === 'walletLock' && canManageWalletLock && (<div className="space-y-4">
                  <div className="bg-gray-50 rounded-lg p-3">
                    <p className="text-sm font-medium text-gray-800">
                      {editWalletLocked ? '🔒 This wallet is PIN-locked' : 'This wallet is not locked'}
                    </p>
                    <p className="text-xs text-gray-500 mt-1">
                      {editWalletLocked
                        ? 'Nobody — including ' + (editUser.name || 'this user') + ' — can see the balance or transaction history without entering this PIN. Once entered, it stays unlocked for 10 minutes.'
                        : 'Setting a PIN hides this wallet’s balance and transaction history from everyone, including ' + (editUser.name || 'this user') + ', until the right PIN is entered.'}
                    </p>
                  </div>
                  {!editWalletId && (
                    <p className="text-sm text-gray-400">This user has no wallet yet — nothing to lock.</p>
                  )}
                  {editWalletId && (<>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-1">{editWalletLocked ? 'Change PIN' : 'Set PIN'}</label>
                      <div className="flex gap-2">
                        <input type="text" inputMode="numeric" value={editPinInput}
                          onChange={function (e) { setEditPinInput(e.target.value) }}
                          placeholder="New PIN (min 4 characters)"
                          className="flex-1 border border-gray-300 rounded-md px-3 py-2 text-sm" style={{ fontSize: '16px' }} />
                        <button type="button" disabled={editPinBusy || !editPinInput.trim()} onClick={saveWalletPin}
                          className="px-3 py-2 rounded-md text-sm font-medium bg-indigo-600 text-white disabled:opacity-50 hover:bg-indigo-700 transition-colors">
                          Save
                        </button>
                      </div>
                    </div>
                    {editWalletLocked && (
                      <div className="flex items-center gap-2">
                        <button type="button" disabled={editPinBusy} onClick={revealWalletPin}
                          className="px-3 py-2 rounded-md text-sm font-medium bg-gray-100 text-gray-700 hover:bg-gray-200 transition-colors disabled:opacity-50">
                          Reveal current PIN
                        </button>
                        <button type="button" disabled={editPinBusy} onClick={removeWalletLock}
                          className="px-3 py-2 rounded-md text-sm font-medium text-red-600 hover:bg-red-50 transition-colors disabled:opacity-50">
                          Remove lock
                        </button>
                      </div>
                    )}
                    {editPinRevealed && (
                      <p className="text-sm font-mono bg-amber-50 border border-amber-200 rounded-md px-3 py-2 text-amber-800">
                        Current PIN: <span className="font-bold tracking-widest">{editPinRevealed}</span>
                      </p>
                    )}
                    {editPinMsg && <p className="text-sm text-gray-600">{editPinMsg}</p>}
                  </>)}
                </div>)}
              </div>
              {/* Universal bottom */}
              <div className="border-t border-gray-200 bg-white p-3 space-y-3 flex-shrink-0">
            {/* Active toggle — only for signed-in users */}
            {editUser._source !== 'approved' && (
              <div className="flex items-center justify-between bg-gray-50 rounded-lg p-3">
                <span className="text-sm font-medium text-gray-700">Account Active</span>
                <button type="button" onClick={function () { setEditActive(!editActive) }}
                  className={"px-3 py-1 text-sm font-medium rounded-full transition-colors " +
                    (editActive ? "bg-green-100 text-green-700" : "bg-red-100 text-red-700")}>
                  {editActive ? 'Active' : 'Inactive'}
                </button>
              </div>
            )}
            {editUser._source === 'approved' && (
              <div className="bg-blue-50 border border-blue-200 rounded-lg p-3">
                <p className="text-xs text-blue-700 font-medium">This user hasn't signed in yet. Settings will apply when they first sign in with Google.</p>
              </div>
            )}

            {error && (
              <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-md px-3 py-2">{error}</div>
            )}

            <div className="flex gap-3 justify-between pt-1">
              {/* Delete — left side */}
              {deleteConfirm === editUser.id ? (
                <div className="flex gap-2 items-center">
                  <span className="text-xs text-red-600">Sure?</span>
                  <button type="button" onClick={function () { deleteUser(editUser.id) }}
                    className="px-3 py-1.5 text-xs text-white bg-red-600 rounded-md hover:bg-red-700 font-medium">
                    Yes, Delete
                  </button>
                  <button type="button" onClick={function () { setDeleteConfirm(null) }}
                    className="px-3 py-1.5 text-xs text-gray-600 bg-gray-100 rounded-md hover:bg-gray-200">
                    No
                  </button>
                </div>
              ) : (
                <button type="button" onClick={function () { setDeleteConfirm(editUser.id) }}
                  className="px-3 py-1.5 text-xs text-red-500 border border-red-200 rounded-md hover:bg-red-50 transition-colors">
                  Delete User
                </button>
              )}
              {/* Save/Cancel — right side */}
              <div className="flex gap-3">
                <button type="button" onClick={function () { setEditUser(null) }}
                  className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-md hover:bg-gray-200 transition-colors">
                  Cancel
                </button>
                <button type="submit" disabled={saving}
                  className="px-4 py-2 text-sm text-white bg-indigo-600 rounded-md hover:bg-indigo-700 disabled:opacity-50 transition-colors font-medium">
                  {saving ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </div>
              </div>
            </form>
          </div>
        )}
      </Modal>

      {/* ═══ ADD USER MODAL ═══ */}
      <Modal open={addOpen} onClose={function () { setAddOpen(false) }} title="Add User">
        <form onSubmit={addUser} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Name</label>
            <input type="text" value={addName} onChange={function (e) { setAddName(e.target.value) }}
              placeholder="Full name"
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Email</label>
            <input type="email" value={addEmail} onChange={function (e) { setAddEmail(e.target.value) }}
              placeholder="user@ambria.in"
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Role</label>
            <SmartSelect value={addRole} onChange={function (e) { setAddRole(e.target.value) }}
              className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
              {roles.map(function (r) {
                return <option key={r} value={r}>{r.charAt(0).toUpperCase() + r.slice(1)}</option>
              })}
            </SmartSelect>
          </div>
          {error && (
            <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-md px-3 py-2">{error}</div>
          )}
          <div className="flex gap-3 justify-end">
            <button type="button" onClick={function () { setAddOpen(false) }}
              className="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-md hover:bg-gray-200 transition-colors">
              Cancel
            </button>
            <button type="submit" disabled={saving || !addName.trim() || !addEmail.trim()}
              className="px-4 py-2 text-sm text-white bg-indigo-600 rounded-md hover:bg-indigo-700 disabled:opacity-50 transition-colors font-medium">
              {saving ? 'Adding...' : 'Add User'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}

export default Users
