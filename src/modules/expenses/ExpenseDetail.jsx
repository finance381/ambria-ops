import { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { supabase } from '../../lib/supabase'
import { formatDate, formatPoints } from '../../lib/format'
import { logActivity } from '../../lib/logger'
import { APPROVAL_STATUS_COLORS, APPROVAL_STATUS_LABELS } from '../../lib/constants'
import { hasPerm } from '../../lib/permissions'
import { useReferenceData } from '../../lib/referenceData.jsx'
import { venueLabel } from '../../components/ui/FunctionPickerGrid'
import VoiceInput from '../../components/ui/VoiceInput'
import Icon from '../../components/ui/Icon'
import CheckedStamp from '../../components/ui/CheckedStamp'
import DescriptionNote from '../../components/ui/DescriptionNote'
import EnteredMark from '../../components/ui/EnteredMark'
import ReverseDialog from '../../components/ui/ReverseDialog'
import { appConfirm } from '../../components/ui/AppDialog'
import { useBackButtonClose } from '../../lib/useBackButtonClose'
import { useBodyScrollLock } from '../../lib/useBodyScrollLock'

// Label left, value right, hairline between. A py-2 row plus a divider costs
// ~34px where the old space-y-3 pair cost ~44px, and the rule makes a long
// stack of facts scannable instead of soupy.
function Row({ label, value, money }) {
  if (value === null || value === undefined || value === '') return null
  return (
    /* The value carries the weight. A label and its answer at the same weight
       makes a reader work out which is which on every line. */
    <div className="flex items-baseline justify-between gap-4 py-2.5">
      <span className="shrink-0 text-[12px] font-medium text-slate-500">{label}</span>
      <span className={"min-w-0 text-right text-[13px] font-semibold text-slate-900" + (money ? " tabular-nums" : "")}>{value}</span>
    </div>
  )
}

// What actually left the wallet for this expense -- the cash portion only
// when there's a credit split (the credit portion is owed to a vendor
// separately, never debited from the wallet at all), the full amount
// otherwise. Same formula ExpenseForm.jsx's edit path already uses for its
// own wallet diff -- acknowledge/flag/deduct/resubmit used to refund or
// re-debit the full amount_paise regardless, which handed a credit-split
// expense's owner a refund larger than anything that was ever actually
// taken from their wallet.
function walletExposure(expRow) {
  return (expRow.payment_credit_paise || 0) > 0 ? (expRow.payment_cash_paise || 0) : (expRow.amount_paise || 0)
}

function ExpenseDetail({ exp, profile, isAdmin, isDeptApprover, inAdmin, onBack, backLabel, onUpdated, onEdit, onRaiseGV, onOpenOrderingSheet }) {
  var [saving, setSaving] = useState(false)
  var [orderingSheetExists, setOrderingSheetExists] = useState(null)
  var [rejectMode, setRejectMode] = useState(false)
  var [rejectReason, setRejectReason] = useState('')
  var [deductionAmount, setDeductionAmount] = useState('')
  var [deductionType, setDeductionType] = useState('')
  var [deductionTypes, setDeductionTypes] = useState([])
  var [showTypeSuggestions, setShowTypeSuggestions] = useState(false)
  var [deleteMode, setDeleteMode] = useState(false)
  var deleteLockRef = useRef(false)
  var [deleteReason, setDeleteReason] = useState('')
  var [allocations, setAllocations] = useState([])
  var [allocVenues, setAllocVenues] = useState({})
  var [allocEvents, setAllocEvents] = useState({})
  var [allocView, setAllocView] = useState(null)
  useBackButtonClose(!!allocView, function () { setAllocView(null) })
  useBodyScrollLock(!!allocView)
  var [imgFullscreen, setImgFullscreen] = useState('')
  useBackButtonClose(!!imgFullscreen, function () { setImgFullscreen(''); setFullscreenIdx(-1) })
  var [fullscreenIdx, setFullscreenIdx] = useState(-1)
  var [imgRotations, setImgRotations] = useState({})
  // Manual zoom in the fullscreen receipt viewer -- pinch, scroll wheel, a
  // double-tap/click, or the on-screen +/- all drive the same scale/pan
  // state. Reset whenever a different receipt opens (the effect below, keyed
  // on imgFullscreen) so the next image never opens already zoomed in from
  // whatever the last one was left at.
  var [zoomScale, setZoomScale] = useState(1)
  var [zoomPan, setZoomPan] = useState({ x: 0, y: 0 })
  var pinchRef = useRef(null)
  var dragRef = useRef(null)
  var lastTapRef = useRef(0)
  useEffect(function () {
    setZoomScale(1)
    setZoomPan({ x: 0, y: 0 })
  }, [imgFullscreen])

  function clampZoom(s) { return Math.min(4, Math.max(1, s)) }
  function zoomBy(delta) {
    setZoomScale(function (prev) {
      var next = clampZoom(prev + delta)
      if (next === 1) setZoomPan({ x: 0, y: 0 })
      return next
    })
  }
  function toggleZoom() {
    if (zoomScale > 1) { setZoomScale(1); setZoomPan({ x: 0, y: 0 }) }
    else setZoomScale(2.5)
  }
  function onImgWheel(e) {
    e.preventDefault()
    zoomBy(e.deltaY < 0 ? 0.25 : -0.25)
  }
  function touchDist(touches) {
    var dx = touches[0].clientX - touches[1].clientX
    var dy = touches[0].clientY - touches[1].clientY
    return Math.sqrt(dx * dx + dy * dy)
  }
  function onImgTouchStart(e) {
    if (e.touches.length === 2) {
      pinchRef.current = { dist: touchDist(e.touches), scale: zoomScale }
      dragRef.current = null
    } else if (e.touches.length === 1) {
      var now = Date.now()
      if (now - lastTapRef.current < 300) { toggleZoom(); lastTapRef.current = 0; return }
      lastTapRef.current = now
      if (zoomScale > 1) {
        dragRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, panX: zoomPan.x, panY: zoomPan.y }
      }
    }
  }
  function onImgTouchMove(e) {
    if (e.touches.length === 2 && pinchRef.current) {
      e.preventDefault()
      var ratio = touchDist(e.touches) / pinchRef.current.dist
      var next = clampZoom(pinchRef.current.scale * ratio)
      setZoomScale(next)
      if (next === 1) setZoomPan({ x: 0, y: 0 })
    } else if (e.touches.length === 1 && dragRef.current) {
      e.preventDefault()
      setZoomPan({
        x: dragRef.current.panX + (e.touches[0].clientX - dragRef.current.x),
        y: dragRef.current.panY + (e.touches[0].clientY - dragRef.current.y),
      })
    }
  }
  function onImgTouchEnd(e) {
    if (e.touches.length < 2) pinchRef.current = null
    if (e.touches.length < 1) dragRef.current = null
  }
  function onImgMouseDown(e) {
    if (zoomScale <= 1) return
    dragRef.current = { x: e.clientX, y: e.clientY, panX: zoomPan.x, panY: zoomPan.y }
  }
  function onImgMouseMove(e) {
    if (!dragRef.current) return
    setZoomPan({
      x: dragRef.current.panX + (e.clientX - dragRef.current.x),
      y: dragRef.current.panY + (e.clientY - dragRef.current.y),
    })
  }
  function onImgMouseUp() { dragRef.current = null }
  var [lookupLabels, setLookupLabels] = useState({})
  var [reviewerName, setReviewerName] = useState('')
  var [penalizerName, setPenalizerName] = useState('')
  var [acknowledgerName, setAcknowledgerName] = useState('')
  var [gvs, setGvs] = useState([])
  var [expandedGvId, setExpandedGvId] = useState('')
  var [reversing, setReversing] = useState(false)
  var [gvCreators, setGvCreators] = useState({})
  var refData = useReferenceData()

  // Only once somebody opens the deduct form.
  // Gated on the sub-type's own ordering_sheet_enabled flag (set once, on
  // the one KIT-Purchase sub-type, by migration 00324) -- not every expense
  // is a purchase an Ordering Sheet makes sense for. Read off the shared
  // refData.expenseSubTypes cache (select('*'), so it always has every
  // column) rather than an embedded expenses->expense_sub_types relation --
  // AllExpenses.jsx's own selects don't carry that embed, so a gate reading
  // the embed never lit up for an expense opened from "All", where approvers
  // actually land. Button label/behaviour (Create vs Open) depends on
  // whether one already exists for this expense, checked only once the gate
  // otherwise passes -- no point asking when the button would never render
  // anyway.
  var expSubType = (refData.expenseSubTypes || []).find(function (s) { return s.id === exp.expense_sub_type_id })
  var canOpenOrderingSheet = !!onOpenOrderingSheet && !exp.deleted_at &&
    !!(expSubType && expSubType.ordering_sheet_enabled) &&
    hasPerm(profile?.permsNew, 'procurement.ordering_sheets')
  var hasItemLines = !!(exp.metadata && Array.isArray(exp.metadata.item_receipts) && exp.metadata.item_receipts.length > 0)
  useEffect(function () {
    if (!canOpenOrderingSheet) return
    var cancelled = false
    supabase.from('ordering_sheets').select('id').eq('expense_id', exp.id).maybeSingle()
      .then(function (res) { if (!cancelled) setOrderingSheetExists(!!res.data) })
    return function () { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canOpenOrderingSheet, exp.id])

  //
  // This reads deduction_type off every expense in the table to build a list
  // of suggestions for one field. It ran on every mount — so opening any
  // expense, to read it or to acknowledge it, scanned the whole table for a
  // datalist almost nobody was going to see.
  useEffect(function () {
    if (rejectMode !== 'deduct' || deductionTypes.length > 0) return
    supabase.from('expenses').select('deduction_type').not('deduction_type', 'is', null).neq('deduction_type', '')
      .then(function (res) {
        var unique = []
        var seen = {}
        ;(res.data || []).forEach(function (r) {
          var v = r.deduction_type
          if (v && !seen[v.toLowerCase()]) { seen[v.toLowerCase()] = true; unique.push(v) }
        })
        unique.sort()
        setDeductionTypes(unique)
      })
  }, [rejectMode])

  useEffect(function () {
    var ids = []
    if (exp.reviewed_by) ids.push(exp.reviewed_by)
    if (exp.penalized_by && ids.indexOf(exp.penalized_by) === -1) ids.push(exp.penalized_by)
    if (exp.acknowledged_by && ids.indexOf(exp.acknowledged_by) === -1) ids.push(exp.acknowledged_by)
    if (ids.length === 0) { setReviewerName(''); setPenalizerName(''); setAcknowledgerName(''); return }
    // fn_profile_names, not a direct select -- RLS on profiles only lets a
    // user read their own row, and these are rarely the viewer.
    supabase.rpc('fn_profile_names', { p_ids: ids }).then(function (res) {
      var map = {}
      ;(res.data || []).forEach(function (p) { map[p.id] = p.name || '' })
      setReviewerName(exp.reviewed_by ? (map[exp.reviewed_by] || '—') : '')
      setPenalizerName(exp.penalized_by ? (map[exp.penalized_by] || '—') : '')
      setAcknowledgerName(exp.acknowledged_by ? (map[exp.acknowledged_by] || '—') : '')
    })
  }, [exp.id, exp.reviewed_by, exp.penalized_by, exp.acknowledged_by])

  // The "checked" stamp lives directly on the expense row — every screen
  // that shows this expense (Wallet row, Expenses list, Expense/Event
  // Ledger, this modal opened from any of them) is ultimately displaying
  // the same expenses.id, so checking it anywhere has to change the one
  // row they all read, not a copy tied to whichever ledger rendered it.
  var [checkedByName, setCheckedByName] = useState('')
  var [checkBusy, setCheckBusy] = useState(false)
  var [enteredByName, setEnteredByName] = useState('')
  var [enterBusy, setEnterBusy] = useState(false)

  useEffect(function () {
    setCheckedByName('')
    if (!exp.checked_by) return
    var cancelled = false
    // fn_profile_names, not a direct select -- RLS on profiles only lets a
    // user read their own row, and the checker is rarely the viewer.
    supabase.rpc('fn_profile_names', { p_ids: [exp.checked_by] }).then(function (res) {
      if (!cancelled) setCheckedByName(((res.data || [])[0] && res.data[0].name) || '')
    })
    return function () { cancelled = true }
  }, [exp.checked_by])

  useEffect(function () {
    setEnteredByName('')
    if (!exp.tally_entered_by) return
    var cancelled = false
    // fn_profile_names, not a direct select -- RLS on profiles only lets a
    // user read their own row, and the Tally-enterer is rarely the viewer.
    supabase.rpc('fn_profile_names', { p_ids: [exp.tally_entered_by] }).then(function (res) {
      if (!cancelled) setEnteredByName(((res.data || [])[0] && res.data[0].name) || '')
    })
    return function () { cancelled = true }
  }, [exp.tally_entered_by])

  async function toggleChecked() {
    if (checkBusy) return
    setCheckBusy(true)
    var { error } = await supabase.rpc('fn_toggle_expense_check', { p_expense_id: exp.id })
    setCheckBusy(false)
    if (error) { alert('Could not update: ' + error.message); return }
    if (onUpdated) onUpdated()
  }

  async function toggleEntered() {
    if (enterBusy) return
    setEnterBusy(true)
    var { error } = await supabase.rpc('fn_toggle_expense_tally_entered', { p_expense_id: exp.id })
    setEnterBusy(false)
    if (error) { alert('Could not update: ' + error.message); return }
    if (onUpdated) onUpdated()
  }

  useEffect(function () {
    supabase.from('general_vouchers')
      .select('id, gv_number, expense_id, created_by, created_at, reason, before_allocations, after_allocations, before_fields, after_fields, is_reversal, reverses_gv_id, reversed_by_gv_id')
      .eq('expense_id', exp.id)
      .order('created_at', { ascending: false })
      .then(function (res) {
        var rows = res.data || []
        setGvs(rows)
        var creatorIds = []
        rows.forEach(function (g) { if (g.created_by && creatorIds.indexOf(g.created_by) === -1) creatorIds.push(g.created_by) })
        if (creatorIds.length > 0) {
          // fn_profile_names, not a direct select -- RLS on profiles only
          // lets a user read their own row, and most GVs here were raised
          // by someone else.
          supabase.rpc('fn_profile_names', { p_ids: creatorIds }).then(function (r2) {
            var map = {}
            ;(r2.data || []).forEach(function (p) { map[p.id] = p.name || '' })
            setGvCreators(map)
          })
        } else {
          setGvCreators({})
        }
      })
  }, [exp.id])

  useEffect(function () {
    var fields = (exp.expense_sub_types && exp.expense_sub_types.extra_fields) || []
    var meta = exp.metadata || {}
    var bySource = {}
    fields.forEach(function (f) {
      if (f.type !== 'lookup' || !f.source) return
      var v = meta[f.key]
      if (!v) return
      if (!bySource[f.source]) bySource[f.source] = []
      if (bySource[f.source].indexOf(v) === -1) bySource[f.source].push(v)
    })
    var sources = Object.keys(bySource)
    if (sources.length === 0) return
    Promise.all(sources.map(function (src) {
      var ids = bySource[src]
      if (src === 'job_departments') {
        var empIds = ids.map(String)
        var empRows = refData.employees.filter(function (e) { return empIds.indexOf(String(e.id)) !== -1 })
          .map(function (e) { return { id: String(e.id), label: e.full_name + ' (' + e.employee_code + ')' } })
        return Promise.resolve({ src: src, rows: empRows })
      }
      if (src === 'vendors') {
        return supabase.from('vendors').select('id, name').in('id', ids)
          .then(function (r) { return { src: src, rows: (r.data || []).map(function (v) { return { id: String(v.id), label: v.name } }) } })
      }
      if (src === 'staff') {
        // fn_profile_names, not a direct select -- RLS on profiles only lets
        // a user read their own row, and the staff member on a lookup field
        // is usually not the viewer.
        return supabase.rpc('fn_profile_names', { p_ids: ids })
          .then(function (r) { return { src: src, rows: (r.data || []).map(function (p) { return { id: String(p.id), label: p.name || '—' } }) } })
      }
      if (src === 'categories') {
        return supabase.from('categories').select('id, name').in('id', ids)
          .then(function (r) { return { src: src, rows: (r.data || []).map(function (c) { return { id: String(c.id), label: c.name } }) } })
      }
      if (src === 'venues') {
        var venueIds = ids.map(String)
        var venueRows = refData.venues.filter(function (v) { return venueIds.indexOf(String(v.id)) !== -1 })
          .map(function (v) { return { id: String(v.id), label: v.code + ' — ' + v.name } })
        return Promise.resolve({ src: src, rows: venueRows })
      }
      return Promise.resolve({ src: src, rows: [] })
    })).then(function (results) {
      var next = {}
      results.forEach(function (res) {
        res.rows.forEach(function (row) { next[res.src + ':' + row.id] = row.label })
      })
      setLookupLabels(next)
    }).catch(function () {})
  }, [exp.id])

  useEffect(function () {
    supabase.from('expense_allocations')
      .select('id, department, venue_id, sub_venue_id, amount_paise, department_id, expense_type_id, expense_sub_type_id, remarks, source, event_id')
      .eq('expense_id', exp.id)
      .then(function (res) {
        var rows = res.data || []
        setAllocations(rows)
        if (rows.length > 0) {
          var svIds = rows.map(function (r) { return r.sub_venue_id }).filter(Boolean)
          var dIds = rows.map(function (r) { return r.department_id }).filter(Boolean)
          // Period-mode allocations (ExpenseForm.jsx) each carry their own
          // event_id instead of the whole expense anchoring to one -- fetch
          // whichever functions those rows actually hit, same columns the
          // function pickers elsewhere already use.
          var evIds = Array.from(new Set(rows.map(function (r) { return r.event_id }).filter(Boolean)))
          Promise.all([
            svIds.length > 0 ? supabase.from('sub_venues').select('id, name').in('id', svIds) : { data: [] },
            dIds.length > 0 ? supabase.from('departments').select('id, name').in('id', dIds) : { data: [] },
            evIds.length > 0 ? supabase.from('events').select('id, event_name, client_name, venue_name, location, session, function_date, department, contract_no').in('id', evIds) : { data: [] },
          ]).then(function (results) {
            var map = {}
            var evById = {}
            ;(results[2].data || []).forEach(function (ev) { evById[ev.id] = ev })
            setAllocEvents(evById)
            refData.venues.forEach(function (v) { map['v_' + v.id] = v.code + ' — ' + v.name })
            refData.expenseTypes.forEach(function (et) { map['et_' + et.id] = et.name })
            refData.expenseSubTypes.forEach(function (est) { map['est_' + est.id] = est.name })
            ;(results[0].data || []).forEach(function (sv) { map['sv_' + sv.id] = sv.name })
            ;(results[1].data || []).forEach(function (d) { map['d_' + d.id] = d.name })
            ;(results[2].data || []).forEach(function (ev) {
              var subline = [
                venueLabel(ev.venue_name, refData.venues),
                (ev.location && ev.location !== ev.venue_name) ? ev.location : null,
                ev.session
              ].filter(Boolean).join(' · ')
              map['ev_' + ev.id] = (ev.event_name ? ev.event_name + ' — ' : '') +
                (ev.client_name || 'Unnamed') + (subline ? ' · ' + subline : '') + ' · ' + formatDate(ev.function_date)
            })
            setAllocVenues(map)
          })
        }
      })
  }, [exp.id])

  var isDeleted = !!exp.deleted_at
  var isAuditor = profile?.role === 'auditor'
  var canReview = !isDeleted && (isAdmin || isDeptApprover) && (exp.status === 'recorded' || exp.status === 'flagged') && exp.user_id !== profile?.id
  var canDelete = !isDeleted && ((exp.user_id === profile?.id && (exp.status === 'recorded' || exp.status === 'flagged')) || isAdmin)
  var canEdit = !isDeleted && exp.user_id === profile?.id && (exp.status === 'recorded' || exp.status === 'flagged')
  var canResubmit = !isDeleted && exp.user_id === profile?.id && exp.status === 'flagged'
  var canMarkChecked = hasPerm(profile?.permsNew, 'finance.wallet.mark_checked')
  var canMarkEntered = hasPerm(profile?.permsNew, 'finance.wallet.mark_entered')
  // GV rules:
  //  • recorded / flagged / deducted → admin OR anyone with finance_gv permission
  //  • acknowledged → admin OR auditor only (finance_gv perm not enough — locks stricter after ack)
  var canRaiseGV = !isDeleted && (
    (exp.status === 'acknowledged' && (isAdmin || isAuditor)) ||
    ((exp.status === 'recorded' || exp.status === 'flagged' || exp.status === 'deducted') && (isAdmin || hasPerm(profile?.permsNew, 'finance.gv')))
  )

  var receiptPaths = (exp.receipt_paths && exp.receipt_paths.length > 0)
    ? exp.receipt_paths
    : (exp.receipt_path ? [exp.receipt_path] : [])
  var [signedReceiptUrls, setSignedReceiptUrls] = useState({})
  var pathsKey = receiptPaths.join('|')
  useEffect(function () {
    if (receiptPaths.length === 0) return
    var cancelled = false
    Promise.all(receiptPaths.map(function (p) {
      return supabase.storage.from('receipts').createSignedUrl(p, 3600)
        .then(function (res) { return { path: p, url: res.data?.signedUrl || null } })
        .catch(function () { return { path: p, url: null } })
    })).then(function (results) {
      if (cancelled) return
      var m = {}
      results.forEach(function (r) { if (r.url) m[r.path] = r.url })
      setSignedReceiptUrls(m)
    })
    return function () { cancelled = true }
  }, [pathsKey])
  var receipts = receiptPaths.map(function (path) {
    return {
      path: path,
      url: signedReceiptUrls[path] || supabase.storage.from('receipts').getPublicUrl(path).data?.publicUrl,
      isVoice: /\.(webm|ogg|mp3|wav)$/i.test(path),
      isImage: /\.(jpg|jpeg|png|gif|webp)$/i.test(path)
    }
  })

  // Rotation is view-only (not persisted) — just for checking a wrong-orientation upload.
  function rotateImg(key, e) {
    if (e) e.stopPropagation()
    setImgRotations(function (prev) {
      var next = Object.assign({}, prev)
      next[key] = ((prev[key] || 0) + 90) % 360
      return next
    })
  }

  // One receipt per printed page, each honoring whatever rotation the
  // viewer applied — a receipt shot sideways should print the way it's
  // actually being read here, not however the phone camera happened to
  // save it. A plain new window + window.print() rather than a PDF
  // library: this only ever needs to hand the image to the OS print
  // dialog, which already does paper sizing, scaling and printer choice.
  function printReceipts(images) {
    var w = window.open('', '_blank', 'width=800,height=900')
    if (!w) { alert('Allow pop-ups for this site to print the receipt.'); return }
    var pages = images.map(function (img) {
      var rotated90 = img.rotation === 90 || img.rotation === 270
      return '<div class="page"><img src="' + img.url.replace(/"/g, '&quot;') + '" ' +
        'style="transform:rotate(' + img.rotation + 'deg);' +
        (rotated90 ? 'max-width:100vh;max-height:100vw;' : 'max-width:100%;max-height:100vh;') +
        '" /></div>'
    }).join('')
    w.document.write(
      '<!doctype html><html><head><title>Receipt</title><style>' +
      'html,body{margin:0}' +
      '.page{display:flex;align-items:center;justify-content:center;height:100vh;page-break-after:always}' +
      '.page:last-child{page-break-after:auto}' +
      'img{object-fit:contain}' +
      '</style></head><body>' + pages + '</body></html>'
    )
    w.document.close()
    var imgs = w.document.querySelectorAll('img')
    var remaining = imgs.length
    function maybePrint() { remaining--; if (remaining <= 0) { w.focus(); w.print() } }
    imgs.forEach(function (im) { im.complete && im.naturalWidth > 0 ? maybePrint() : (im.onload = im.onerror = maybePrint) })
  }

  var [reverseGvTarget, setReverseGvTarget] = useState(null)

  async function reverseGv(reason) {
    var gv = reverseGvTarget
    if (reversing || !gv || !reason) return
    setReversing(true)
    var { data, error } = await supabase.rpc('fn_reverse_gv', { p_gv_id: gv.id, p_reason: reason })
    setReversing(false)
    setReverseGvTarget(null)
    if (error) { alert('Failed: ' + error.message); return }
    try { await logActivity({ action: 'gv_reverse', entity: 'expense', entity_id: exp.id, meta: { gv_number: data?.gv_number, reverses: gv.gv_number } }) } catch (e) {}
    if (onUpdated) onUpdated()
  }

  async function acknowledge() {
    if (saving) return
    setSaving(true)
    // One atomic call (status change + any re-debit, if accepting after a
    // flag) -- a failed re-debit now rolls back the status change too,
    // instead of leaving it acknowledged with no matching wallet movement.
    var { error } = await supabase.rpc('fn_acknowledge_expense', { p_expense_id: exp.id })
    if (error) { alert('Acknowledge failed: ' + error.message); setSaving(false); onUpdated(); return }
    try { await logActivity('EXPENSE_ACKNOWLEDGE', (exp.description || 'Expense') + ' | ' + formatPoints(exp.amount_paise)) } catch (_) {}
    setSaving(false)
    onUpdated()
  }

  async function flag() {
    if (!rejectReason.trim()) return
    if (saving) return
    setSaving(true)
    var { error } = await supabase.rpc('fn_flag_expense', { p_expense_id: exp.id, p_reason: rejectReason.trim() })
    if (error) { alert('Flag failed: ' + error.message); setSaving(false); onUpdated(); return }
    try { await logActivity('EXPENSE_FLAG', (exp.description || 'Expense') + ' | Refund ' + formatPoints(walletExposure(exp)) + ' | ' + rejectReason.trim()) } catch (_) {}
    setSaving(false)
    onUpdated()
  }

  async function deduct() {
    if (!rejectReason.trim() || !deductionAmount || Number(deductionAmount) <= 0) return
    if (saving) return
    var deductionPaise = Math.round(Number(deductionAmount) * 100)
    if (deductionPaise > walletExposure(exp)) { alert('Deduction cannot exceed the amount actually paid in cash: ' + formatPoints(walletExposure(exp))); return }
    setSaving(true)
    var { error } = await supabase.rpc('fn_deduct_expense', {
      p_expense_id: exp.id,
      p_reason: rejectReason.trim(),
      p_deduction_type: deductionType.trim() || null,
      p_deduction_paise: deductionPaise,
    })
    if (error) { alert('Deduction failed: ' + error.message); setSaving(false); onUpdated(); return }
    try { await logActivity('EXPENSE_DEDUCT', (exp.description || 'Expense') + ' | Deduction ' + formatPoints(deductionPaise) + ' | ' + rejectReason.trim()) } catch (_) {}
    setSaving(false)
    onUpdated()
  }

  async function resubmit() {
    if (saving) return
    if (!(await appConfirm('Resubmit this expense for review? ' + formatPoints(walletExposure(exp)) + ' will be deducted from your wallet again.'))) return
    setSaving(true)
    var { error } = await supabase.rpc('fn_resubmit_expense', { p_expense_id: exp.id })
    if (error) { alert('Resubmit failed: ' + error.message); setSaving(false); onUpdated(); return }
    try { await logActivity('EXPENSE_RESUBMIT', (exp.description || 'Expense') + ' | ' + formatPoints(walletExposure(exp))) } catch (_) {}
    onUpdated()
    setSaving(false)
  }

  async function deleteExp() {
    // A ref, not the `saving` state: several fast clicks all run before React
    // re-renders with saving=true, so the state check let each of them
    // through and the 2nd/3rd call failed with "already_deleted". The ref
    // flips on the first click itself. It stays set after a successful
    // delete too, so the button can't fire again while the screen closes.
    if (deleteLockRef.current) return
    deleteLockRef.current = true
    setSaving(true)
    // One atomic server-side call — it does the soft-delete and the refund
    // (only when a debit actually exists to refund against) together, rather
    // than two unguarded client-orchestrated steps.
    var { error } = await supabase.rpc('fn_delete_expense_and_refund', {
      p_expense_id: exp.id, p_delete_reason: deleteReason.trim() || null,
    })
    // Already deleted (an earlier click got there first, or another tab) is
    // the outcome that was asked for, not a failure.
    var alreadyGone = error && /already_deleted/.test(error.message || '')
    if (error && !alreadyGone) { alert('Delete failed: ' + error.message); deleteLockRef.current = false; setSaving(false); return }
    if (alreadyGone) { onUpdated(); return }
    try { await logActivity('EXPENSE_DELETE', (exp.description || 'Expense') + (deleteReason.trim() ? ' | ' + deleteReason.trim() : '')) } catch (_) {}
    onUpdated()
  }

  return (
    <div className="@container space-y-3 pb-4">
      {/* The phone shell's header carries a back arrow, so this screen adds
          none there — the duplicate cost a whole row above the fold, and the
          amount should lead: it is the one fact you open this screen to
          check.

          The admin shell has no back arrow, only a breadcrumb, so there it
          has to provide its own or the screen is a dead end. */}
      {onBack && (
        <button type="button" onClick={onBack}
          className="inline-flex items-center gap-1.5 h-8 px-2 -ml-1 rounded-lg text-[13px] font-semibold text-slate-600 hover:bg-white hover:text-slate-900 transition-colors">
          <Icon name="arrowLeft" size={15} />
          {backLabel || 'Back to expenses'}
        </button>
      )}
      <div className="bg-white border border-slate-200 rounded-2xl px-4 py-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.05)]">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[10px] font-bold uppercase tracking-[0.1em] text-slate-500">Total</p>
            <p className="mt-1 text-[26px] font-bold text-slate-900 tabular-nums leading-none tracking-[-0.02em]">
              {formatPoints(exp.amount_paise)}
            </p>
          </div>
          <div className="shrink-0 text-right">
            <span className={"text-[10px] font-bold uppercase tracking-[0.08em] px-2 py-1 rounded-full " + (APPROVAL_STATUS_COLORS[exp.status] || 'bg-slate-100 text-slate-600')}>
              {APPROVAL_STATUS_LABELS[exp.status] || exp.status}
            </span>
            {exp.status === 'acknowledged' && acknowledgerName && (
              <p className="text-[10px] text-slate-400 mt-1">
                By <span className="font-semibold text-slate-600">{acknowledgerName}</span>{exp.acknowledged_at ? ' · ' + formatDate(exp.acknowledged_at) : ''}
              </p>
            )}
          </div>
        </div>
        <p className="mt-3 text-[14px] font-semibold text-slate-900 leading-snug">{exp.description || 'Expense'}</p>
        <p className="mt-0.5 text-[11.5px] font-medium text-slate-500">
          {exp.profiles?.name || '—'} · {formatDate(exp.expense_date)}
        </p>
      </div>

      {exp.status === 'rejected' && exp.rejection_reason && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3">
          <p className="text-xs font-bold text-red-700 mb-0.5">Rejection Reason</p>
          <p className="text-sm text-red-600">{exp.rejection_reason}</p>
        </div>
      )}

      {isDeleted && (
        <div className="bg-slate-100 border border-slate-300 rounded-lg p-3">
          <p className="flex items-center gap-1.5 text-xs font-bold text-slate-700 mb-0.5">
            <Icon name="trash" size={13} />
            Deleted by user
          </p>
          {exp.delete_reason && <p className="text-sm text-slate-600">{exp.delete_reason}</p>}
          <p className="text-[11px] text-slate-500 mt-1">
            {exp.deleted_at ? new Date(exp.deleted_at).toLocaleString() : ''}
          </p>
        </div>
      )}

      {(exp.status === 'flagged' || exp.status === 'deducted') && exp.flag_reason && (
        <div className={"border rounded-lg p-3 " + (exp.status === 'deducted' ? "bg-red-50 border-red-200" : "bg-amber-50 border-amber-200")}>
          <p className={"flex items-center gap-1.5 text-xs font-bold mb-0.5 " + (exp.status === 'deducted' ? "text-red-700" : "text-amber-700")}>
            <Icon name={exp.status === 'deducted' ? 'banknote' : 'alert'} size={13} />
            {exp.status === 'deducted' ? 'Deducted' : 'Resubmit — Fix & Resend'}
          </p>
          <p className={"text-sm " + (exp.status === 'deducted' ? "text-red-600" : "text-amber-600")}>{exp.flag_reason}</p>
          {exp.deduction_type && (
            <p className="text-xs text-red-500 mt-1">Type: {exp.deduction_type}</p>
          )}
          {exp.penalty_paise > 0 && (
            <p className="text-sm font-bold text-red-700 mt-1">Deduction: {formatPoints(exp.penalty_paise)}</p>
          )}
          {exp.status === 'deducted' && penalizerName && (
            <p className="text-[11px] text-red-500 mt-1">
              By <span className="font-semibold">{penalizerName}</span>{exp.penalized_at ? ' · ' + formatDate(exp.penalized_at) : ''}
            </p>
          )}
          {exp.status === 'flagged' && reviewerName && (
            <p className="text-[11px] text-amber-600 mt-1">
              By <span className="font-semibold">{reviewerName}</span>{exp.reviewed_at ? ' · ' + formatDate(exp.reviewed_at) : ''}
            </p>
          )}
          {exp.status === 'flagged' && (
            <p className="text-[11px] text-amber-500 mt-1">Wallet refunded. Edit and resubmit, or delete this expense.</p>
          )}
        </div>
      )}

      <div className="space-y-4 @3xl:grid @3xl:grid-cols-12 @3xl:gap-5 @3xl:space-y-0 @3xl:items-start">
        {/* Side by side, the receipt stays in view while a long item list
            scrolls past it, so the photo and the lines can be read together. */}
        <div className="@3xl:col-span-6 @3xl:sticky @3xl:top-0">

      {receipts.length > 0 ? (
        <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.05)]">
          <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2">
            <p className="text-[10px] font-bold text-slate-500 uppercase tracking-[0.1em]">
              {receipts.length === 1 && receipts[0].isVoice ? '🎙 Voice Receipt' : (receipts.length > 1 ? '📎 Receipts (' + receipts.length + ')' : '📎 Receipt')}
            </p>
            {receipts.filter(function (r) { return r.isImage }).length > 1 && (
              <button type="button" onClick={function () {
                printReceipts(receipts.filter(function (r) { return r.isImage }).map(function (r) { return { url: r.url, rotation: imgRotations[r.path] || 0 } }))
              }} className="inline-flex items-center gap-1 text-[10.5px] font-bold text-indigo-600 hover:text-indigo-800">
                <Icon name="print" size={12} />
                Print all
              </button>
            )}
          </div>
          <div className="p-3 space-y-2">
            {receipts.map(function (r, rIdx) {
              if (r.isVoice) {
                return (
                  <div key={rIdx} className="rounded-xl border border-slate-200 bg-white p-2.5">
                    <audio controls preload="auto" className="w-full"
                      onLoadedMetadata={function (ev) {
                        // MediaRecorder WebM lacks proper cues → playback stops after first cluster (~3s).
                        // Force browser to scan the whole file to build a runtime seek index.
                        var a = ev.target
                        var fixed = false
                        function reset() {
                          if (fixed) return
                          fixed = true
                          try { a.currentTime = 0 } catch (_) {}
                          a.removeEventListener('timeupdate', reset)
                          a.removeEventListener('durationchange', reset)
                        }
                        try {
                          a.currentTime = 1e101
                          a.addEventListener('timeupdate', reset)
                          a.addEventListener('durationchange', reset)
                        } catch (_) {}
                      }}>
                      <source src={r.url} type="audio/webm" />
                      <source src={r.url} />
                      Your browser cannot play this audio.
                    </audio>
                    {/* A way out if the player cannot cope with the recording,
                        not a second heading. Underlined and lettered ⬇ it read
                        as a warning about the thing above it; it is a quiet
                        offer sitting under the control it belongs to. */}
                    <a href={r.url} download target="_blank" rel="noopener noreferrer"
                      className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-slate-400 hover:text-indigo-600 transition-colors">
                      <Icon name="download" size={12} />
                      Download
                    </a>
                  </div>
                )
              }
              if (r.isImage) {
                return (
                  <div key={rIdx} className="relative">
                    <img
                      src={r.url} alt={"Receipt " + (rIdx + 1)}
                      onClick={function () { setImgFullscreen(r.url); setFullscreenIdx(rIdx) }}
                      style={{ transform: 'rotate(' + (imgRotations[r.path] || 0) + 'deg)', transition: 'transform 0.2s' }}
                      /* Capped against the viewport, not at a fixed 520px. A
                         receipt is a photograph of a piece of paper, so it is
                         always the tallest thing here and it is what decides
                         whether the panel fits on a screen — 520px did on a tall
                         one and did not on a laptop. Tapping it opens the
                         full-screen viewer, which is where a receipt is actually
                         read. */
                      className="w-full max-h-72 @3xl:max-h-[72vh] object-contain rounded-lg border border-slate-100 bg-slate-50 cursor-zoom-in active:opacity-80"
                    />
                    <div className="absolute top-2 right-2 flex items-center gap-1.5">
                      <button type="button" onClick={function (e) { e.stopPropagation(); printReceipts([{ url: r.url, rotation: imgRotations[r.path] || 0 }]) }}
                        title="Print" aria-label="Print receipt"
                        className="w-8 h-8 bg-black/50 hover:bg-black/70 text-white rounded-full flex items-center justify-center">
                        <Icon name="print" size={14} />
                      </button>
                      <button type="button" onClick={function (e) { rotateImg(r.path, e) }} title="Rotate" aria-label="Rotate receipt"
                        className="w-8 h-8 bg-black/50 hover:bg-black/70 text-white rounded-full flex items-center justify-center">
                        <Icon name="refresh" size={15} />
                      </button>
                    </div>
                    {receipts.length === 1 && (
                      <p className="mt-1.5 flex items-center justify-center gap-1 text-[11px] font-medium text-slate-400">
                        <Icon name="search" size={11} />Tap the receipt to enlarge
                      </p>
                    )}
                  </div>
                )
              }
              return (
                <a key={rIdx} href={r.url} target="_blank" rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-indigo-600 bg-indigo-50 border border-indigo-200 rounded-lg hover:bg-indigo-100 transition-colors">
                  📎 View Attachment {receipts.length > 1 ? '#' + (rIdx + 1) : ''}
                </a>
              )
            })}
            {receipts.length > 1 && receipts.some(function (r) { return r.isImage }) && (
              <p className="text-[10px] text-slate-500 text-center pt-1">Tap any image to enlarge</p>
            )}
          </div>
        </div>
      ) : (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 flex items-center gap-2">
          <span className="shrink-0 text-amber-600"><Icon name="alert" size={16} /></span>
          <p className="text-[13px] font-semibold text-amber-800">No receipt attached</p>
        </div>
      )}

      {/* The stamp takes the room under the receipt. This column is the shorter
          of the two, so on a wide screen it ended in a long blank while the
          decision buttons filled the other side — and the one thing that says
          this bill has already been through finance was a 22px chip at the far
          end of the column you were not looking at. */}
      {(exp.checked_by || exp.tally_entered_by) && (
        <div className="hidden @3xl:flex items-center justify-center gap-3 pt-6">
          {exp.tally_entered_by && (
            <EnteredMark
              entered
              enteredByName={enteredByName}
              enteredAt={exp.tally_entered_at}
              canToggle={canMarkEntered}
              canUnenter={exp.tally_entered_by === profile?.id || isAdmin || isAuditor}
              busy={enterBusy}
              onToggle={toggleEntered}
            />
          )}
          {exp.checked_by && (
            <CheckedStamp
              variant="stamp"
              checked
              checkerName={checkedByName}
              checkedAt={exp.checked_at}
              canToggle={canMarkChecked}
              canUncheck={exp.checked_by === profile?.id || isAdmin || isAuditor}
              busy={checkBusy}
              onToggle={toggleChecked}
            />
          )}
        </div>
      )}

      {imgFullscreen && createPortal((
        <div
          onClick={function () { setImgFullscreen(''); setFullscreenIdx(-1) }}
          className="fixed inset-0 z-[9998] bg-black/90 flex items-center justify-center p-4"
          style={{ margin: 0 }}
        >
          <button
            onClick={function () { setImgFullscreen(''); setFullscreenIdx(-1) }}
            aria-label="Close"
            className="absolute top-4 right-4 w-10 h-10 bg-white/20 text-white rounded-full flex items-center justify-center hover:bg-white/30"
          ><Icon name="close" size={20} /></button>
          <button
            onClick={function (e) { rotateImg(receipts[fullscreenIdx] ? receipts[fullscreenIdx].path : fullscreenIdx, e) }}
            title="Rotate" aria-label="Rotate receipt"
            className="absolute top-4 right-16 w-10 h-10 bg-white/20 text-white rounded-full flex items-center justify-center hover:bg-white/30"
          ><Icon name="refresh" size={18} /></button>
          <button
            onClick={function (e) {
              e.stopPropagation()
              var rotKey = receipts[fullscreenIdx] ? receipts[fullscreenIdx].path : fullscreenIdx
              printReceipts([{ url: imgFullscreen, rotation: imgRotations[rotKey] || 0 }])
            }}
            title="Print" aria-label="Print receipt"
            className="absolute top-4 right-28 w-10 h-10 bg-white/20 text-white rounded-full flex items-center justify-center hover:bg-white/30"
          ><Icon name="print" size={17} /></button>
          {(function () {
            var rotKey = receipts[fullscreenIdx] ? receipts[fullscreenIdx].path : fullscreenIdx
            var rot = imgRotations[rotKey] || 0
            var rotated90 = rot === 90 || rot === 270
            return (
              <img src={imgFullscreen} alt="Receipt"
                onClick={function (e) { e.stopPropagation() }}
                onDoubleClick={function (e) { e.stopPropagation(); toggleZoom() }}
                onWheel={onImgWheel}
                onTouchStart={function (e) { e.stopPropagation(); onImgTouchStart(e) }}
                onTouchMove={function (e) { e.stopPropagation(); onImgTouchMove(e) }}
                onTouchEnd={function (e) { e.stopPropagation(); onImgTouchEnd(e) }}
                onMouseDown={function (e) { e.stopPropagation(); onImgMouseDown(e) }}
                onMouseMove={function (e) { e.stopPropagation(); onImgMouseMove(e) }}
                onMouseUp={function (e) { e.stopPropagation(); onImgMouseUp() }}
                onMouseLeave={onImgMouseUp}
                style={{
                  transform: 'translate(' + zoomPan.x + 'px, ' + zoomPan.y + 'px) rotate(' + rot + 'deg) scale(' + zoomScale + ')',
                  transition: dragRef.current || pinchRef.current ? 'none' : 'transform 0.2s',
                  maxWidth: rotated90 ? '85vh' : '100%',
                  maxHeight: rotated90 ? '85vw' : '100%',
                  touchAction: 'none',
                  cursor: zoomScale > 1 ? 'grab' : 'zoom-in',
                }}
                className="object-contain rounded-lg select-none" />
            )
          })()}
          {/* Manual zoom -- pinch, scroll wheel or double-tap/click all drive
              the same scale, but a receipt is often read on a desktop trackpad
              with no pinch gesture at all, so an explicit +/- stays on screen
              too. */}
          <div
            onClick={function (e) { e.stopPropagation() }}
            className="absolute bottom-6 left-1/2 -translate-x-1/2 flex items-center gap-1 bg-white/10 rounded-full px-1.5 py-1.5">
            <button type="button" onClick={function () { zoomBy(-0.5) }} disabled={zoomScale <= 1}
              aria-label="Zoom out"
              className="w-9 h-9 rounded-full flex items-center justify-center text-white hover:bg-white/20 disabled:opacity-30 disabled:hover:bg-transparent">
              <Icon name="minus" size={18} />
            </button>
            <span className="w-12 text-center text-[12px] font-bold text-white tabular-nums" data-notranslate>
              {Math.round(zoomScale * 100) + '%'}
            </span>
            <button type="button" onClick={function () { zoomBy(0.5) }} disabled={zoomScale >= 4}
              aria-label="Zoom in"
              className="w-9 h-9 rounded-full flex items-center justify-center text-white hover:bg-white/20 disabled:opacity-30 disabled:hover:bg-transparent">
              <Icon name="plus" size={18} />
            </button>
          </div>
        </div>
      ), document.body)}

        </div>
        <div className="@3xl:col-span-6 space-y-4">

      <div className="bg-white border border-slate-200 rounded-2xl px-4 divide-y divide-slate-100 shadow-[0_1px_2px_rgba(15,23,42,0.05)]">
        {/* Base and GST only earn their rows when there is actually tax to
            split out; the total already leads the screen. */}
        {(exp.tax_paise || 0) > 0 && (
          <Row label="Base" money value={formatPoints((exp.amount_paise || 0) - (exp.tax_paise || 0))} />
        )}
        {(exp.tax_paise || 0) > 0 && <Row label="GST" money value={formatPoints(exp.tax_paise)} />}
        <Row label="Date" value={formatDate(exp.expense_date)} />
        {exp.expense_types?.name && (
          <Row label="Type" value={exp.expense_types.name + (exp.expense_sub_types?.name ? ' › ' + exp.expense_sub_types.name : '')} />
        )}
        {/* exp.vendor_name is the resolved form of whatever the sub-type's own
            vendor lookup extra field holds (see ExpenseForm.jsx's vendorLegacyName) —
            a sub-type with one of those already shows it below via the extra_fields
            loop, under its own real label, so showing the generic "Vendor" row too
            would just repeat the exact same value twice. */}
        {exp.vendor_name && !(exp.expense_sub_types?.extra_fields || []).some(function (f) { return f.type === 'lookup' && f.source === 'vendors' }) &&
          <Row label="Vendor" value={exp.vendor_name} />}
        {/* Split-payment purchases put part of the bill on vendor credit
            rather than debiting the wallet in full — worth showing here,
            not just in the vendor ledger, since the headline Total alone
            doesn't say how much of it actually left the wallet just now. */}
        {(exp.payment_credit_paise || 0) > 0 && (
          <>
            <Row label="Paid Now (Cash)" money value={formatPoints(exp.payment_cash_paise || 0)} />
            <Row label="On Vendor Credit" money value={formatPoints(exp.payment_credit_paise)} />
            {(exp.payment_credit_cash_paise || 0) > 0 && (
              <Row label="— Credit via Cash" money
                value={formatPoints(exp.payment_credit_cash_paise) + (exp.cash_due_date ? ' · due ' + formatDate(exp.cash_due_date) : '')} />
            )}
            {(exp.payment_credit_bank_paise || 0) > 0 && (
              <Row label="— Credit via Bank" money
                value={formatPoints(exp.payment_credit_bank_paise) + (exp.bank_due_date ? ' · due ' + formatDate(exp.bank_due_date) : '')} />
            )}
          </>
        )}
        {exp.travel_from && (
          <Row label="Travel" value={exp.travel_from + (exp.travel_to ? ' → ' + exp.travel_to : '') + (exp.travel_mode ? ' (' + exp.travel_mode + ')' : '')} />
        )}
        {exp.events?.event_name && <Row label="Event" value={exp.events.event_name} />}
        {exp.events?.function_date && <Row label="Event Date" value={formatDate(exp.events.function_date)} />}
        {exp.events?.venue_name && <Row label="Venue" value={exp.events.venue_name} />}
        {/* Item-purchase expenses aren't anchored to an event, so they carry
            their own venue instead -- same "items go to venue" value
            OrderingSheetForm.jsx's own auto-fill reads (first item receipt's
            venue_id, else the one distinct allocation venue). Skipped when
            an event's own venue is already shown above, so a future expense
            that somehow has both never shows "Venue" twice. */}
        {!exp.events?.venue_name && (function () {
          var receipts = (exp.metadata && Array.isArray(exp.metadata.item_receipts)) ? exp.metadata.item_receipts : []
          var vId = receipts.length && receipts[0].venue_id != null ? receipts[0].venue_id : null
          if (vId == null) {
            var allocVenueIds = Array.from(new Set((allocations || []).map(function (a) { return a.venue_id }).filter(function (v) { return v != null })))
            if (allocVenueIds.length === 1) vId = allocVenueIds[0]
          }
          if (vId == null) return null
          var v = (refData.venues || []).find(function (x) { return x.id === vId })
          if (!v) return null
          return <Row label="Venue" value={(v.code ? v.code + ' — ' : '') + v.name} />
        })()}
        {exp.events?.pax > 0 && <Row label="Pax" value={exp.events.pax} />}
        {exp.expense_sub_types?.extra_fields && exp.expense_sub_types.extra_fields.map(function (field) {
          var val = (exp.metadata && exp.metadata[field.key]) || exp[field.key] || null
          if (!val) return null
          var display = val
          if (field.type === 'lookup' && field.source) {
            display = lookupLabels[field.source + ':' + String(val)] || val
          }
          return <Row key={field.key} label={field.label} value={display} />
        })}
        <Row label="Submitted" value={exp.created_at ? formatDate(exp.created_at) : '—'} />
      </div>

      {(function () {
        var items = (exp.metadata && Array.isArray(exp.metadata.item_receipts)) ? exp.metadata.item_receipts : []
        if (items.length === 0) return null
        var itemsTotal = items.reduce(function (s, it) { return s + ((Number(it.qty) || 0) * (Number(it.rate_paise) || 0)) }, 0)
        return (
          <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.05)]">
            <div className="px-4 py-2 bg-indigo-50 border-b border-indigo-100 flex items-center justify-between">
              <div className="flex items-center gap-2 flex-wrap">
                <p className="text-xs font-bold text-indigo-700 uppercase tracking-wider">Items ({items.length})</p>
                {exp.item_receipt_status && (
                  <span className={"text-[10px] font-bold uppercase px-1.5 py-0.5 rounded " + (exp.item_receipt_status === 'received' ? 'bg-green-100 text-green-700' : 'bg-amber-100 text-amber-700')}>
                    {exp.item_receipt_status}
                  </span>
                )}
              </div>
              {itemsTotal > 0 && <p className="text-xs font-bold text-slate-700">{formatPoints(itemsTotal)}</p>}
            </div>
            <div className="divide-y divide-slate-100">
              {items.map(function (it, i) {
                var qty = Number(it.qty) || 0
                var rate = Number(it.rate_paise) || 0
                var subtotal = qty * rate
                return (
                  <div key={i} className="px-4 py-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-slate-800 truncate">{it.query || '—'}</p>
                        {/* Quantity × rate read together, in one fixed-width
                            slot, so the match tags after it line up row under row. */}
                        <div className="flex items-center gap-1.5 mt-0.5 flex-nowrap min-w-0 whitespace-nowrap">
                          <span className="shrink-0 w-[8.5rem] truncate text-[11px] text-slate-500">
                            {qty} {it.unit || ''}{rate > 0 ? ' × ' + formatPoints(rate) : ''}
                          </span>
                          {it.matched_item_id && it.matched_source && (
                            <span className="shrink-0 text-[10px] font-semibold text-indigo-600 bg-indigo-50 px-1.5 py-0.5 rounded">
                              {it.matched_source === 'catering_store' ? 'Catering match' : 'Inventory match'}
                            </span>
                          )}
                          {!it.matched_item_id && (
                            <span className="shrink-0 text-[10px] font-semibold text-amber-700 bg-amber-50 px-1.5 py-0.5 rounded">New item</span>
                          )}
                        </div>
                        <DescriptionNote text={it.notes} label="Notes" className="mt-1" />
                      </div>
                      {subtotal > 0 && <span className="text-sm font-bold text-slate-900 shrink-0">{formatPoints(subtotal)}</span>}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )
      })()}

      {canOpenOrderingSheet && (
        <div className="flex flex-col items-start gap-1">
          <button type="button" onClick={function () { onOpenOrderingSheet() }} disabled={!hasItemLines}
            className="inline-flex items-center gap-2 h-11 px-4 rounded-xl bg-indigo-600 text-[13.5px] font-bold text-white hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors">
            <Icon name="fileText" size={15} />
            {orderingSheetExists ? 'Open Ordering Sheet' : 'Create Ordering Sheet'}
          </button>
          {!hasItemLines && <p className="text-[11.5px] text-slate-400 pl-1">Add item lines to this expense first.</p>}
        </div>
      )}

      {(function () {
        var shownAllocations = allocations.filter(function (a) { return a.source !== 'auto_default' })
        if (shownAllocations.length === 0) return null
        return (
        <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.05)]">
          <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-3">
            <p className="text-[10px] font-bold text-slate-500 uppercase tracking-[0.1em]">
              Allocations
              <span className="ml-1.5 text-slate-400" data-notranslate>({shownAllocations.length})</span>
            </p>
            <p className="text-xs font-bold text-slate-700 tabular-nums" data-notranslate>
              {formatPoints(shownAllocations.reduce(function (s, a) { return s + (a.amount_paise || 0) }, 0))}
            </p>
          </div>
          <div className="divide-y divide-slate-100">
            {shownAllocations.map(function (a) {
              var deptLabel = a.department_id && allocVenues['d_' + a.department_id] ? allocVenues['d_' + a.department_id] : a.department || '—'
              var typeLabel = a.expense_type_id && allocVenues['et_' + a.expense_type_id] ? allocVenues['et_' + a.expense_type_id] : null
              var subTypeLabel = a.expense_sub_type_id && allocVenues['est_' + a.expense_sub_type_id] ? allocVenues['est_' + a.expense_sub_type_id] : null
              var venueLabel = a.venue_id && allocVenues['v_' + a.venue_id] ? allocVenues['v_' + a.venue_id] : null
              var subVenueLabel = a.sub_venue_id && allocVenues['sv_' + a.sub_venue_id] ? allocVenues['sv_' + a.sub_venue_id] : null
              // Period-mode row (ExpenseForm.jsx) -- this allocation hit its
              // own function's ledger instead of (or regardless of) whatever
              // the whole expense's own event_id is.
              var functionLabel = a.event_id && allocVenues['ev_' + a.event_id] ? allocVenues['ev_' + a.event_id] : null
              // Four lines of the same size and nearly the same grey, stacked
              // flush left, read as one paragraph — you have to parse each one
              // to learn what it is. They are four different kinds of thing, so
              // each gets its own mark: the department leads at heading weight,
              // the account path carries a tag, the venue a pin, and the note
              // sits behind a rule instead of in faint italics.
              return (
                <div key={a.id} role="button" tabIndex={0}
                  onClick={function () { setAllocView(a) }}
                  onKeyDown={function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setAllocView(a) } }}
                  className="px-4 py-3 cursor-pointer hover:bg-indigo-50/50 active:bg-indigo-50 transition-colors">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="font-display text-[15px] font-bold text-slate-900 leading-snug">{deptLabel}</p>
                      {(typeLabel || subTypeLabel) && (
                        <p className="flex items-center gap-1.5 text-[12.5px] font-semibold text-indigo-600">
                          <Icon name="tag" size={12} className="shrink-0 text-indigo-400" />
                          <span className="min-w-0 truncate">
                            {typeLabel || '—'}
                            {subTypeLabel && <><span className="mx-1 text-indigo-300">›</span>{subTypeLabel}</>}
                          </span>
                        </p>
                      )}
                      {venueLabel && (
                        <p className="flex items-center gap-1.5 text-[12.5px] font-medium text-slate-500">
                          <Icon name="mapPin" size={12} className="shrink-0 text-slate-400" />
                          <span className="min-w-0 truncate">{venueLabel}{subVenueLabel ? ' › ' + subVenueLabel : ''}</span>
                        </p>
                      )}
                      {functionLabel && (
                        <p className="flex items-center gap-1.5 text-[12.5px] font-medium text-indigo-500">
                          <Icon name="calendar" size={12} className="shrink-0 text-indigo-400" />
                          <span className="min-w-0 truncate">{functionLabel}</span>
                        </p>
                      )}
                    </div>
                    <div className="shrink-0 flex items-center gap-1">
                      {a.amount_paise > 0 && (
                        <span className="text-[15px] font-bold text-slate-900 tabular-nums leading-snug" data-notranslate>
                          {formatPoints(a.amount_paise)}
                        </span>
                      )}
                      <Icon name="chevronRight" size={16} className="text-slate-300" />
                    </div>
                  </div>
                  <DescriptionNote text={a.remarks} label="Remarks" truncate={false} className="mt-2" />
                </div>
              )
            })}
          </div>
        </div>
        )
      })()}

      {allocView && createPortal((function () {
        var a = allocView
        var ev = a.event_id ? allocEvents[a.event_id] : null
        var deptLabel = a.department_id && allocVenues['d_' + a.department_id] ? allocVenues['d_' + a.department_id] : a.department || '—'
        var venueText = a.venue_id && allocVenues['v_' + a.venue_id] ? allocVenues['v_' + a.venue_id] : null
        var subVenueText = a.sub_venue_id && allocVenues['sv_' + a.sub_venue_id] ? allocVenues['sv_' + a.sub_venue_id] : null
        var fnVenue = ev ? [venueLabel(ev.venue_name, refData.venues), (ev.location && ev.location !== ev.venue_name) ? ev.location : null].filter(Boolean).join(' · ') : null
        return (
          <div className="fixed inset-0 z-[9999] bg-slate-900/50 flex items-end sm:items-center justify-center sm:p-4 overscroll-contain touch-none"
            onClick={function () { setAllocView(null) }}>
            <div className="w-full sm:max-w-md max-h-[85vh] overflow-y-auto overscroll-contain touch-pan-y bg-white rounded-t-2xl sm:rounded-2xl shadow-xl"
              onClick={function (e) { e.stopPropagation() }}>
              <div className="sticky top-0 bg-white px-4 py-3 border-b border-slate-200 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[10px] font-bold text-slate-500 uppercase tracking-[0.1em]">Allocation</p>
                  <p className="font-display text-[17px] font-bold text-slate-900 leading-snug">{deptLabel}</p>
                </div>
                <div className="shrink-0 flex items-center gap-2">
                  <span className="text-[17px] font-extrabold text-slate-900 tabular-nums" data-notranslate>{formatPoints(a.amount_paise || 0)}</span>
                  <button type="button" onClick={function () { setAllocView(null) }} aria-label="Close"
                    className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100">
                    <Icon name="close" size={16} />
                  </button>
                </div>
              </div>
              <div className="px-4 py-2 divide-y divide-slate-100">
                <Row label="Department" value={deptLabel} />
                <Row label="Expense type" value={a.expense_type_id ? allocVenues['et_' + a.expense_type_id] : null} />
                <Row label="Sub-type" value={a.expense_sub_type_id ? allocVenues['est_' + a.expense_sub_type_id] : null} />
                <Row label="Venue" value={venueText ? venueText + (subVenueText ? ' › ' + subVenueText : '') : null} />
                {ev && <Row label="Function" value={ev.event_name || null} />}
                {ev && <Row label="Client" value={ev.client_name || null} />}
                {ev && <Row label="Function date" value={ev.function_date ? formatDate(ev.function_date) : null} />}
                {ev && <Row label="Session" value={ev.session || null} />}
                {ev && <Row label="Function venue" value={fnVenue || null} />}
                {ev && <Row label="Contract" value={ev.contract_no ? '#' + ev.contract_no + (ev.department ? ' · ' + ev.department : '') : null} />}
                <Row label="Amount" value={formatPoints(a.amount_paise || 0)} money />
              </div>
              {a.remarks && (
                <div className="px-4 pb-4">
                  <DescriptionNote text={a.remarks} label="Remarks" truncate={false} />
                </div>
              )}
            </div>
          </div>
        )
      })(), document.body)}

      {gvs.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.05)]">
          <div className="px-4 py-2 bg-purple-50 border-b border-purple-100">
            <p className="text-xs font-bold text-purple-700 uppercase tracking-wider">Journal Vouchers ({gvs.length})</p>
          </div>
          <div className="divide-y divide-slate-100">
            {gvs.map(function (gv, gvIdx) {
              var isNewest = gvIdx === 0
              var canReverse = canRaiseGV && isNewest && !gv.is_reversal && !gv.reversed_by_gv_id
              var creator = gvCreators[gv.created_by] || '—'
              var isExpanded = expandedGvId === gv.id
              return (
                <div key={gv.id} className="px-4 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <button onClick={function () { setExpandedGvId(isExpanded ? '' : gv.id) }} className="flex-1 text-left">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs">{isExpanded ? '▼' : '▶'}</span>
                        <span className="text-sm font-bold text-purple-800">{gv.gv_number}</span>
                        {gv.is_reversal && (
                          <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-slate-200 text-slate-700">Reversal</span>
                        )}
                        {gv.reversed_by_gv_id && (
                          <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-red-100 text-red-700">Reversed</span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-500 mt-0.5">{creator} · {formatDate(gv.created_at)}</p>
                      <p className="text-[11px] text-slate-600 mt-0.5 line-clamp-2">{gv.reason}</p>
                    </button>
                    {canReverse && (
                      <button onClick={function () { setReverseGvTarget(gv) }} disabled={reversing}
                        className="shrink-0 h-[22px] inline-flex items-center gap-1 px-2 rounded-md border border-slate-200 bg-white text-[10px] font-bold uppercase tracking-[0.04em] text-slate-600 hover:border-rose-300 hover:text-rose-700 hover:bg-rose-50 transition-colors disabled:opacity-40">
                        <Icon name={reversing ? 'refresh' : 'reverse'} size={10} />
                        Reverse
                      </button>
                    )}
                  </div>
                  {isExpanded && gv.before_fields && gv.after_fields && (
                    <div className="mt-3 bg-purple-50 border border-purple-200 rounded-lg overflow-hidden">
                      <div className="px-3 py-1.5 bg-purple-100 border-b border-purple-200">
                        <span className="text-[10px] font-bold text-purple-800 uppercase tracking-wider">📝 Parent expense field changes</span>
                      </div>
                      <div className="p-3 space-y-1.5">
                        {(function () {
                          var bf = gv.before_fields || {}
                          var af = gv.after_fields || {}
                          var rows = []
                          if (bf.expense_type_id !== af.expense_type_id) {
                            rows.push({ label: 'Expense Type', before: bf.expense_type_name || '—', after: af.expense_type_name || '—' })
                          }
                          if (bf.expense_sub_type_id !== af.expense_sub_type_id) {
                            rows.push({ label: 'Sub-Type', before: bf.expense_sub_type_name || '—', after: af.expense_sub_type_name || '—' })
                          }
                          if (rows.length === 0) return <p className="text-[11px] text-slate-500 italic">No visible field changes.</p>
                          return rows.map(function (r, ri) {
                            return (
                              <div key={ri} className="grid grid-cols-[70px_1fr_16px_1fr] gap-2 items-center text-[11px]">
                                <span className="font-bold text-slate-600 uppercase text-[10px]">{r.label}</span>
                                <span className="line-through text-slate-500 truncate">{r.before}</span>
                                <span className="text-purple-600 font-bold text-center">→</span>
                                <span className="font-semibold text-purple-800 truncate">{r.after}</span>
                              </div>
                            )
                          })
                        })()}
                      </div>
                    </div>
                  )}
                  {isExpanded && (
                    <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-3">
                      {[{ label: 'Before', arr: gv.before_allocations }, { label: 'After', arr: gv.after_allocations }].map(function (side) {
                        var rows = Array.isArray(side.arr) ? side.arr : []
                        return (
                          <div key={side.label} className="bg-slate-50 border border-slate-200 rounded-lg overflow-hidden">
                            <div className="px-2 py-1 bg-slate-100 border-b border-slate-200">
                              <span className="text-[10px] font-bold text-slate-600 uppercase">{side.label}</span>
                            </div>
                            <div className="divide-y divide-slate-100">
                              {rows.length === 0 && <p className="p-2 text-[11px] text-slate-500 italic">—</p>}
                              {rows.map(function (r, ri) {
                                return (
                                  <div key={ri} className="px-2 py-1.5">
                                    <div className="flex items-center justify-between">
                                      <span className="text-[12px] font-medium text-slate-800">{r.department || ('Dept #' + (r.department_id || '?'))}</span>
                                      <span className="text-[12px] font-bold text-slate-900">{formatPoints(r.amount_paise || 0)}</span>
                                    </div>
                                    {r.venue_id && (
                                      <p className="text-[10px] text-slate-500">Venue #{r.venue_id}{r.sub_venue_id ? ' › SV#' + r.sub_venue_id : ''}</p>
                                    )}
                                    <DescriptionNote text={r.remarks} label="Remarks" truncate={false} className="mt-1" />
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Lets an auditor see, before they act, whether the finance controller
          already verified the allocation — separate from acknowledge/send
          back/deduct, which is about the bill itself. */}
      {/* Narrow, there is no blank column to put a stamp in, so the chip stays.
          Wide, the stamp is already drawn above and this row is just the
          prompt for a bill nobody has checked yet. */}
      {(exp.tally_entered_by || canMarkEntered) && (
        <div className={"items-center justify-between py-1 " + (exp.tally_entered_by ? "flex @3xl:hidden" : "flex")}>
          <span className="text-[12px] font-medium text-slate-500">Entered in Tally</span>
          <EnteredMark
            entered={!!exp.tally_entered_by}
            enteredByName={enteredByName}
            enteredAt={exp.tally_entered_at}
            canToggle={canMarkEntered}
            canUnenter={exp.tally_entered_by === profile?.id || isAdmin || isAuditor}
            busy={enterBusy}
            onToggle={toggleEntered}
          />
        </div>
      )}

      {(exp.checked_by || canMarkChecked) && (
        <div className={"items-center justify-between py-1 " + (exp.checked_by ? "flex @3xl:hidden" : "flex")}>
          <span className="text-[12px] font-medium text-slate-500">Finance check</span>
          <CheckedStamp
            checked={!!exp.checked_by}
            checkerName={checkedByName}
            checkedAt={exp.checked_at}
            canToggle={canMarkChecked}
            canUncheck={exp.checked_by === profile?.id || isAdmin || isAuditor}
            busy={checkBusy}
            onToggle={toggleChecked}
          />
        </div>
      )}

      {/* Decide.

          One verdict, then the two ways of not giving it. They were four bars
          of equal width down the panel, which made a side errand look like a
          decision and gave the decision nothing to stand out against.

          Send back and Deduct are the same weight as each other because they
          are the same kind of answer. Deduct says what it is in its text and
          its glyph rather than in a red border — an outlined panel in a second
          colour reads as a second primary, and there is only one here. */}
      {canReview && !rejectMode && (
        <div className="space-y-2">
          {exp.status === 'recorded' && (
            <button onClick={acknowledge} disabled={saving}
              className="w-full inline-flex items-center justify-center gap-2 py-3 rounded-xl text-[13px] font-bold text-white bg-gradient-to-b from-emerald-500 to-emerald-600 shadow-[0_2px_8px_rgba(5,150,105,0.30)] hover:from-emerald-600 hover:to-emerald-700 active:scale-[0.99] disabled:opacity-50 disabled:active:scale-100 transition-all">
              <Icon name="checkCircle" size={16} />
              {saving ? 'Saving...' : 'Acknowledge'}
            </button>
          )}
          <div className="flex gap-2">
            {exp.status === 'flagged' && (
              <button onClick={acknowledge} disabled={saving}
                className="flex-1 inline-flex items-center justify-center gap-2 py-3 rounded-xl text-[13px] font-bold text-white bg-gradient-to-b from-emerald-500 to-emerald-600 shadow-[0_2px_8px_rgba(5,150,105,0.30)] hover:from-emerald-600 hover:to-emerald-700 active:scale-[0.99] disabled:opacity-50 disabled:active:scale-100 transition-all">
                <Icon name="checkCircle" size={16} />
                {saving ? '...' : 'Accept'}
              </button>
            )}
            {exp.status !== 'flagged' && (
              <button onClick={function () { setRejectMode('flag') }} disabled={saving}
                className="flex-1 inline-flex items-center justify-center gap-2 py-3 rounded-xl text-[13px] font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 active:scale-[0.99] disabled:opacity-50 transition-all">
                <Icon name="undo" size={15} />
                Send back
              </button>
            )}
            <button onClick={function () { setRejectMode('deduct') }} disabled={saving}
              className="flex-1 inline-flex items-center justify-center gap-2 py-3 rounded-xl text-[13px] font-semibold text-red-700 bg-white border border-slate-300 hover:bg-red-50 hover:border-red-200 active:scale-[0.99] disabled:opacity-50 transition-all">
              <Icon name="banknote" size={15} />
              Deduct
            </button>
          </div>
        </div>
      )}

      {/* Own it */}
      {canEdit && onEdit && (
        <div className="flex gap-2">
          <button onClick={onEdit} disabled={saving}
            className="flex-1 inline-flex items-center justify-center gap-2 py-3 text-[13px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 active:scale-[0.99] disabled:opacity-50 transition-all">
            <Icon name="edit" size={15} />
            Edit
          </button>
          {canResubmit && (
            <button onClick={resubmit} disabled={saving}
              className="flex-1 inline-flex items-center justify-center gap-2 py-3 text-[13px] font-bold text-white bg-emerald-600 rounded-xl hover:bg-emerald-700 active:scale-[0.99] disabled:opacity-50 disabled:active:scale-100 transition-all">
              <Icon name="refresh" size={15} />
              {saving ? 'Submitting...' : 'Resubmit'}
            </button>
          )}
        </div>
      )}


      {rejectMode && (
        <div className="space-y-3">
          <div className={"border rounded-xl p-3 " + (rejectMode === 'deduct' ? "bg-red-50 border-red-200" : "bg-amber-50 border-amber-200")}>
            <label className={"block text-[11px] font-bold uppercase tracking-[0.08em] mb-1.5 " + (rejectMode === 'deduct' ? "text-red-700" : "text-amber-700")}>
              {rejectMode === 'deduct' ? 'Deduction reason' : 'Reason to send back'} <span className="text-red-500">*</span>
            </label>
            <textarea value={rejectReason}
              onChange={function (e) { setRejectReason(e.target.value) }}
              rows="3" maxLength="500" placeholder={rejectMode === 'deduct' ? 'Reason for deduction...' : 'What is the issue? User will see this.'}
              className={"w-full px-3 py-2.5 bg-white border rounded-xl text-[13px] text-slate-900 focus:outline-none focus:ring-2 resize-none " + (rejectMode === 'deduct' ? "border-red-300 focus:border-red-500 focus:ring-red-500/20" : "border-amber-300 focus:border-amber-500 focus:ring-amber-500/20")}
              style={{ fontSize: '16px' }} />
            {rejectMode === 'deduct' && (
              <div className="mt-2 relative">
                <label className="block text-[11px] font-bold uppercase tracking-[0.08em] text-red-700 mb-1.5">Deduction type</label>
                <input type="text" value={deductionType}
                  onChange={function (e) { setDeductionType(e.target.value); setShowTypeSuggestions(true) }}
                  onFocus={function () { setShowTypeSuggestions(true) }}
                  onBlur={function () { setTimeout(function () { setShowTypeSuggestions(false) }, 200) }}
                  placeholder="e.g. Late submission, Policy violation..."
                  className="w-full px-3 py-2.5 bg-white border border-red-300 rounded-xl text-[13px] text-slate-900 focus:outline-none focus:border-red-500 focus:ring-2 focus:ring-red-500/20"
                  style={{ fontSize: '16px' }} />
                {showTypeSuggestions && deductionTypes.length > 0 && (
                  <div className="absolute z-10 left-0 right-0 mt-1 bg-white border border-slate-200 rounded-lg shadow-lg max-h-40 overflow-y-auto">
                    {deductionTypes.filter(function (t) { return !deductionType || t.toLowerCase().indexOf(deductionType.toLowerCase()) !== -1 }).map(function (t) {
                      return (
                        <button key={t} type="button"
                          onMouseDown={function (e) { e.preventDefault(); setDeductionType(t); setShowTypeSuggestions(false) }}
                          className="w-full text-left px-3 py-2 text-sm hover:bg-red-50 text-slate-700">
                          {t}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
            {rejectMode === 'deduct' && (
              <div className="mt-2">
                <label className="block text-[11px] font-bold uppercase tracking-[0.08em] text-red-700 mb-1.5">Deduction amount (points) <span className="text-red-500">*</span></label>
                <input type="number" min="1" max={walletExposure(exp) / 100} step="any" inputMode="decimal" value={deductionAmount}
                  onChange={function (e) { setDeductionAmount(e.target.value) }}
                  placeholder="0"
                  className="w-full px-3 py-2.5 bg-white border border-red-300 rounded-xl text-[13px] text-slate-900 tabular-nums focus:outline-none focus:border-red-500 focus:ring-2 focus:ring-red-500/20"
                  style={{ fontSize: '16px' }} />
                <p className="mt-1 text-[11px] text-slate-500">Max {formatPoints(walletExposure(exp))} — the amount actually paid in cash</p>
              </div>
            )}
          </div>
          <div className="flex gap-3">
            <button onClick={function () { setRejectMode(false); setRejectReason(''); setDeductionAmount(''); setDeductionType('') }}
              className="flex-1 py-3 text-[13px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 active:scale-[0.99] transition-all">Cancel</button>
            {rejectMode === 'deduct' ? (
              <button onClick={deduct} disabled={saving || !rejectReason.trim() || !deductionAmount || Number(deductionAmount) <= 0 || Math.round(Number(deductionAmount) * 100) > walletExposure(exp)}
                className="flex-1 inline-flex items-center justify-center gap-2 py-3 text-[13px] font-bold text-white bg-red-600 rounded-xl hover:bg-red-700 active:scale-[0.99] disabled:opacity-50 disabled:active:scale-100 transition-all">
                <Icon name="banknote" size={15} />
                {saving ? 'Deducting...' : 'Confirm deduction'}
              </button>
            ) : (
              <button onClick={flag} disabled={saving || !rejectReason.trim()}
                className="flex-1 inline-flex items-center justify-center gap-2 py-3 text-[13px] font-bold text-white bg-amber-600 rounded-xl hover:bg-amber-700 active:scale-[0.99] disabled:opacity-50 disabled:active:scale-100 transition-all">
                <Icon name="undo" size={15} />
                {saving ? 'Sending...' : 'Confirm send back'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* The errands. Neither is a verdict on this expense — one is
          bookkeeping, the other is undoing a mistake — so they sit below the
          rule at the size of what they are, rather than taking a full bar each
          in the middle of the decisions. */}
      {((canRaiseGV && onRaiseGV) || (canDelete && !deleteMode)) && (
        <div className="flex items-center justify-between gap-3 pt-3 border-t border-slate-200">
          {canRaiseGV && onRaiseGV ? (
            <button onClick={onRaiseGV} disabled={saving}
              className="inline-flex items-center gap-1.5 h-9 px-3 -ml-1 rounded-lg text-[12.5px] font-semibold text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 transition-colors">
              <Icon name="fileText" size={15} />
              Raise JV
            </button>
          ) : <span />}
          {canDelete && !deleteMode && (
            <button onClick={function () { setDeleteMode(true) }} disabled={saving}
              className="inline-flex items-center gap-1.5 h-9 px-3 -mr-1 rounded-lg text-[12.5px] font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50 transition-colors">
              <Icon name="trash" size={14} />
              Delete expense
            </button>
          )}
        </div>
      )}

      {deleteMode && (
        <div className="space-y-3">
          <div className="bg-red-50 border border-red-200 rounded-xl p-3">
            <label className="block text-[11px] font-bold uppercase tracking-[0.08em] text-red-700 mb-1.5">Reason for deletion <span className="text-red-500">*</span></label>
            <VoiceInput as="textarea" value={deleteReason}
              onChange={function (e) { setDeleteReason(e.target.value) }}
              rows="2" maxLength="300" placeholder="Why is this expense being deleted..."
              className="w-full px-3 py-2.5 bg-white border border-red-300 rounded-xl text-[13px] text-slate-900 focus:outline-none focus:border-red-500 focus:ring-2 focus:ring-red-500/20 resize-none" />
          </div>
          <div className="flex gap-3">
            <button onClick={function () { setDeleteMode(false); setDeleteReason('') }}
              className="flex-1 py-3 text-[13px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 active:scale-[0.99] transition-all">Cancel</button>
            <button onClick={deleteExp} disabled={saving || !deleteReason.trim()}
              className="flex-1 inline-flex items-center justify-center gap-2 py-3 text-[13px] font-bold text-white bg-red-600 rounded-xl hover:bg-red-700 active:scale-[0.99] disabled:opacity-50 disabled:active:scale-100 transition-all">
              <Icon name="trash" size={15} />
              {saving ? 'Deleting...' : 'Confirm delete'}
            </button>
          </div>
        </div>
      )}
      <ReverseDialog
        open={!!reverseGvTarget}
        busy={reversing}
        onClose={function () { setReverseGvTarget(null) }}
        onConfirm={reverseGv}
        title={'Reverse ' + (reverseGvTarget ? reverseGvTarget.gv_number : 'this JV')}
        description="This posts a reversing JV against the same expense. The original JV stays on the record."
        reasonLabel="Reason for reversing"
        reasonRequired
      />
        </div>
      </div>
    </div>
  )
}

export default ExpenseDetail
