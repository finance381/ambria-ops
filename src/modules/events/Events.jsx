import SmartSelect from '../../components/ui/SmartSelect'
import { useState, useEffect, useMemo, useRef } from 'react'
import { supabase, getImageUrl, fetchAll } from '../../lib/supabase'
import { fetchContractBalancesBatch, fetchConsolidatedContractBalance, fetchLmsCollectedCached, settleAcrossChannels, sumBalances, reconciledDueDisplay } from '../../lib/contractBalance'
import { prepUpload, uploadWithRetry } from '../../lib/uploadHelper'
import ImageLightbox from '../../components/ui/ImageLightbox'
import { fetchPickableDepartments } from '../../lib/departments'
import { Badge } from '../../components/ui/Badge'
import { formatDate, formatDateTime, formatPaise, titleCase } from '../../lib/format'
import Modal from '../../components/ui/Modal'
import EventLedger from '../expenses/EventLedger'
import { hasPerm } from '../../lib/permissions'
import { useReferenceData } from '../../lib/referenceData.jsx'
import QuickSendDrawer from '../../components/broadcast/QuickSendDrawer'
import SubscriberCard from '../../components/ui/SubscriberCard'
import Icon from '../../components/ui/Icon'
import { appConfirm } from '../../components/ui/AppDialog'
import EventDatePicker from '../../components/ui/EventDatePicker'
import VoiceInput from '../../components/ui/VoiceInput'
import SearchDropdown from '../../components/ui/SearchDropdown'
import GroupPnL from './GroupPnL'

var lastSyncTime = 0
var SYNC_COOLDOWN = 5 * 60 * 1000
var DAY_GAP = 3

function daysBetween(a, b) {
  var d1 = new Date(a); var d2 = new Date(b)
  return Math.abs(Math.round((d2 - d1) / (1000 * 60 * 60 * 24)))
}

// contract_type is LMS's own indoor/outdoor flag (its raw field is literally
// called lead_type, "I" or "O" — see sync-events' mapRow), not a contract
// classification — decode it rather than show the bare letter.
function venueTypeLabel(v) {
  return v === 'I' ? 'Indoor' : v === 'O' ? 'Outdoor' : v
}

function groupEvents(events) {
  var sorted = events.slice().sort(function (a, b) {
    return new Date(a.function_date || a.contract_date || 0) - new Date(b.function_date || b.contract_date || 0)
  })

  var buckets = {}
  sorted.forEach(function (e) {
    var key = ((e.client_name || '').toLowerCase().trim()) + '||' + ((e.contact_number || '').trim())
    if (!buckets[key]) buckets[key] = []
    buckets[key].push(e)
  })

  var groups = []
  Object.keys(buckets).forEach(function (key) {
    var list = buckets[key]
    var cluster = [list[0]]
    for (var i = 1; i < list.length; i++) {
      var prev = list[i - 1].function_date || list[i - 1].contract_date
      var curr = list[i].function_date || list[i].contract_date
      if (prev && curr && daysBetween(prev, curr) <= DAY_GAP) {
        cluster.push(list[i])
      } else {
        groups.push(cluster)
        cluster = [list[i]]
      }
    }
    groups.push(cluster)
  })

  var todayStart = new Date(); todayStart.setHours(0, 0, 0, 0); var todayMs = todayStart.getTime()
  groups.sort(function (a, b) {
    var aMax = Math.max.apply(null, a.map(function (e) { return new Date(e.function_date || e.contract_date || 0).getTime() }))
    var bMax = Math.max.apply(null, b.map(function (e) { return new Date(e.function_date || e.contract_date || 0).getTime() }))
    var aUp = aMax >= todayMs
    var bUp = bMax >= todayMs
    if (!aUp && bUp) return -1
    if (aUp && !bUp) return 1
    return aMax - bMax
  })

  return groups.map(function (functions) {
    var dates = functions.map(function (f) { return f.function_date || f.contract_date }).filter(Boolean).sort()
    var totalPlates = functions.reduce(function (sum, f) { return sum + (f.total_plates || 0) }, 0)
    return {
      isUpcoming: Math.max.apply(null, functions.map(function (f) { return new Date(f.function_date || f.contract_date || 0).getTime() })) >= todayMs,
      id: functions.map(function (f) { return f.id }).join('-'),
      client_name: functions[0].client_name || '—',
      contact_person: functions[0].contact_person || '',
      contact_number: functions[0].contact_number || '',
      date_start: dates[0] || null,
      date_end: dates[dates.length - 1] || null,
      venues: [...new Set(functions.map(function (f) { return f.venue_name }).filter(Boolean))],
      location: functions[0].location || '',
      function_count: functions.length,
      total_plates: totalPlates,
      functions: functions,
    }
  })
}

function Events({ profile }) {
  var [events, setEvents] = useState([])
  var [loading, setLoading] = useState(true)
  var [syncing, setSyncing] = useState(false)
  var [syncMsg, setSyncMsg] = useState('')
  var [selectedGroup, setSelectedGroup] = useState(null)
  var [selectedFunction, setSelectedFunction] = useState(null)
  var [search, setSearch] = useState('')
  var [venueFilter, setVenueFilter] = useState('')
  var [deptFilter, setDeptFilter] = useState('')
  var [salesFilter, setSalesFilter] = useState('')
  // Defaults to 2 days before today (not an empty, unbounded floor) so the
  // list opens on what's actually relevant -- recent/upcoming -- rather than
  // its entire history. Only an untouched default is allowed to silently
  // narrow what's fetched: the moment the user searches or picks a date of
  // their own, dateFromIsDefault flips false and this floor behaves exactly
  // like any other explicit filter (visible, counted, clearable) -- never an
  // invisible one a search can quietly come up empty against (the exact bug
  // already fixed on this screen and on ContractList.jsx's own date floor).
  var [dateFrom, setDateFrom] = useState(function () {
    var d = new Date()
    d.setDate(d.getDate() - 2)
    return d.toISOString().slice(0, 10)
  })
  var [dateFromIsDefault, setDateFromIsDefault] = useState(true)
  var [dateTo, setDateTo] = useState('')
  var [tentativeFilter, setTentativeFilter] = useState('')
  var [showFunctionLedger, setShowFunctionLedger] = useState(false)
  var [departments, setDepartments] = useState([])
  var [page, setPage] = useState(1)
  var [perPage, setPerPage] = useState(24)
  var [filtersOpen, setFiltersOpen] = useState(false)
  var [extraPlateSummary, setExtraPlateSummary] = useState(null)
  var [linkedProjects, setLinkedProjects] = useState([])
  // Past Events' own Balance status chip -- group.id -> reconciledDueDisplay
  // result (ContractList.jsx's own live-reconciled settled/due/surplus read,
  // same function, not a re-implementation). Absent or null both mean
  // "nothing to show yet" (still loading, or a contract in the group
  // couldn't be read) -- the chip stays hidden either way rather than ever
  // guessing.
  var [groupBalances, setGroupBalances] = useState({})
  // Bumped whenever the underlying money could have changed -- a fresh
  // loadEvents (including the silent post-sync one on mount) or a Function
  // Add-on save/delete -- so the balance effect below re-runs even when
  // pagedIdsKey itself (just the visible groups' ids) hasn't changed.
  var [balanceRefresh, setBalanceRefresh] = useState(0)
  // Function Add-on: a simple line-item charge tagged to one function (not a
  // whole separate Decor/Entertainment contract) -- ContractList.jsx folds
  // these into that contract's Total Deal/collection needed the same way it
  // already folds in a linked add-on contract's package amount.
  var [functionAddons, setFunctionAddons] = useState([])
  var [addonModalOpen, setAddonModalOpen] = useState(false)
  var [editingAddon, setEditingAddon] = useState(null)
  var [addonName, setAddonName] = useState('')
  var [addonQty, setAddonQty] = useState('')
  var [addonRate, setAddonRate] = useState('')
  var [addonAmount, setAddonAmount] = useState('')
  var [addonDesc, setAddonDesc] = useState('')
  // Add-mode only (never used while editing an existing one): add-ons queued
  // with "+ Add another" below, not yet sent to the server -- so entering a
  // handful in one sitting doesn't mean reopening this modal once per line.
  // All queued here plus whatever's left in the form get sent together when
  // Save is pressed.
  var [pendingAddons, setPendingAddons] = useState([])
  // Delete confirmation with a mandatory reason, separate from appConfirm
  // (a plain yes/no) since this needs a text field.
  var [deletingAddon, setDeletingAddon] = useState(null)
  var [deleteAddonReason, setDeleteAddonReason] = useState('')
  var [deletingAddonSaving, setDeletingAddonSaving] = useState(false)
  var [deleteAddonError, setDeleteAddonError] = useState('')
  // Which of rate/amount the user last typed into directly -- qty changing
  // re-derives whichever one ISN'T this, same direction the user already
  // picked (enter qty+rate -> amount fills; enter qty+amount -> rate fills).
  var [addonDriver, setAddonDriver] = useState('rate')
  var [addonSaving, setAddonSaving] = useState(false)
  var [addonError, setAddonError] = useState('')
  // One optional photo per add-on. addonImageFile/addonImagePreview hold a
  // newly-picked file for whatever's currently typed in the form (not yet
  // queued or saved) -- a queued item (pendingAddons) carries its own
  // image_file/image_preview instead, same shape, set at queue time.
  // addonRemoveImage is edit-mode only: "clear the existing image_path",
  // distinct from "no new file chosen" (which leaves it untouched).
  var [addonImageFile, setAddonImageFile] = useState(null)
  var [addonImagePreview, setAddonImagePreview] = useState('')
  var [addonRemoveImage, setAddonRemoveImage] = useState(false)
  var [addonLightboxUrl, setAddonLightboxUrl] = useState(null)
  var refData = useReferenceData()
  var venueMap = useMemo(function () {
    var m = {}
    refData.venues.filter(function (v) { return v.active }).forEach(function (v) { if (v.name) m[v.name] = v.code })
    return m
  }, [refData.venues])

  var isAdmin = hasPerm(profile?.permsNew, 'events.list')
  var permsNew = profile?.permsNew || []
  // Who can trigger a sync (role, enforced server-side by sync-events itself)
  // is also who controls who gets pushed when that sync finds a new contract.
  var canManageSync = profile?.role === 'admin' || profile?.role === 'auditor'
  var [showSyncSettings, setShowSyncSettings] = useState(false)
  var [syncAllProfiles, setSyncAllProfiles] = useState([])
  var [syncSubscriberIds, setSyncSubscriberIds] = useState([])
  var [syncSubscriberBaseline, setSyncSubscriberBaseline] = useState([])
  var canQuickSend = hasPerm(permsNew, 'broadcast.quicksend')
  var canMergeEvents = hasPerm(permsNew, 'events.list.merge')
  var canAddFunctionAddon = hasPerm(permsNew, 'events.list.addon')
  // Editing an existing add-on's details (not adding a new one, not
  // deleting) is admin-only -- the user's own call.
  var canEditFunctionAddon = canAddFunctionAddon && profile?.role === 'admin'
  // the client popup's combined P&L is for finance/admin only
  var canSeePnL = hasPerm(permsNew, 'finance.ledgers.event') || hasPerm(permsNew, 'admin.dashboard')
  var [quickSendGroup, setQuickSendGroup] = useState(null)
  var [mergeSearch, setMergeSearch] = useState('')
  var [mergeResults, setMergeResults] = useState([])
  var [mergeSearching, setMergeSearching] = useState(false)
  var [mergeTargetId, setMergeTargetId] = useState(null)
  var [mergeSaving, setMergeSaving] = useState(false)

  useEffect(function () {
    if (!selectedFunction) { setExtraPlateSummary(null); return }
    var fid = selectedFunction.id
    Promise.all([
      supabase.from('extra_plate_issues').select('plates_count, status').eq('event_id', fid),
      supabase.from('extra_plate_collections').select('extras_charged, plates_returned, total_paise, discount_paise, status').eq('event_id', fid),
    ]).then(function (res) {
      var epIssues = res[0].data || []
      var epColls = res[1].data || []
      var eps = {
        issued_active: 0, issued_cancelled: 0,
        charged_active: 0, returned_active: 0, waste_active: 0,
        net_paise: 0, discount_paise: 0,
        collections_active: 0, collections_cancelled: 0
      }
      epIssues.forEach(function (r) {
        if (r.status === 'active') { eps.issued_active += Number(r.plates_count || 0) }
        else if (r.status === 'cancelled') { eps.issued_cancelled += 1 }
      })
      epColls.forEach(function (r) {
        if (r.status !== 'active' && r.status !== null && r.status !== undefined && r.status !== '') {
          eps.collections_cancelled += 1
          return
        }
        // Only 'active' (or default) rows count toward totals
        var charged = Number(r.extras_charged || 0)
        var returned = Number(r.plates_returned || 0)
        eps.charged_active += charged
        eps.net_paise += Number(r.total_paise || 0) - Number(r.discount_paise || 0)
        eps.discount_paise += Number(r.discount_paise || 0)
        eps.collections_active += 1
        if (charged === 0) { eps.waste_active += returned }      // waste-only entry
        else { eps.returned_active += returned }                  // returns reconciled against a charge
      })
      setExtraPlateSummary(eps)
    })
  }, [selectedFunction])

  function loadFunctionAddons(eventId) {
    return supabase.from('event_addons').select('*').eq('event_id', eventId).is('deleted_at', null)
      .order('created_at').then(function (res) { setFunctionAddons(res.data || []) })
  }

  useEffect(function () {
    if (!selectedFunction) { setFunctionAddons([]); return }
    loadFunctionAddons(selectedFunction.id)
  }, [selectedFunction])

  function resetAddonForm() {
    setEditingAddon(null)
    setAddonName(''); setAddonQty(''); setAddonRate(''); setAddonAmount(''); setAddonDesc('')
    setAddonDriver('rate'); setAddonError('')
    if (addonImagePreview) { try { URL.revokeObjectURL(addonImagePreview) } catch (_) {} }
    setAddonImageFile(null); setAddonImagePreview(''); setAddonRemoveImage(false)
    pendingAddons.forEach(function (a) { if (a.image_preview) { try { URL.revokeObjectURL(a.image_preview) } catch (_) {} } })
    setPendingAddons([])
  }

  function onPickAddonImage(e) {
    var f = (e.target.files || [])[0]
    e.target.value = ''
    if (!f) return
    if (addonImagePreview) { try { URL.revokeObjectURL(addonImagePreview) } catch (_) {} }
    setAddonImageFile(f)
    setAddonImagePreview(URL.createObjectURL(f))
    setAddonRemoveImage(false)
  }

  // Clears whatever's showing for the CURRENT form slot -- a newly-picked
  // file (not yet queued/saved) just goes away; an existing saved image
  // (edit mode) is instead flagged for removal on save, so a mistaken
  // click can still be undone by re-picking a file before Save is pressed.
  function clearAddonImage() {
    if (addonImagePreview) { try { URL.revokeObjectURL(addonImagePreview) } catch (_) {} }
    setAddonImageFile(null); setAddonImagePreview('')
    if (editingAddon && editingAddon.image_path) setAddonRemoveImage(true)
  }

  function validateAddonFields(name, qty, rate, amount, description) {
    var qtyNum = Number(qty)
    var rateNum = Number(rate)
    var amountNum = Number(amount)
    if (!name.trim()) return 'Name is required'
    if (!qty || isNaN(qtyNum) || qtyNum <= 0) return 'Enter a valid qty'
    if (rate === '' || isNaN(rateNum)) return 'Enter a valid rate'
    if (amount === '' || isNaN(amountNum)) return 'Enter a valid amount'
    if (!description.trim()) return 'Description is required'
    return null
  }

  // Queues the currently-filled-in line and clears the form for the next
  // one, without touching the server or closing the modal.
  function queueCurrentAddon() {
    var err = validateAddonFields(addonName, addonQty, addonRate, addonAmount, addonDesc)
    if (err) { setAddonError(err); return }
    setPendingAddons(function (prev) {
      return prev.concat([{
        name: addonName.trim(), qty: Number(addonQty),
        rate_paise: Math.round(Number(addonRate) * 100),
        amount_paise: Math.round(Number(addonAmount) * 100),
        description: addonDesc.trim(),
        image_file: addonImageFile, image_preview: addonImagePreview,
      }])
    })
    setAddonName(''); setAddonQty(''); setAddonRate(''); setAddonAmount(''); setAddonDesc('')
    setAddonDriver('rate'); setAddonError('')
    // Ownership of the preview URL (if any) moves to the queued item above --
    // the form's own slot just forgets it, it must not be revoked here.
    setAddonImageFile(null); setAddonImagePreview('')
  }

  function removeQueuedAddon(i) {
    setPendingAddons(function (prev) {
      var removed = prev[i]
      if (removed && removed.image_preview) { try { URL.revokeObjectURL(removed.image_preview) } catch (_) {} }
      return prev.filter(function (_, idx) { return idx !== i })
    })
  }

  function openAddAddon() {
    resetAddonForm()
    setAddonModalOpen(true)
  }

  function openEditAddon(a) {
    setEditingAddon(a)
    setAddonName(a.name)
    setAddonQty(String(a.qty))
    setAddonRate(String(a.rate_paise / 100))
    setAddonAmount(String(a.amount_paise / 100))
    setAddonDesc(a.description || '')
    setAddonDriver('rate')
    setAddonError('')
    setPendingAddons([])
    if (addonImagePreview) { try { URL.revokeObjectURL(addonImagePreview) } catch (_) {} }
    setAddonImageFile(null); setAddonImagePreview(''); setAddonRemoveImage(false)
    setAddonModalOpen(true)
  }

  // qty * rate -> amount, or amount / qty -> rate, whichever the OTHER field
  // is (addonDriver names which of rate/amount is the one the user is
  // actively typing — qty always re-derives the other one from it).
  function onAddonQtyChange(v) {
    setAddonQty(v)
    var qtyNum = Number(v)
    if (!qtyNum || qtyNum <= 0) return
    if (addonDriver === 'amount') {
      var amtNum = Number(addonAmount)
      if (addonAmount !== '' && !isNaN(amtNum)) setAddonRate(String(Math.round((amtNum / qtyNum) * 100) / 100))
    } else {
      var rateNum = Number(addonRate)
      if (addonRate !== '' && !isNaN(rateNum)) setAddonAmount(String(Math.round(qtyNum * rateNum * 100) / 100))
    }
  }
  function onAddonRateChange(v) {
    setAddonRate(v)
    setAddonDriver('rate')
    var qtyNum = Number(addonQty)
    var rateNum = Number(v)
    if (qtyNum > 0 && v !== '' && !isNaN(rateNum)) setAddonAmount(String(Math.round(qtyNum * rateNum * 100) / 100))
  }
  function onAddonAmountChange(v) {
    setAddonAmount(v)
    setAddonDriver('amount')
    var qtyNum = Number(addonQty)
    var amtNum = Number(v)
    if (qtyNum > 0 && v !== '' && !isNaN(amtNum)) setAddonRate(String(Math.round((amtNum / qtyNum) * 100) / 100))
  }

  // Compressed + uploaded to the shared `images` bucket, same convention as
  // every other item photo in this app (see AdminItems.jsx's own bulk image
  // import) -- idx only keeps two uploads in the same save from colliding on
  // the same millisecond, not a stable identity for anything else.
  async function uploadAddonImage(file, idx) {
    var compressed = await prepUpload(file, 150)
    var path = 'event-addons/' + selectedFunction.id + '_' + Date.now() + '_' + idx + '_' + Math.random().toString(36).slice(2, 7) + '.jpg'
    var up = await uploadWithRetry('images', path, compressed, { upsert: true, contentType: 'image/jpeg' })
    if (up.error) throw new Error(up.error.message || 'Image upload failed')
    return path
  }

  async function saveAddon() {
    if (addonSaving || !selectedFunction) return

    if (editingAddon) {
      var err = validateAddonFields(addonName, addonQty, addonRate, addonAmount, addonDesc)
      if (err) { setAddonError(err); return }
      setAddonSaving(true)
      setAddonError('')
      var newImagePath = null
      if (addonImageFile) {
        try { newImagePath = await uploadAddonImage(addonImageFile, 0) }
        catch (upErr) { setAddonSaving(false); setAddonError(upErr.message || 'Image upload failed'); return }
      }
      var oldImagePath = editingAddon.image_path
      var res = await supabase.rpc('fn_update_event_addon', {
        p_addon_id: editingAddon.id, p_name: addonName.trim(), p_qty: Number(addonQty),
        p_rate_paise: Math.round(Number(addonRate) * 100), p_amount_paise: Math.round(Number(addonAmount) * 100),
        p_description: addonDesc.trim(),
        p_image_path: newImagePath, p_remove_image: !newImagePath && addonRemoveImage,
      })
      setAddonSaving(false)
      if (res.error) { setAddonError(res.error.message || 'Save failed'); return }
      // Old image is now orphaned (replaced or explicitly removed) -- best
      // effort, never blocks a save that already succeeded.
      if (oldImagePath && oldImagePath !== newImagePath && (newImagePath || addonRemoveImage)) {
        try { await supabase.storage.from('images').remove([oldImagePath]) } catch (_) {}
      }
      setAddonModalOpen(false)
      resetAddonForm()
      loadFunctionAddons(selectedFunction.id)
      setBalanceRefresh(function (n) { return n + 1 })
      return
    }

    // Add mode: whatever's already queued, plus the form's current line if
    // the user filled it in but never clicked "+ Add another" for it.
    var batch = pendingAddons.slice()
    var hasCurrentInput = addonName.trim() || addonQty || addonRate || addonAmount || addonDesc.trim()
    if (hasCurrentInput) {
      var curErr = validateAddonFields(addonName, addonQty, addonRate, addonAmount, addonDesc)
      if (curErr) { setAddonError(curErr); return }
      batch.push({
        name: addonName.trim(), qty: Number(addonQty),
        rate_paise: Math.round(Number(addonRate) * 100),
        amount_paise: Math.round(Number(addonAmount) * 100),
        description: addonDesc.trim(),
        image_file: addonImageFile, image_preview: addonImagePreview,
      })
    }
    if (batch.length === 0) { setAddonError('Add at least one add-on'); return }

    setAddonSaving(true)
    setAddonError('')
    var failed = []
    for (var i = 0; i < batch.length; i++) {
      var item = batch[i]
      var imagePath = null
      if (item.image_file) {
        try { imagePath = await uploadAddonImage(item.image_file, i) }
        catch (upErr) { failed.push({ item: item, message: upErr.message || 'Image upload failed' }); continue }
      }
      var r = await supabase.rpc('fn_add_event_addon', {
        p_event_id: selectedFunction.id, p_name: item.name, p_qty: item.qty,
        p_rate_paise: item.rate_paise, p_amount_paise: item.amount_paise, p_description: item.description,
        p_image_path: imagePath,
      })
      if (r.error) failed.push({ item: item, message: r.error.message })
    }
    setAddonSaving(false)
    loadFunctionAddons(selectedFunction.id)
    setBalanceRefresh(function (n) { return n + 1 })
    if (failed.length > 0) {
      setPendingAddons(failed.map(function (f) { return f.item }))
      setAddonName(''); setAddonQty(''); setAddonRate(''); setAddonAmount(''); setAddonDesc('')
      setAddonImageFile(null); setAddonImagePreview('')
      setAddonError(failed.length + ' of ' + batch.length + ' failed: ' + failed[0].message + ' — the rest are back in the list below to retry.')
      return
    }
    setAddonModalOpen(false)
    resetAddonForm()
  }

  function openDeleteAddon(a) {
    setDeletingAddon(a)
    setDeleteAddonReason('')
    setDeleteAddonError('')
  }

  async function confirmDeleteAddon() {
    if (deletingAddonSaving || !deletingAddon) return
    if (!deleteAddonReason.trim()) { setDeleteAddonError('A reason is required'); return }
    setDeletingAddonSaving(true)
    setDeleteAddonError('')
    var res = await supabase.rpc('fn_delete_event_addon', { p_addon_id: deletingAddon.id, p_reason: deleteAddonReason.trim() })
    setDeletingAddonSaving(false)
    if (res.error) { setDeleteAddonError(res.error.message || 'Could not remove'); return }
    setFunctionAddons(function (prev) { return prev.filter(function (x) { return x.id !== deletingAddon.id }) })
    setDeletingAddon(null)
    setBalanceRefresh(function (n) { return n + 1 })
  }

  useEffect(function () {
    if (!selectedFunction) { setLinkedProjects([]); return }
    supabase.from('projects').select('id, project_code, name, status').eq('event_id', selectedFunction.id)
      .then(function (res) { setLinkedProjects(res.data || []) })
  }, [selectedFunction])
  var userEventDeptNames = (profile?.event_dept_ids || []).map(function (id) {
    var dept = departments.find(function (d) { return d.id === id })
    return dept ? dept.name : null
  }).filter(Boolean)
  var hasEventDeptFilter = !isAdmin && userEventDeptNames.length > 0

  // Used to silently cap the list to function_date >= today-5-days, so an
  // event aged out of view on its own with no way to find it again short of
  // knowing to widen "From" in Filters first -- same gap just fixed on the
  // Contracts tab (ContractList.jsx), confirmed live there with a search for
  // an older contract coming back empty despite the contract genuinely
  // existing. Removed: the list now fetches every event regardless of age
  // (fetchAll pages past PostgREST's 1000-row cap instead of the old single
  // .limit(2000), which would itself have silently truncated a full,
  // no-floor history). An explicit "From" date in Filters still narrows
  // what's fetched, it's just no longer forced on by default.
  var didMountRef = useRef(false)
  var loadEventsReqRef = useRef(0)
  useEffect(function () {
    loadEvents().then(function () {
      if (!didMountRef.current) {
        didMountRef.current = true
        if (Date.now() - lastSyncTime > SYNC_COOLDOWN) {
          syncFromLMS(true)
        }
      }
    })
  }, [dateFrom])

  async function loadEvents() {
    // A newer load (a changed "From" date, a fresh sync) can resolve before
    // a slower, already-in-flight earlier one -- without this, whichever
    // request happens to land LAST wins, even if it was the stale one,
    // silently reverting the list back to an older floor/date range.
    var ticket = ++loadEventsReqRef.current
    var eventsQuery = supabase
      .from('events_safe')
      .select('id, lms_event_id, contract_no, contract_date, function_date, department, contract_type, venue_name, location, contact_person, contact_number, event_name, client_name, session, catering, total_plates, complementary_plates, extra_plates_charge, balance_received, balance_bank, balance_amount, status, synced_at, created_user_name, is_tentative, pax, function_type, merged_into_id, total_amount_paise, net_amount_paise, lms_full_value')
      .is('merged_into_id', null)
      .order('function_date', { ascending: false })
    if (dateFrom) eventsQuery = eventsQuery.gte('function_date', dateFrom)
    try {
      var [eventsRows, deptRes] = await Promise.all([
        fetchAll(eventsQuery),
        fetchPickableDepartments(),
      ])
      if (loadEventsReqRef.current !== ticket) return
      setDepartments(deptRes.data || [])
      setEvents(eventsRows || [])
      setBalanceRefresh(function (n) { return n + 1 })
    } catch (e) {
      console.error('EVENTS_LOAD_FAIL', e)
      if (loadEventsReqRef.current === ticket) setEvents([])
    }
    if (loadEventsReqRef.current === ticket) setLoading(false)
  }

  async function syncFromLMS(silent) {
    if (syncing) return
    if (!silent) setSyncing(true)
    setSyncMsg('')
    try {
      var { data: sessionData } = await supabase.auth.getSession()
      var token = sessionData?.session?.access_token
      if (!token) { setSyncMsg('Not authenticated'); setSyncing(false); return }
      var anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY
      var res = await fetch(
        'https://ptksdithbytzrznplfiq.supabase.co/functions/v1/sync-events',
        { method: 'POST', headers: { 'Authorization': 'Bearer ' + token, 'apikey': anonKey, 'Content-Type': 'application/json' } }
      )
      var body = await res.json().catch(function () { return {} })
      if (!res.ok) {
        if (!silent) setSyncMsg('Sync failed: ' + (body.error || res.status))
      } else {
        lastSyncTime = Date.now()
        if (!silent) setSyncMsg('Synced ' + (body.synced || 0) + '/' + (body.total || 0) + ' events' + (body.errors ? ' (' + body.errors.length + ' dept errors)' : ''))
        loadEvents()
      }
    } catch (err) {
      if (!silent) setSyncMsg('Sync error: ' + err.message)
    }
    setSyncing(false)
  }

  function searchMergeTargets(q) {
    setMergeSearch(q)
    setMergeTargetId(null)
    if (!q || q.trim().length < 2) { setMergeResults([]); return }
    setMergeSearching(true)
    supabase.from('events_safe')
      .select('id, event_name, client_name, venue_name, function_date, contract_no')
      .eq('is_tentative', false)
      .ilike('client_name', '%' + q.trim() + '%')
      .order('function_date', { ascending: false })
      .limit(20)
      .then(function (res) {
        setMergeResults(res.data || [])
        setMergeSearching(false)
      })
  }

  useEffect(function () {
    if (!showSyncSettings) return
    supabase.from('profiles').select('id, name, email').order('name').then(function (res) { setSyncAllProfiles(res.data || []) })
    supabase.from('lms_sync_notification_subscribers').select('user_id').then(function (res) {
      var ids = (res.data || []).map(function (r) { return r.user_id })
      setSyncSubscriberIds(ids)
      setSyncSubscriberBaseline(ids)
    })
  }, [showSyncSettings])

  async function submitMerge() {
    if (mergeSaving || !selectedFunction || !mergeTargetId) return
    if (!(await appConfirm('Merge this tentative event into the selected event? This moves all its collections/ledger history and cannot be undone.'))) return
    setMergeSaving(true)
    var { error } = await supabase.rpc('fn_merge_events', {
      p_tentative_id: selectedFunction.id,
      p_target_id: mergeTargetId,
    })
    setMergeSaving(false)
    if (error) { alert('Merge failed: ' + error.message); return }
    setMergeSearch(''); setMergeResults([]); setMergeTargetId(null)
    setSelectedFunction(null)
    loadEvents()
  }

  var visibleEvents = hasEventDeptFilter
    ? events.filter(function (e) { return userEventDeptNames.includes(e.department) })
    : events
  var allGroups = useMemo(function () { return groupEvents(visibleEvents) }, [visibleEvents])

  var venueNames = [...new Set(events.map(function (e) { return e.venue_name }).filter(Boolean))]
  var salesNames = [...new Set(events.map(function (e) { return e.created_user_name }).filter(Boolean))].sort()

  var searchLower = search.toLowerCase()
  var filtered = allGroups.filter(function (g) {
    var matchSearch = !search ||
      g.client_name.toLowerCase().includes(searchLower) ||
      g.contact_person.toLowerCase().includes(searchLower) ||
      (g.contact_number || '').includes(search) ||
      g.location.toLowerCase().includes(searchLower) ||
      g.venues.some(function (v) { return v.toLowerCase().includes(searchLower) }) ||
      g.functions.some(function (f) {
        return (f.event_name || '').toLowerCase().includes(searchLower) ||
          (f.contract_no || '').includes(search)
      })
    var matchVenue = !venueFilter || g.venues.includes(venueFilter) ||
      g.functions.some(function (f) { return f.venue_name === venueFilter })
    var matchDept = !deptFilter || g.functions.some(function (f) { return f.department === deptFilter })
    var matchSales = !salesFilter || g.functions.some(function (f) { return f.created_user_name === salesFilter })
    var matchTentative = !tentativeFilter || (tentativeFilter === 'yes'
      ? g.functions.some(function (f) { return f.is_tentative })
      : g.functions.every(function (f) { return !f.is_tentative }))
    // A group spans date_start..date_end (its earliest to latest function) —
    // it matches when that span overlaps the picked range at all, so a
    // multi-day booking still shows up for a "From" that lands mid-event.
    var matchDate = (!dateFrom || !g.date_end || g.date_end >= dateFrom) &&
      (!dateTo || !g.date_start || g.date_start <= dateTo)
    return matchSearch && matchVenue && matchDept && matchSales && matchTentative && matchDate
  })

  var totalPages = Math.ceil(filtered.length / perPage)
  var paged = filtered.slice((page - 1) * perPage, page * perPage)
  var eventsFilterCount = [venueFilter, deptFilter, salesFilter, tentativeFilter, dateFrom, dateTo].filter(Boolean).length

  // The Balance chip's live-reconciled figure, same three stages and same
  // functions ContractList.jsx's own listBalances effect uses for its
  // Balance column -- not a re-implementation, just applied over a group
  // here instead of a single contract row there:
  //   1. fetchContractBalancesBatch (Ops-only, cheap -- one round trip for
  //      every distinct contract on the page) paints every group right away.
  //   2. A group spanning 2+ distinct contracts (e.g. Venue + Decor under
  //      the same client/date) gets fetchConsolidatedContractBalance instead
  //      -- stage 1 nets each contract SEPARATELY and would miss a real
  //      surplus on one contract covering a shortfall on another in the
  //      same deal (and folds in LMS's own payment history for free, same
  //      as stage 3 below does explicitly).
  //   3. Every other group stage 1 still called due gets topped up with
  //      LMS's own payment history before the status is treated as final --
  //      stage 1 is Ambria Ops' own money only, so a contract collected
  //      straight through LMS would otherwise show Pending forever.
  // Tentative/not-yet-synced contracts are excluded from all of this (see
  // distinctContractsOf) -- they have no real balance to reconcile yet, and
  // treating a missing figure as 0 would falsely read as Settled.
  var pagedIdsKey = paged.map(function (g) { return g.id }).join(',')
  useEffect(function () {
    if (!isAdmin) return
    var cancelled = false

    function distinctContractsOf(g) {
      var seen = {}
      var out = []
      g.functions.forEach(function (f) {
        if (f.is_tentative) return
        var key = (f.department || '') + '|' + (f.contract_no || f.id)
        if (seen[key]) return
        seen[key] = true
        out.push(f)
      })
      return out
    }

    var contractsByGroupId = {}
    var groupsToShow = paged.filter(function (g) {
      var list = distinctContractsOf(g)
      if (list.length === 0) return false
      contractsByGroupId[g.id] = list
      return true
    })
    if (groupsToShow.length === 0) { setGroupBalances({}); return }

    var allContracts = []
    groupsToShow.forEach(function (g) {
      contractsByGroupId[g.id].forEach(function (f) { allContracts.push({ id: f.id, contract_no: f.contract_no, department: f.department }) })
    })

    // Function Add-ons pool -- every function under each distinct contract,
    // fetched fresh by contract_no (not read off group.functions, which only
    // ever holds whatever the list's own search/date/dept filters happened
    // to load) -- same reasoning ContractList.jsx's own listBalances effect
    // already follows.
    var nos = []
    allContracts.forEach(function (c) { if (c.contract_no && nos.indexOf(c.contract_no) === -1) nos.push(c.contract_no) })
    var poolP = nos.length === 0 ? Promise.resolve({ data: [] })
      : supabase.from('events').select('id, contract_no, department').in('contract_no', nos).is('merged_into_id', null)

    Promise.all([fetchContractBalancesBatch(allContracts), poolP]).then(function (res) {
      if (cancelled) return
      var batchResults = res[0]
      var balByContractId = {}
      allContracts.forEach(function (c, i) { balByContractId[c.id] = batchResults[i] })

      var poolByKey = {}
      ;(res[1].data || []).forEach(function (e) {
        var key = e.contract_no + '|' + e.department
        ;(poolByKey[key] = poolByKey[key] || []).push(e.id)
      })
      var poolIdsByContractId = {}
      var addonEventIds = []
      allContracts.forEach(function (c) {
        var key = c.contract_no + '|' + c.department
        var ids = (c.contract_no && poolByKey[key] && poolByKey[key].length > 0) ? poolByKey[key] : [c.id]
        poolIdsByContractId[c.id] = ids
        ids.forEach(function (id) { if (addonEventIds.indexOf(id) === -1) addonEventIds.push(id) })
      })

      var addonsP = addonEventIds.length === 0 ? Promise.resolve({ data: [] })
        : supabase.from('event_addons').select('event_id, amount_paise').in('event_id', addonEventIds).is('deleted_at', null)

      addonsP.then(function (addonRes) {
        if (cancelled) return
        var addonTotalByEventId = {}
        ;(addonRes.data || []).forEach(function (a) { addonTotalByEventId[a.event_id] = (addonTotalByEventId[a.event_id] || 0) + Number(a.amount_paise || 0) })

        // Stage 1 -- cheap Ops-only balance, summed across each group's own
        // distinct contracts, painted right away. A contract the batch
        // couldn't read at all leaves the whole group unknown (hidden)
        // rather than silently treating a missing figure as 0.
        var next = {}
        var groupAddonsTotal = {}
        groupsToShow.forEach(function (g) {
          var list = contractsByGroupId[g.id]
          var bals = list.map(function (f) { return balByContractId[f.id] })
          // Computed before the missing-balance check below -- stage 2/3 both
          // read groupAddonsTotal even for a group stage 1 couldn't fully
          // resolve, and a group with an add-on due but an unreadable
          // contract balance must not silently net the add-on against 0.
          var addonsTotal = 0
          list.forEach(function (f) { (poolIdsByContractId[f.id] || [f.id]).forEach(function (eid) { addonsTotal += addonTotalByEventId[eid] || 0 }) })
          groupAddonsTotal[g.id] = addonsTotal
          if (bals.some(function (b) { return !b })) { next[g.id] = null; return }
          next[g.id] = reconciledDueDisplay(sumBalances(bals), addonsTotal)
        })
        setGroupBalances(function (prev) { return Object.assign({}, prev, next) })

        // Stage 2 -- multi-contract groups get the fully consolidated (and
        // LMS-reconciled) figure instead of stage 1's per-contract netting.
        var multiContractGroups = groupsToShow.filter(function (g) { return contractsByGroupId[g.id].length > 1 })
        var consolidatedOkIds = {}
        var consolidatedReady = multiContractGroups.length === 0 ? Promise.resolve() : Promise.all(multiContractGroups.map(function (g) {
          // Pass the full row, not just id/contract_no/department -- when a
          // contract's own pool re-query inside fetchConsolidatedContractBalance
          // errors or comes back empty, it falls back to treating this very
          // object as the contract's only row, and deriving its agreed-cash
          // target needs total_amount_paise/net_amount_paise/lms_full_value
          // from it (a thin id-only object would silently derive Rs 0 owed).
          // No lms_cancelled_at to pass through -- events_safe (this screen's
          // own source) already filters WHERE lms_cancelled_at IS NULL, so
          // every row reaching here is inherently live already.
          var primaries = contractsByGroupId[g.id].map(function (f) {
            return {
              id: f.id, contract_no: f.contract_no, department: f.department,
              total_amount_paise: f.total_amount_paise,
              net_amount_paise: f.net_amount_paise,
              lms_full_value: f.lms_full_value,
            }
          })
          return fetchConsolidatedContractBalance(primaries).then(function (r) {
            // A result missing even one of this group's contracts is worse
            // than stage 1's own figure (which already hides the group
            // entirely when a contract can't be read) -- better to keep
            // stage 1's figure than show a confidently wrong partial total.
            if (cancelled || !r || r.byContract.length !== primaries.length) return
            consolidatedOkIds[g.id] = true
            var d = reconciledDueDisplay(r.total, groupAddonsTotal[g.id] || 0)
            next[g.id] = d
            setGroupBalances(function (prev) { var row = {}; row[g.id] = d; return Object.assign({}, prev, row) })
          }).catch(function () { /* network/LMS hiccup -- this group just keeps its stage-1 figure */ })
        }))

        // Stage 3 -- every remaining (single-contract) group stage 1 still
        // called due gets LMS's own payment history folded in before the
        // status is treated as final.
        consolidatedReady.then(function () {
          if (cancelled) return
          var dueGroups = groupsToShow.filter(function (g) {
            if (consolidatedOkIds[g.id]) return false
            var d = next[g.id]
            return d && !d.settled
          })
          if (dueGroups.length === 0) return
          Promise.all(dueGroups.map(function (g) {
            var list = contractsByGroupId[g.id]
            return Promise.all(list.map(function (f) {
              return f.contract_no ? fetchLmsCollectedCached(f.contract_no, f.department) : Promise.resolve(null)
            })).then(function (lmsResults) {
              if (cancelled) return
              var bals = list.map(function (f, i) {
                var b = balByContractId[f.id]
                var lms = lmsResults[i]
                if (!b || !lms) return b
                var collCash = Number(b.collected_cash_paise || 0) + Number(lms.cash || 0)
                var collBank = Number(b.collected_bank_paise || 0) + Number(lms.bank || 0)
                var pending = settleAcrossChannels(Number(b.agreed_cash_paise || 0), collCash, Number(b.agreed_bank_paise || 0), collBank, Number(b.tax_amount_paise || 0))
                return Object.assign({}, b, {
                  collected_cash_paise: collCash, collected_bank_paise: collBank,
                  pending_cash_paise: pending.pending_cash_paise,
                  pending_bank_paise: pending.pending_bank_paise,
                  pending_tax_paise: pending.pending_tax_paise,
                })
              })
              var d = reconciledDueDisplay(sumBalances(bals), groupAddonsTotal[g.id] || 0)
              setGroupBalances(function (prev) { var row = {}; row[g.id] = d; return Object.assign({}, prev, row) })
            })
          }))
        })
      })
    })

    return function () { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pagedIdsKey, isAdmin, balanceRefresh])

  if (loading) {
    return <p className="text-slate-500 text-[13px] text-center py-10">Loading events…</p>
  }

  // The section heading between past and upcoming groups.
  function sectionHead(key, label, tone) {
    return (
      <div key={key} className="col-span-1 md:col-span-2 lg:col-span-3 flex items-center gap-3 pt-2">
        <span className={'text-[11.5px] font-extrabold uppercase tracking-[0.1em] ' + (tone === 'up' ? 'text-indigo-600' : 'text-slate-500')}>{label}</span>
        <span className={'flex-1 h-px ' + (tone === 'up' ? 'bg-indigo-200' : 'bg-slate-200')} />
      </div>
    )
  }

  var DEPT_CHIP = {
    Venue: 'bg-blue-50 text-blue-700',
    Decor: 'bg-purple-50 text-purple-700',
    Catering: 'bg-amber-50 text-amber-700',
    Entertainment: 'bg-pink-50 text-pink-700',
  }
  var CTL = 'h-10 rounded-xl border border-slate-200 bg-white text-[13.5px] text-slate-800 focus:outline-none focus:border-slate-400 focus:ring-2 focus:ring-slate-900/5'

  return (
    <div className="space-y-4">
      {/* Toolbar: search, a single Filters button holding venue/dept/dates,
          the sync tools and page size at its end; the counts and the last
          sync under it. Four controls spread across the row each said "All"
          most of the time — the button now says how many are actually set. */}
      <div className="bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.05)] p-3 space-y-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative basis-full sm:basis-auto sm:flex-1 min-w-0 sm:min-w-[220px]">
            <Icon name="search" size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input type="text" value={search}
              onChange={function (e) {
                var v = e.target.value
                setSearch(v)
                setPage(1)
                // A search means "find a specific thing, wherever it is" --
                // the untouched default date floor must not silently keep it
                // out of reach the way the old always-on floor once did.
                if (v && dateFromIsDefault) { setDateFrom(''); setDateFromIsDefault(false) }
              }}
              placeholder="Search client, event, contract, venue…"
              className={CTL + ' w-full pl-9 pr-3 placeholder:text-slate-400'}
              style={{ fontSize: '16px' }} />
          </div>
          <button type="button" onClick={function () { setFiltersOpen(!filtersOpen) }} aria-expanded={filtersOpen}
            className={'relative flex-1 sm:flex-none justify-center h-10 px-3 sm:px-3.5 rounded-xl border text-[13px] font-bold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors ' +
              (filtersOpen || eventsFilterCount > 0 ? 'border-indigo-300 bg-indigo-50 text-indigo-700' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50')}>
            <Icon name="filter" size={14} />Filters
            {eventsFilterCount > 0 && (
              <span data-notranslate className="px-1.5 rounded-md bg-indigo-600 text-white text-[11px] tabular-nums">{eventsFilterCount}</span>
            )}
          </button>
          <span className="contents sm:inline-flex sm:items-center sm:gap-2 sm:ml-auto">
            <button onClick={function () { syncFromLMS(false) }} disabled={syncing}
              className="flex-1 sm:flex-none justify-center h-10 px-3 sm:px-3.5 rounded-xl border border-slate-200 bg-white text-[13px] font-bold text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5 disabled:opacity-60 whitespace-nowrap">
              <Icon name="refresh" size={14} className={syncing ? 'animate-spin' : ''} />{syncing ? 'Syncing…' : <span>Sync<span className="hidden sm:inline"> LMS</span></span>}
            </button>
            {canManageSync && (
              <button onClick={function () { setShowSyncSettings(true) }}
                title="Who gets notified when a new contract is synced in" aria-label="Notify on sync"
                className="shrink-0 h-10 w-10 sm:w-auto justify-center sm:px-3.5 rounded-xl border border-slate-200 bg-white text-[13px] font-bold text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5 whitespace-nowrap">
                <Icon name="bell" size={14} /><span className="hidden sm:inline">Notify on sync</span>
              </button>
            )}
            <span className="relative shrink-0">
              <SmartSelect value={perPage}
                onChange={function (e) { setPerPage(Number(e.target.value)); setPage(1) }}
                aria-label="Per page"
                className={CTL + ' pl-2.5 sm:pl-3 pr-7 sm:pr-8 appearance-none font-semibold'}>
                <option value={12}>12 / page</option>
                <option value={24}>24 / page</option>
                <option value={48}>48 / page</option>
              </SmartSelect>
              <Icon name="chevronDown" size={14} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            </span>
          </span>
        </div>

        {filtersOpen && (
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 grid gap-2.5 sm:grid-cols-3">
            <div className="relative">
              <Icon name="mapPin" size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <SmartSelect value={venueFilter}
                onChange={function (e) { setVenueFilter(e.target.value); setPage(1) }}
                aria-label="Venue"
                className={CTL + ' w-full pl-8 pr-8 appearance-none bg-white ' + (venueFilter ? '' : 'text-slate-500')}>
                <option value="">All venues</option>
                {venueNames.map(function (v) { return <option key={v} value={v}>{venueMap[v] ? (venueMap[v] + ' — ' + v) : v}</option> })}
              </SmartSelect>
              <Icon name="chevronDown" size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            </div>
            <div className="relative">
              <Icon name="tag" size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <SmartSelect value={deptFilter}
                onChange={function (e) { setDeptFilter(e.target.value); setPage(1) }}
                aria-label="Department"
                className={CTL + ' w-full pl-8 pr-8 appearance-none bg-white ' + (deptFilter ? '' : 'text-slate-500')}>
                <option value="">All depts</option>
                {departments.map(function (d) { return <option key={d.id} value={d.name}>{d.name}</option> })}
              </SmartSelect>
              <Icon name="chevronDown" size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            </div>
            <div className="relative">
              <Icon name="alert" size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <SmartSelect value={tentativeFilter}
                onChange={function (e) { setTentativeFilter(e.target.value); setPage(1) }}
                aria-label="Tentative"
                className={CTL + ' w-full pl-8 pr-8 appearance-none bg-white ' + (tentativeFilter ? '' : 'text-slate-500')}>
                <option value="">Tentative: all</option>
                <option value="yes">Tentative only</option>
                <option value="no">Confirmed only</option>
              </SmartSelect>
              <Icon name="chevronDown" size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            </div>
            <SearchDropdown
              items={salesNames.map(function (s) { return { value: s, label: s } })}
              value={salesFilter}
              onChange={function (v) { setSalesFilter(v); setPage(1) }}
              placeholder="All users"
              noVoice />
            <div className="flex items-stretch bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="flex-1 min-w-0">
                <EventDatePicker value={dateFrom} placeholder="From" collapsible includePast plain
                  onChange={function (v) { setDateFrom(v); setDateFromIsDefault(false); setPage(1) }} />
              </div>
              <span aria-hidden="true" className="shrink-0 self-stretch my-2 w-px bg-slate-200" />
              <div className="flex-1 min-w-0">
                <EventDatePicker value={dateTo} placeholder="To" collapsible includePast plain
                  onChange={function (v) { setDateTo(v); setPage(1) }} />
              </div>
              {(dateFrom || dateTo) && (
                <button type="button" onClick={function () { setDateFrom(''); setDateFromIsDefault(false); setDateTo(''); setPage(1) }}
                  aria-label="Clear dates"
                  className="shrink-0 px-2 text-slate-400 hover:text-slate-600">
                  <Icon name="close" size={14} />
                </button>
              )}
            </div>
            {eventsFilterCount > 0 && (
              <button type="button" onClick={function () { setVenueFilter(''); setDeptFilter(''); setSalesFilter(''); setTentativeFilter(''); setDateFrom(''); setDateFromIsDefault(false); setDateTo(''); setPage(1) }}
                className="sm:col-span-3 justify-self-start inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[12.5px] font-semibold text-slate-600 hover:bg-white hover:text-red-600 transition-colors">
                <Icon name="refresh" size={13} />Clear filters
              </button>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <span className="inline-flex items-center gap-1.5 text-[12.5px] text-slate-500">
            <span className="h-6 px-2 rounded-md bg-slate-100 inline-flex items-center"><b className="text-slate-800 tabular-nums">{filtered.length}</b>&nbsp;guests</span>
            <span className="h-6 px-2 rounded-md bg-slate-100 inline-flex items-center"><b className="text-slate-800 tabular-nums">{visibleEvents.length}</b>&nbsp;functions</span>
          </span>
          {syncMsg && (
            <span className={'text-[12px] font-semibold px-2.5 py-1 rounded-lg ' + (syncMsg.includes('failed') || syncMsg.includes('error') ? 'bg-red-50 text-red-600' : 'bg-emerald-50 text-emerald-700')}>
              {syncMsg}
            </span>
          )}
        </div>
      </div>

      {filtered.length === 0 && (
        <div className="bg-white border border-slate-200 rounded-2xl px-6 py-14 text-center">
          <span className="mx-auto w-12 h-12 rounded-2xl bg-slate-100 text-slate-400 inline-flex items-center justify-center mb-3"><Icon name="calendar" size={22} /></span>
          <p className="font-display text-[15px] font-bold text-slate-800">No events found</p>
          <p className="mt-1 text-[13px] text-slate-500">Try a different search, venue or department.</p>
        </div>
      )}

      <div className="grid gap-3 grid-cols-1 md:grid-cols-2 lg:grid-cols-3">
        {paged.flatMap(function (group, idx) {
          var elements = []
          if (!group.isUpcoming && idx === 0) elements.push(sectionHead('past-hdr', 'Past events', 'past'))
          if (group.isUpcoming && (idx === 0 || !paged[idx - 1].isUpcoming)) elements.push(sectionHead('upcoming-hdr', 'Upcoming', 'up'))
          var dateRange = group.date_start === group.date_end
            ? formatDate(group.date_start)
            : formatDate(group.date_start) + ' – ' + formatDate(group.date_end)
          var showLocation = group.location && !group.venues.some(function (v) { return v.toLowerCase().indexOf(group.location.toLowerCase()) !== -1 || group.location.toLowerCase().indexOf(v.toLowerCase()) !== -1 })
          elements.push(
            <div key={group.id}
              onClick={function () { setSelectedGroup(group) }}
              className="group bg-white border border-slate-200 rounded-2xl p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:border-indigo-300 hover:shadow-[0_6px_18px_rgba(15,23,42,0.07)] cursor-pointer transition-all">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="font-display text-[15.5px] font-bold tracking-[-0.01em] text-slate-900 truncate group-hover:text-indigo-700">{titleCase(group.client_name)}</h3>
                  {group.contact_person && <p className="text-[12px] text-slate-500 truncate">{group.contact_person}</p>}
                </div>
                <span className="shrink-0 h-6 px-2 rounded-full bg-indigo-50 text-indigo-700 text-[11.5px] font-bold inline-flex items-center">
                  {group.function_count} fn{group.function_count !== 1 ? 's' : ''}
                </span>
              </div>

              <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-slate-500">
                <span className="inline-flex items-center gap-1"><Icon name="calendar" size={13} className="text-slate-400" />{dateRange}</span>
                {group.venues.map(function (v) { return <span key={v} className="inline-flex items-center gap-1"><Icon name="building" size={13} className="text-slate-400" />{venueMap[v] ? (venueMap[v] + ' — ' + v) : v}</span> })}
                {showLocation && <span className="inline-flex items-center gap-1"><Icon name="mapPin" size={13} className="text-slate-400" />{group.location}</span>}
              </p>

              <div className="mt-3 rounded-xl border border-slate-100 divide-y divide-slate-100 overflow-hidden">
                {group.functions.map(function (f) {
                  return (
                    <div key={f.id} className="flex items-center gap-2 px-2.5 py-2 bg-slate-50/60">
                      <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-slate-800">{f.event_name || '—'}</span>
                      {f.is_tentative && <span className="shrink-0 text-[10.5px] font-bold uppercase px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">Tentative</span>}
                      {f.department && <span className={'shrink-0 text-[10.5px] font-bold uppercase px-1.5 py-0.5 rounded ' + (DEPT_CHIP[f.department] || 'bg-slate-100 text-slate-600')}>{f.department}</span>}
                      <span className="shrink-0 text-[11.5px] text-slate-400 tabular-nums">{formatDate(f.function_date || f.contract_date)}</span>
                    </div>
                  )
                })}
              </div>

              {isAdmin && (function () {
                // Live-reconciled -- same reconciledDueDisplay ContractList.jsx's
                // own Balance column calls, fed by the pagedIdsKey effect above
                // (fn_event_group_balance + Function Add-ons + LMS's own payment
                // history, not the stale LMS-synced balance_amount snapshot this
                // used to read). Absent or null -- still loading, or a contract
                // in this group couldn't be read -- shows nothing rather than
                // guessing.
                var d = groupBalances[group.id]
                if (!d) return null
                var status = d.settled ? 'settled' : d.label === 'surplus' ? 'surplus' : 'pending'
                var STATUS_STYLE = {
                  settled: 'bg-slate-100 text-slate-600',
                  pending: 'bg-red-50 text-red-600',
                  surplus: 'bg-emerald-50 text-emerald-700',
                }
                var STATUS_LABEL = { settled: 'Settled', pending: 'Pending', surplus: 'Surplus' }
                return (
                  <div className="mt-3 flex items-center justify-between text-[12.5px]">
                    <span className="text-slate-500">Balance</span>
                    <span className={'px-2 py-0.5 rounded-full text-[10.5px] font-bold uppercase tracking-wide ' + STATUS_STYLE[status]}>
                      {STATUS_LABEL[status]}
                    </span>
                  </div>
                )
              })()}
            </div>
          )
          return elements
        })}
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex flex-wrap items-center justify-center gap-1.5 pt-2">
          {[['«', 1, page === 1, 'First page'], ['‹', page - 1, page === 1, 'Previous page']].map(function (b) {
            return <button key={b[3]} onClick={function () { setPage(b[1]) }} disabled={b[2]} aria-label={b[3]}
              className="h-9 w-9 rounded-lg border border-slate-200 bg-white text-[13px] font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-30 disabled:cursor-not-allowed">{b[0]}</button>
          })}
          {Array.from({ length: totalPages }, function (_, i) { return i + 1 }).filter(function (p) {
            return p === 1 || p === totalPages || (p >= page - 2 && p <= page + 2)
          }).map(function (p, i, arr) {
            var showGap = i > 0 && p - arr[i - 1] > 1
            return (
              <span key={p} className="inline-flex items-center gap-1.5">
                {showGap && <span className="px-0.5 text-slate-300">…</span>}
                <button onClick={function () { setPage(p) }} aria-current={p === page ? 'page' : undefined}
                  className={'h-9 min-w-[36px] px-2.5 rounded-lg text-[13px] font-bold tabular-nums transition-colors ' +
                    (p === page ? 'bg-slate-900 text-white' : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50')}>{p}</button>
              </span>
            )
          })}
          {[['›', page + 1, page === totalPages, 'Next page'], ['»', totalPages, page === totalPages, 'Last page']].map(function (b) {
            return <button key={b[3]} onClick={function () { setPage(b[1]) }} disabled={b[2]} aria-label={b[3]}
              className="h-9 w-9 rounded-lg border border-slate-200 bg-white text-[13px] font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-30 disabled:cursor-not-allowed">{b[0]}</button>
          })}
          <span className="text-[12px] text-slate-500 ml-2">Page {page} of {totalPages}</span>
        </div>
      )}

      {/* ═══ SYNC NOTIFICATION SUBSCRIBERS MODAL ═══ */}
      {canManageSync && (
        <Modal open={showSyncSettings} onClose={function () { setShowSyncSettings(false) }} title="Notify on sync">
          <SubscriberCard
            icon="bell"
            title="Contract sync notifications"
            description="These people get a push whenever sync-events pulls in a genuinely new contract — Venue, Catering, Decor or Entertainment — not just an update to one already in the system."
            allProfiles={syncAllProfiles}
            ids={syncSubscriberIds} setIds={setSyncSubscriberIds}
            baseline={syncSubscriberBaseline} setBaseline={setSyncSubscriberBaseline}
            rpcName="rpc_set_lms_sync_subscribers"
          />
        </Modal>
      )}

      {/* ═══ GROUP DETAIL MODAL ═══ */}
      <Modal open={!!selectedGroup && !selectedFunction} onClose={function () { setSelectedGroup(null) }}
        title={selectedGroup ? titleCase(selectedGroup.client_name) : ''} subtitle="Customer details" wide
        leading={selectedGroup ? (
          <span className="shrink-0 w-10 h-10 rounded-full bg-indigo-50 text-indigo-700 flex items-center justify-center text-[14px] font-bold">
            {String(selectedGroup.client_name || '?').trim().split(/\s+/).slice(0, 2).map(function (w) { return w.charAt(0).toUpperCase() }).join('')}
          </span>
        ) : null}>
        {selectedGroup && (
          <div className="space-y-4">
            <div className="bg-slate-50 rounded-xl px-4 py-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-slate-600">
                {selectedGroup.contact_person && <span><strong className="text-slate-800">Contact:</strong> {selectedGroup.contact_person}</span>}
                {selectedGroup.contact_number && (
                  <span className="inline-flex items-center gap-2">
                    <span className="w-7 h-7 rounded-full bg-indigo-50 text-indigo-600 flex items-center justify-center"><Icon name="phone" size={14} /></span>
                    <span><strong className="text-slate-800">Phone:</strong> {selectedGroup.contact_number}</span>
                  </span>
                )}
                {selectedGroup.location && <span><strong className="text-slate-800">Location:</strong> {selectedGroup.location}</span>}
                {canQuickSend && selectedGroup.contact_number && (
                  <>
                    <span className="hidden sm:inline-block w-px h-5 bg-slate-300" />
                    <button onClick={function () { setQuickSendGroup(selectedGroup) }}
                      className="inline-flex items-center gap-1.5 text-sm font-bold text-emerald-600 hover:text-emerald-700">
                      <svg viewBox="0 0 24 24" className="w-4 h-4" fill="currentColor" aria-hidden="true"><path d="M17.47 14.38c-.3-.15-1.75-.86-2.02-.96-.27-.1-.47-.15-.67.15-.2.3-.77.96-.94 1.16-.17.2-.35.22-.64.07-.3-.15-1.25-.46-2.38-1.47-.88-.79-1.47-1.76-1.65-2.06-.17-.3-.02-.46.13-.6.13-.14.3-.35.45-.52.15-.17.2-.3.3-.5.1-.2.05-.37-.03-.52-.07-.15-.67-1.6-.92-2.2-.24-.58-.49-.5-.67-.5h-.57c-.2 0-.52.07-.8.37-.27.3-1.04 1.02-1.04 2.48s1.07 2.88 1.21 3.08c.15.2 2.1 3.2 5.08 4.49.71.3 1.26.49 1.7.63.71.22 1.36.19 1.87.12.57-.09 1.75-.72 2-1.41.25-.69.25-1.29.17-1.41-.07-.12-.27-.2-.57-.35M12.05 21.79h-.01a9.9 9.9 0 0 1-5.03-1.38l-.36-.21-3.74.98 1-3.65-.24-.37a9.86 9.86 0 0 1-1.51-5.26c0-5.45 4.44-9.88 9.9-9.88a9.83 9.83 0 0 1 9.88 9.89c0 5.45-4.44 9.88-9.89 9.88M20.46 3.49A11.82 11.82 0 0 0 12.05 0C5.5 0 .16 5.34.16 11.89c0 2.1.55 4.14 1.59 5.95L.06 24l6.3-1.65a11.88 11.88 0 0 0 5.68 1.45h.01c6.55 0 11.89-5.34 11.89-11.89 0-3.18-1.24-6.16-3.48-8.41" /></svg>
                      Send WhatsApp
                    </button>
                  </>
                )}
              </div>
            </div>

            {quickSendGroup && quickSendGroup === selectedGroup && (
              <QuickSendDrawer
                contact={{
                  phone: '+91' + String(selectedGroup.contact_number).replace(/\D/g, '').slice(-10),
                  name: selectedGroup.contact_person || selectedGroup.client_name,
                }}
                onClose={function () { setQuickSendGroup(null) }}
              />
            )}

            {canSeePnL && <GroupPnL functions={selectedGroup.functions} />}

            <div>
              <h4 className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-3">
                Functions ({selectedGroup.function_count})
              </h4>
              <div className="space-y-2">
                {selectedGroup.functions.map(function (f) {
                  return (
                    <div key={f.id} onClick={function () { setSelectedFunction(f) }}
                      className="bg-white border border-gray-200 rounded-lg p-3 hover:bg-indigo-50 cursor-pointer transition-colors active:bg-indigo-100">
                      <div className="flex items-center justify-between">
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <h5 className="font-semibold text-gray-800 text-sm truncate">{f.event_name || '—'}</h5>
                            {f.is_tentative && <Badge color="amber">Tentative</Badge>}
                            {f.department && <Badge color="indigo">{f.department}</Badge>}
                          </div>
                          <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-gray-500 mt-1">
                            <span>{formatDate(f.function_date || f.contract_date)}</span>
                            {f.venue_name && <span>· {venueMap[f.venue_name] ? (venueMap[f.venue_name] + ' — ' + f.venue_name) : f.venue_name}</span>}
                            {f.session && <span>· {f.session}</span>}
                          </div>
                        </div>
                        <span className="text-gray-300 ml-2 flex-shrink-0">›</span>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* ═══ FUNCTION DETAIL MODAL ═══ */}
      <Modal open={!!selectedFunction} onClose={function () { setSelectedFunction(null); setShowFunctionLedger(false) }}
        title={selectedFunction?.event_name || ''} wide>
        {selectedFunction && (
          <div className="space-y-5">
            {selectedFunction.is_tentative && (
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-bold uppercase px-2 py-1 rounded bg-amber-100 text-amber-700 border border-amber-200">
                  Tentative — no LMS contract yet
                </span>
              </div>
            )}
            <div className="bg-gray-50 rounded-lg p-4 space-y-2">
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-gray-600">
                {selectedFunction.client_name && <span><strong>Guest:</strong> {titleCase(selectedFunction.client_name)}</span>}
                {selectedFunction.contract_no && <span><strong>Contract:</strong> #{selectedFunction.contract_no}</span>}
                {(selectedFunction.function_date || selectedFunction.contract_date) && <span><strong>Event Date:</strong> {formatDate(selectedFunction.function_date || selectedFunction.contract_date)}</span>}
                {selectedFunction.contract_type && <span><strong>Venue:</strong> {venueTypeLabel(selectedFunction.contract_type)}</span>}
                {selectedFunction.department && <span><strong>Dept:</strong> {selectedFunction.department}</span>}
                {selectedFunction.function_type && <span><strong>Function:</strong> {selectedFunction.function_type}</span>}
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-gray-600">
                {selectedFunction.venue_name && <span><strong>Venue:</strong> {venueMap[selectedFunction.venue_name] ? (venueMap[selectedFunction.venue_name] + ' — ' + selectedFunction.venue_name) : selectedFunction.venue_name}</span>}
                {selectedFunction.location && <span><strong>Location:</strong> {selectedFunction.location}</span>}
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-gray-600">
                {selectedFunction.total_plates > 0 && <span><strong>Plates:</strong> {selectedFunction.total_plates}</span>}
                {selectedFunction.pax > 0 && <span><strong>Pax:</strong> {selectedFunction.pax}</span>}
                {selectedFunction.complementary_plates > 0 && <span><strong>Complimentary:</strong> {selectedFunction.complementary_plates}</span>}
                {selectedFunction.session && <span><strong>Session:</strong> {selectedFunction.session}</span>}
                {selectedFunction.catering && <span><strong>Catering:</strong> {selectedFunction.catering}</span>}
              </div>
              {selectedFunction.created_user_name && (
                <p className="text-xs text-gray-400">Created by: {selectedFunction.created_user_name}</p>
              )}
            </div>

            {/* This contract's own financials — Decor, Entertainment and Venue
                are each billed, collected and spent as separate LMS contracts
                (see EventLedger's contract-pooling), so the group-level
                financials above only ever shows whichever function happens to
                be functions[0]. This is the same EventLedger, scoped to the
                exact contract selected here, so every department's own
                numbers are reachable, not just the first one's. */}
            <div>
              <button type="button"
                onClick={function () { setShowFunctionLedger(!showFunctionLedger) }}
                className="text-xs text-gray-400 hover:text-gray-600 transition-colors">
                {showFunctionLedger ? '− Hide financials' : '+ Show financials'}
              </button>
              {showFunctionLedger && (
                <div className="mt-3">
                  <EventLedger eventId={selectedFunction.id} canExport={hasPerm(permsNew, 'exports.event_ledger')} />
                </div>
              )}
            </div>

            {/* Function Add-on — a simple line-item charge tagged to this one
                function (not a whole separate Decor/Entertainment contract).
                ContractList.jsx shows the same list and folds its total into
                that contract's Total Deal/collection needed. */}
            {(canAddFunctionAddon || functionAddons.length > 0) && (
              <div className="bg-indigo-50/50 border border-indigo-100 rounded-lg p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-bold text-indigo-700 uppercase tracking-wider">Function Add-ons</h4>
                  {canAddFunctionAddon && (
                    <button type="button" onClick={openAddAddon}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-800">
                      <Icon name="plus" size={13} /> Function Add-on
                    </button>
                  )}
                </div>
                {functionAddons.length > 0 && (
                  <div className="flex items-center justify-between text-xs font-bold text-indigo-700 border-b border-indigo-100 pb-1.5">
                    <span>Total</span>
                    <span data-notranslate>
                      {formatPaise(functionAddons.reduce(function (s, a) { return s + (a.amount_paise || 0) }, 0))}
                    </span>
                  </div>
                )}
                {functionAddons.length === 0 ? (
                  <p className="text-xs text-gray-400">None added yet.</p>
                ) : (
                  <div className="space-y-1.5">
                    {functionAddons.map(function (a) {
                      return (
                        <div key={a.id} className="flex items-start justify-between gap-2 bg-white border border-gray-200 rounded-lg px-3 py-2">
                          {a.image_path && (
                            <img src={getImageUrl(a.image_path)} alt={a.name}
                              onClick={function () { setAddonLightboxUrl(getImageUrl(a.image_path)) }}
                              className="w-10 h-10 rounded-lg object-cover border border-gray-200 shrink-0 cursor-pointer" />
                          )}
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-semibold text-gray-800 truncate">{a.name}</p>
                            <p className="text-[11px] text-gray-500" data-notranslate>
                              {a.qty} × {formatPaise(a.rate_paise)} = {formatPaise(a.amount_paise)}
                            </p>
                            {a.description && <p className="text-[11px] text-gray-400 mt-0.5">{a.description}</p>}
                            {a.created_at && <p className="text-[10px] text-gray-400 mt-0.5">Added {formatDateTime(a.created_at)}</p>}
                          </div>
                          {canAddFunctionAddon && (
                            <div className="flex items-center gap-1 shrink-0">
                              {canEditFunctionAddon && (
                                <button type="button" onClick={function () { openEditAddon(a) }}
                                  aria-label="Edit add-on"
                                  className="w-7 h-7 inline-flex items-center justify-center rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-700 transition-colors">
                                  <Icon name="edit" size={13} />
                                </button>
                              )}
                              {canAddFunctionAddon && (
                              <button type="button" onClick={function () { openDeleteAddon(a) }}
                                aria-label="Remove add-on"
                                className="w-7 h-7 inline-flex items-center justify-center rounded-lg text-red-400 hover:bg-red-50 hover:text-red-600 transition-colors">
                                <Icon name="close" size={13} />
                              </button>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Extra Plate summary — visible when activity exists */}
            {extraPlateSummary && (extraPlateSummary.issued_active !== 0 || extraPlateSummary.collections_active > 0 || extraPlateSummary.issued_cancelled > 0 || extraPlateSummary.collections_cancelled > 0) && (function () {
              var hasMoneyPerm = isAdmin || hasPerm(permsNew, 'events.extra_plate_collect')
              var totalReturned = extraPlateSummary.returned_active + extraPlateSummary.waste_active
              var netConsumed = extraPlateSummary.issued_active - totalReturned
              // uncollected: extras eaten that haven't been charged yet
              var quota = selectedFunction?.total_plates || 0
              var chargeableExtras = Math.max(0, netConsumed - quota)
              var uncollected = chargeableExtras - extraPlateSummary.charged_active
              return (
                <div className="bg-orange-50 border border-orange-200 rounded-lg p-4">
                  <div className="flex items-center justify-between mb-2">
                    <h4 className="text-xs font-bold text-orange-700 uppercase tracking-wider">🍽 Extra Plates</h4>
                    {uncollected > 0
                      ? <span className="text-[10px] font-bold text-red-600">{uncollected} uncollected</span>
                      : uncollected < 0
                        ? <span className="text-[10px] font-bold text-amber-600">{Math.abs(uncollected)} over-collected</span>
                        : (extraPlateSummary.issued_active > 0 ? <span className="text-[10px] font-bold text-green-600">✓ settled</span> : null)}
                  </div>
                  <div className="grid grid-cols-5 gap-2 text-sm">
                    <div>
                      <p className="text-[10px] text-gray-500 uppercase">Issued</p>
                      <p className="font-medium text-gray-800">{extraPlateSummary.issued_active}</p>
                    </div>
                    <div>
                      <p className="text-[10px] text-gray-500 uppercase">Charged</p>
                      <p className="font-medium text-gray-800">{extraPlateSummary.charged_active}</p>
                    </div>
                    <div>
                      <p className="text-[10px] text-gray-500 uppercase">Returned</p>
                      <p className="font-medium text-gray-800">{extraPlateSummary.returned_active || 0}</p>
                    </div>
                    <div>
                      <p className="text-[10px] text-gray-500 uppercase">Waste</p>
                      <p className={"font-medium " + (extraPlateSummary.waste_active > 0 ? "text-amber-700" : "text-gray-800")}>{extraPlateSummary.waste_active || 0}</p>
                    </div>
                    <div>
                      <p className="text-[10px] text-gray-500 uppercase">Net Due</p>
                      <p className={"font-medium " + (uncollected > 0 ? "text-red-700" : "text-gray-800")}>{Math.max(0, uncollected)}</p>
                    </div>
                  </div>
                  {hasMoneyPerm && (
                    <p className="text-[10px] text-gray-600 mt-2">
                      Collected: <span className="font-semibold text-green-700">{formatPaise(extraPlateSummary.net_paise)}</span>
                      {extraPlateSummary.discount_paise > 0 && (
                        <span className="text-gray-500"> · Discount given: {formatPaise(extraPlateSummary.discount_paise)}</span>
                      )}
                    </p>
                  )}
                  {(extraPlateSummary.issued_cancelled > 0 || extraPlateSummary.collections_cancelled > 0) && (
                    <p className="text-[10px] text-gray-400 mt-1">
                      Cancelled: {extraPlateSummary.issued_cancelled} issue{extraPlateSummary.issued_cancelled !== 1 ? 's' : ''} · {extraPlateSummary.collections_cancelled} collection{extraPlateSummary.collections_cancelled !== 1 ? 's' : ''}
                    </p>
                  )}
                </div>
              )
            })()}

            {/* Linked Projects — construction/renovation work tied to this event */}
            {linkedProjects.length > 0 && (
              <div className="bg-white border border-gray-200 rounded-lg p-3">
                <h4 className="text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">🏗️ Linked Projects</h4>
                <div className="space-y-1.5">
                  {linkedProjects.map(function (p) {
                    return (
                      <div key={p.id} className="flex items-center justify-between text-sm">
                        <div className="min-w-0">
                          <span className="font-medium text-gray-800 truncate">{p.name}</span>
                          <span className="text-[10px] text-gray-400 font-mono ml-2">{p.project_code}</span>
                        </div>
                        <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">{(p.status || '').replace(/_/g, ' ')}</span>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {selectedFunction.synced_at && (
              <p className="text-xs text-gray-400 text-right">Last synced: {formatDate(selectedFunction.synced_at)}</p>
            )}

            {selectedFunction.is_tentative && canMergeEvents && (
              <div className="bg-indigo-50 border border-indigo-200 rounded-lg p-4 space-y-2">
                <h4 className="text-xs font-bold text-indigo-700 uppercase tracking-wider">Merge into a real LMS event</h4>
                <p className="text-xs text-indigo-600">Once the LMS contract for this booking has synced in, search for it by guest name and merge — all collections and ledger history move over.</p>
                <input type="text" value={mergeSearch}
                  onChange={function (e) { searchMergeTargets(e.target.value) }}
                  placeholder="Search guest name..."
                  className="w-full px-3 py-2 border border-indigo-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
                {mergeSearching && <p className="text-xs text-indigo-400">Searching...</p>}
                {!mergeSearching && mergeResults.length > 0 && (
                  <div className="space-y-1 max-h-48 overflow-y-auto">
                    {mergeResults.map(function (r) {
                      var picked = mergeTargetId === r.id
                      return (
                        <div key={r.id} role="button" tabIndex={0}
                          onClick={function () { setMergeTargetId(r.id) }}
                          className={"px-3 py-2 rounded-lg border cursor-pointer text-sm " +
                            (picked ? "border-indigo-600 bg-indigo-100" : "border-gray-200 bg-white hover:border-gray-300")}>
                          <div className="font-medium text-gray-900">{r.event_name}{r.client_name ? ' — ' + r.client_name : ''}</div>
                          <div className="text-xs text-gray-500">{r.venue_name || ''}{r.function_date ? ' · ' + formatDate(r.function_date) : ''}{r.contract_no ? ' · #' + r.contract_no : ''}</div>
                        </div>
                      )
                    })}
                  </div>
                )}
                {!mergeSearching && mergeSearch.trim().length >= 2 && mergeResults.length === 0 && (
                  <p className="text-xs text-gray-400">No matching LMS events found.</p>
                )}
                <button type="button" onClick={submitMerge} disabled={!mergeTargetId || mergeSaving}
                  className="w-full py-2 text-sm font-semibold text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 disabled:opacity-50 transition-colors">
                  {mergeSaving ? 'Merging...' : 'Merge into selected event'}
                </button>
              </div>
            )}

            <button onClick={function () { setSelectedFunction(null); setMergeSearch(''); setMergeResults([]); setMergeTargetId(null) }}
              className="text-sm text-indigo-600 font-medium hover:text-indigo-800 transition-colors">
              ← Back to functions
            </button>
          </div>
        )}
      </Modal>

      {/* ═══ FUNCTION ADD-ON FORM ═══ */}
      <Modal open={addonModalOpen} onClose={function () { if (!addonSaving) { setAddonModalOpen(false); resetAddonForm() } }}
        title={editingAddon ? 'Edit Function Add-on' : 'Function Add-on'}>
        <div className="space-y-3">
          {addonError && (
            <p className="text-xs font-semibold text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{addonError}</p>
          )}
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Add-on name</label>
            <input type="text" value={addonName} onChange={function (e) { setAddonName(e.target.value) }}
              placeholder="e.g. Extra fog machine"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
              style={{ fontSize: '16px' }} />
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Qty</label>
              <input type="number" inputMode="decimal" value={addonQty} onChange={function (e) { onAddonQtyChange(e.target.value) }}
                placeholder="0" min="0" step="any"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                style={{ fontSize: '16px' }} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Rate (₹)</label>
              <input type="number" inputMode="decimal" value={addonRate} onChange={function (e) { onAddonRateChange(e.target.value) }}
                placeholder="0" step="any"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                style={{ fontSize: '16px' }} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Amount (₹)</label>
              <input type="number" inputMode="decimal" value={addonAmount} onChange={function (e) { onAddonAmountChange(e.target.value) }}
                placeholder="0" step="any"
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                style={{ fontSize: '16px' }} />
            </div>
          </div>
          <p className="text-[11px] text-gray-400">Enter qty + rate to auto-fill amount, or qty + amount to auto-fill rate.</p>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Description <span className="text-red-500">*</span></label>
            <VoiceInput as="textarea" value={addonDesc} onChange={function (e) { setAddonDesc(e.target.value) }} rows={2}
              placeholder="e.g. as per tally" required
              className="px-3 py-2 border border-gray-300 rounded-lg text-sm resize-none focus:outline-none focus:ring-2 focus:ring-indigo-500" />
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Photo (optional)</label>
            {(function () {
              var showingExisting = !addonImagePreview && editingAddon && editingAddon.image_path && !addonRemoveImage
              var previewUrl = addonImagePreview || (showingExisting ? getImageUrl(editingAddon.image_path) : null)
              return (
                <div className="flex flex-wrap gap-2">
                  {previewUrl ? (
                    <div className="relative w-20 h-20 shrink-0">
                      <img src={previewUrl} alt="Add-on" onClick={function () { setAddonLightboxUrl(previewUrl) }}
                        className="w-20 h-20 object-cover rounded-lg border border-gray-300 cursor-pointer" />
                      <button type="button" onClick={clearAddonImage} aria-label="Remove image"
                        className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-red-600 text-white flex items-center justify-center shadow text-[11px] leading-none">
                        ✕
                      </button>
                    </div>
                  ) : (
                    <label className="w-20 h-20 shrink-0 rounded-lg border-2 border-dashed border-gray-300 flex flex-col items-center justify-center gap-0.5 text-gray-400 cursor-pointer hover:bg-gray-50">
                      <span className="text-lg">＋</span>
                      <span className="text-[9px] font-bold">Add</span>
                      <input type="file" accept="image/*" className="hidden" onChange={onPickAddonImage} />
                    </label>
                  )}
                </div>
              )
            })()}
          </div>

          {!editingAddon && (
            <button type="button" onClick={queueCurrentAddon} disabled={addonSaving}
              className="w-full h-9 flex items-center justify-center gap-1.5 text-xs font-bold text-indigo-700 bg-indigo-50 border border-indigo-200 rounded-lg hover:bg-indigo-100 disabled:opacity-40 transition-colors">
              <Icon name="plus" size={14} /> Add another
            </button>
          )}

          {!editingAddon && pendingAddons.length > 0 && (function () {
            // What Save is about to write, added up before it's written --
            // the queued lines plus whatever's currently typed into the form
            // slot above (not yet queued, same "counts toward Save N" rule
            // the Save button's own label already uses).
            var currentAmountNum = Number(addonAmount)
            // Not > 0 -- a discount add-on is entered as a negative amount
            // on purpose (migration 00239 allows it, and both queue and
            // save already write it through as-is), so a negative figure
            // here must still count toward the running total instead of
            // silently dropping out of it until it's queued.
            var currentAmountPaise = (addonAmount !== '' && !isNaN(currentAmountNum)) ? Math.round(currentAmountNum * 100) : 0
            var queuedTotalPaise = pendingAddons.reduce(function (s, a) { return s + (a.amount_paise || 0) }, 0)
            return (
              <div className="rounded-lg border border-indigo-100 bg-indigo-50/60 overflow-hidden">
                <div className="divide-y divide-indigo-100 max-h-48 overflow-y-auto">
                  {pendingAddons.map(function (a, i) {
                    return (
                      <div key={i} className="flex items-center justify-between gap-2 px-3 py-2">
                        <div className="flex items-center gap-2 min-w-0">
                          {a.image_preview && (
                            <img src={a.image_preview} alt={a.name} className="w-8 h-8 rounded-md object-cover border border-indigo-200 shrink-0" />
                          )}
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-gray-800 truncate">{a.name}</p>
                            <p className="text-[11px] text-gray-500">{a.qty} × {formatPaise(a.rate_paise)}</p>
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-xs font-bold text-gray-900">{formatPaise(a.amount_paise)}</span>
                          <button type="button" onClick={function () { removeQueuedAddon(i) }} disabled={addonSaving}
                            className="text-gray-400 hover:text-red-600 disabled:opacity-40" aria-label="Remove">
                            <Icon name="close" size={14} />
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
                <div className="flex items-center justify-between gap-2 px-3 py-2 border-t border-indigo-200 text-xs font-bold text-indigo-700">
                  <span>{pendingAddons.length} queued{currentAmountPaise !== 0 ? ' + this one' : ''} — Total</span>
                  <span data-notranslate>{formatPaise(queuedTotalPaise + currentAmountPaise)}</span>
                </div>
              </div>
            )
          })()}

          <div className="flex gap-2 pt-1">
            <button type="button" onClick={function () { if (!addonSaving) { setAddonModalOpen(false); resetAddonForm() } }}
              disabled={addonSaving}
              className="flex-1 h-10 text-sm font-bold text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-40 transition-colors">
              Cancel
            </button>
            <button type="button" onClick={saveAddon} disabled={addonSaving}
              className="flex-1 h-10 text-sm font-bold text-white bg-indigo-600 rounded-lg hover:bg-indigo-700 disabled:opacity-40 transition-colors">
              {addonSaving ? 'Saving…' : (editingAddon ? 'Save changes' : (function () {
                var hasCurrent = (addonName.trim() || addonQty || addonRate || addonAmount || addonDesc.trim()) ? 1 : 0
                var total = pendingAddons.length + hasCurrent
                return total > 1 ? 'Save ' + total + ' add-ons' : 'Add'
              })())}
            </button>
          </div>
        </div>
      </Modal>

      {/* ═══ FUNCTION ADD-ON DELETE (reason required) ═══ */}
      <Modal open={!!deletingAddon} onClose={function () { if (!deletingAddonSaving) setDeletingAddon(null) }}
        title="Remove Function Add-on">
        <div className="space-y-3">
          {deletingAddon && (
            <p className="text-sm text-gray-700">
              Remove add-on <span className="font-semibold">"{deletingAddon.name}"</span> ({formatPaise(deletingAddon.amount_paise)})?
              This also removes it from the contract's collection needed.
            </p>
          )}
          {deleteAddonError && (
            <p className="text-xs font-semibold text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{deleteAddonError}</p>
          )}
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Reason <span className="text-red-500">*</span></label>
            <textarea value={deleteAddonReason} onChange={function (e) { setDeleteAddonReason(e.target.value) }} rows={2}
              placeholder="e.g. added by mistake"
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm resize-none focus:outline-none focus:ring-2 focus:ring-indigo-500"
              style={{ fontSize: '16px' }} />
          </div>
          <div className="flex gap-2 pt-1">
            <button type="button" onClick={function () { if (!deletingAddonSaving) setDeletingAddon(null) }}
              disabled={deletingAddonSaving}
              className="flex-1 h-10 text-sm font-bold text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-40 transition-colors">
              Cancel
            </button>
            <button type="button" onClick={confirmDeleteAddon} disabled={deletingAddonSaving}
              className="flex-1 h-10 text-sm font-bold text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-40 transition-colors">
              {deletingAddonSaving ? 'Removing…' : 'Remove'}
            </button>
          </div>
        </div>
      </Modal>

      {addonLightboxUrl && (
        <ImageLightbox url={addonLightboxUrl} alt="Add-on photo" onClose={function () { setAddonLightboxUrl(null) }} />
      )}
    </div>
  )
}

export default Events