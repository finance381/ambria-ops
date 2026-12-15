import { useState, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import { logActivity } from '../../lib/logger'
import { useReferenceData } from '../../lib/referenceData.jsx'
import Icon from '../../components/ui/Icon'
import SmartSelect from '../../components/ui/SmartSelect'
import EventDatePicker from '../../components/ui/EventDatePicker'
import VoiceInput from '../../components/ui/VoiceInput'
import { prepUpload, uploadWithRetry } from '../../lib/uploadHelper'

// Ranks a name match by how early/exact the hit is — same precedent as
// StoreRequisitionForm's own item search, so "Water Glass" beats "Golgappa
// Water Dispenser Glass" for a search of "water".
function matchRank(name, term) {
  var n = name.toLowerCase()
  if (n === term) return 0
  if (n.indexOf(term) === 0) return 1
  var wordStart = n.indexOf(' ' + term)
  if (wordStart !== -1) return 2
  return 3
}

function rupees(paise) { return '₹' + Math.round((paise || 0) / 100).toLocaleString('en-IN') }
function toYMD(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') }

var LINE_GRID = 'grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_32px] sm:grid-cols-[minmax(0,1fr)_92px_92px_130px_140px_160px_36px]'
var NUM_IN = 'w-full h-9 px-2 text-right border border-slate-200 rounded-lg bg-white sm:bg-slate-50/70 text-slate-900 tabular-nums hover:border-slate-300 focus:outline-none focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20'
var RATE_SOURCE_LABEL = { last_purchase: 'Last purchase', catalog: 'Catalog', manual: 'Manual' }

function StoreTransferForm({ profile, onCancel, onDone }) {
  var ref = useReferenceData()
  var venues = (ref.venues || []).filter(function (v) { return v.active })

  var [fromVenueId, setFromVenueId] = useState('')
  var [toVenueId, setToVenueId] = useState(function () {
    var mine = profile && profile.venue_ids && profile.venue_ids.length ? String(profile.venue_ids[0]) : ''
    return mine
  })
  var [transferDate, setTransferDate] = useState(toYMD(new Date()))
  var [transferNo, setTransferNo] = useState('')
  var [remarks, setRemarks] = useState('')
  // Photos of the physical slip: { id, file, previewUrl }. Uploaded only on
  // submit, so a cancelled form leaves nothing behind in storage.
  var [images, setImages] = useState([])
  var [nextImageId, setNextImageId] = useState(1)
  var [lines, setLines] = useState([])
  var [nextLineId, setNextLineId] = useState(1)
  // Phone: adding an item folds the others down to name · qty · amount and
  // opens the new one. Any folded line opens on a tap and stays open, and an
  // open one can be folded again, so several can be open at once.
  var [openIds, setOpenIds] = useState([])
  function openLine(id) { setOpenIds(function (prev) { return prev.indexOf(id) === -1 ? prev.concat([id]) : prev }) }
  function foldLine(id) { setOpenIds(function (prev) { return prev.filter(function (x) { return x !== id }) }) }

  var [invSearch, setInvSearch] = useState('')
  var [invResults, setInvResults] = useState([])
  var [invHlIdx, setInvHlIdx] = useState(-1)
  var [invSearching, setInvSearching] = useState(false)

  var [saving, setSaving] = useState(false)
  var [error, setError] = useState('')

  function patchLine(lineId, patch) {
    setLines(function (prev) { return prev.map(function (l) { return l.id === lineId ? Object.assign({}, l, patch) : l }) })
  }

  function fetchAvailable(itemSource, itemId, venueId) {
    if (!venueId) return Promise.resolve(null)
    var table = itemSource === 'catering_store' ? 'cs_venue_allocations' : 'venue_allocations'
    return supabase.from(table).select('qty').eq('item_id', itemId).eq('venue_id', Number(venueId))
      .then(function (res) {
        if (res.error) return null
        return (res.data || []).reduce(function (sum, r) { return sum + (Number(r.qty) || 0) }, 0)
      })
  }

  // Re-checks every line's available stock whenever the sending venue
  // changes (picked after lines were already added, or changed mid-form).
  useEffect(function () {
    if (!fromVenueId || lines.length === 0) return
    lines.forEach(function (l) {
      fetchAvailable(l.itemSource, l.itemId, fromVenueId).then(function (qty) {
        patchLine(l.id, { availableQty: qty })
      })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromVenueId])

  // Same, but for the receiving venue's current stock of each item — shown
  // alongside the sender's so both sides of the move are visible together.
  useEffect(function () {
    if (!toVenueId || lines.length === 0) return
    lines.forEach(function (l) {
      fetchAvailable(l.itemSource, l.itemId, toVenueId).then(function (qty) {
        patchLine(l.id, { destAvailableQty: qty })
      })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toVenueId])

  function onInvSearchChange(e) {
    var term = e.target.value
    setInvSearch(term)
    setInvHlIdx(-1)
    if (term.trim().length < 2) { setInvResults([]); return }
    var termTrim = term.trim()
    var termLower = termTrim.toLowerCase()
    setInvSearching(true)
    Promise.all([
      supabase.from('inventory_items').select('id, name, unit, rate_paise, category_id').ilike('name', '%' + termTrim + '%').eq('status', 'approved').limit(20),
      supabase.from('catering_store_items').select('id, name, unit, rate_paise, category_id').ilike('name', '%' + termTrim + '%').eq('status', 'approved').limit(20),
    ]).then(function (res) {
      var inv = (res[0].data || []).map(function (it) { return { itemSource: 'inventory', itemId: it.id, name: it.name, unit: it.unit, catalogRatePaise: it.rate_paise != null ? it.rate_paise : null } })
      var cs = (res[1].data || []).map(function (it) { return { itemSource: 'catering_store', itemId: it.id, name: it.name, unit: it.unit, catalogRatePaise: it.rate_paise != null ? it.rate_paise : null } })
      var combined = inv.concat(cs).sort(function (a, b) {
        var ra = matchRank(a.name, termLower), rb = matchRank(b.name, termLower)
        if (ra !== rb) return ra - rb
        return a.name.length - b.name.length
      }).slice(0, 12)
      setInvResults(combined)
      setInvSearching(false)
    })
  }

  function focusQty(lineId) {
    var tries = 0
    function attempt() {
      var el = document.getElementById('st-qty-' + lineId)
      if (el) { el.focus(); try { el.select() } catch (_) {} ; return }
      if (++tries < 10) requestAnimationFrame(attempt)
    }
    requestAnimationFrame(attempt)
  }

  function addItem(pick) {
    var existing = lines.find(function (l) { return l.itemSource === pick.itemSource && l.itemId === pick.itemId })
    if (existing) {
      setInvSearch(''); setInvResults([]); setInvHlIdx(-1)
      openLine(existing.id)
      focusQty(existing.id)
      return
    }
    var lineId = nextLineId
    setOpenIds([lineId])
    setNextLineId(function (n) { return n + 1 })
    var newLine = {
      id: lineId, itemSource: pick.itemSource, itemId: pick.itemId, name: pick.name, unit: pick.unit,
      qty: '', ratePaise: pick.catalogRatePaise == null ? '' : pick.catalogRatePaise, rateSource: pick.catalogRatePaise == null ? null : 'catalog',
      rateEdited: false, availableQty: null, destAvailableQty: null,
    }
    setLines(function (prev) { return prev.concat([newLine]) })
    setInvSearch(''); setInvResults([]); setInvHlIdx(-1)
    focusQty(lineId)

    supabase.rpc('fn_item_latest_rate', { p_item_id: pick.itemId, p_item_source: pick.itemSource }).then(function (res) {
      if (res.error || res.data == null) return
      setLines(function (prev) { return prev.map(function (l) { return (l.id === lineId && !l.rateEdited) ? Object.assign({}, l, { ratePaise: res.data, rateSource: 'last_purchase' }) : l }) })
    })
    fetchAvailable(pick.itemSource, pick.itemId, fromVenueId).then(function (qty) {
      patchLine(lineId, { availableQty: qty })
    })
    fetchAvailable(pick.itemSource, pick.itemId, toVenueId).then(function (qty) {
      patchLine(lineId, { destAvailableQty: qty })
    })
  }

  // Qty is a text box (inputMode decimal keeps the number keypad): a
  // type="number" box won't let us move the caret, and on a tap the caret
  // lands wherever the finger did. Digits and one dot only.
  function changeQty(lineId, e) {
    var raw = e.target.value.replace(/[^0-9.]/g, '')
    var dot = raw.indexOf('.')
    if (dot !== -1) raw = raw.slice(0, dot + 1) + raw.slice(dot + 1).replace(/\./g, '')
    patchLine(lineId, { qty: raw })
  }
  // Tapping back into a filled qty puts the caret after the last digit.
  function caretToEnd(e) {
    var el = e.target
    setTimeout(function () {
      try { var n = el.value.length; el.setSelectionRange(n, n) } catch (_) {}
    }, 0)
  }
  // Rate is a text box for the same reason as qty. What was typed is kept
  // as rateText so a half-typed "12." keeps its dot; ratePaise is worked out
  // from it. A rate filled in by the app (catalog, last purchase) has no
  // rateText and shows from ratePaise.
  function changeRate(lineId, e) {
    var raw = e.target.value.replace(/[^0-9.]/g, '')
    var dot = raw.indexOf('.')
    if (dot !== -1) raw = raw.slice(0, dot + 1) + raw.slice(dot + 1).replace(/\./g, '').slice(0, 2)
    var paise = raw === '' || raw === '.' ? '' : Math.round((Number(raw) || 0) * 100)
    patchLine(lineId, { ratePaise: paise, rateText: raw, rateSource: 'manual', rateEdited: true })
  }
  function rateShown(l) {
    if (l.rateText != null) return l.rateText
    return l.ratePaise === '' ? '' : String(l.ratePaise / 100)
  }
  function removeLine(lineId) {
    setLines(function (prev) { return prev.filter(function (l) { return l.id !== lineId }) })
  }

  function lineAmount(l) { return (Number(l.qty) || 0) * (Number(l.ratePaise) || 0) }
  var total = lines.reduce(function (sum, l) { return sum + lineAmount(l) }, 0)

  // Only a true blocker — availability is NOT enforced here (the RPC only
  // checks it at fulfil time, since stock can change between now and then;
  // a request for more than is on hand today is a legitimate thing to ask
  // for ahead of a restock). An over-request shows as lineWarning below
  // instead, informational only.
  function lineError(l) {
    var qty = Number(l.qty)
    if (l.qty === '' || !(qty > 0)) return null // caught by submit gating, no need to shout before they've typed anything
    if (l.itemSource === 'inventory' && qty !== Math.trunc(qty)) return 'Whole numbers only'
    if (!(Number(l.ratePaise) > 0)) return 'Enter a rate'
    return null
  }
  function lineWarning(l) {
    var qty = Number(l.qty)
    if (!(qty > 0) || l.availableQty == null) return null
    if (qty > l.availableQty) return 'Only ' + l.availableQty + ' available right now — can still be requested ahead of a restock'
    return null
  }

  var fromCode = (venues.find(function (v) { return String(v.id) === fromVenueId }) || {}).code
  var toCode = (venues.find(function (v) { return String(v.id) === toVenueId }) || {}).code

  var canSubmit = !saving && !!fromVenueId && !!toVenueId && fromVenueId !== toVenueId && lines.length > 0 &&
    lines.every(function (l) {
      var qty = Number(l.qty)
      if (!(qty > 0)) return false
      if (l.itemSource === 'inventory' && qty !== Math.trunc(qty)) return false
      return Number(l.ratePaise) > 0
    })

  function onPickImages(e) {
    var files = Array.prototype.slice.call(e.target.files || [])
    e.target.value = ''
    if (files.length === 0) return
    var startId = nextImageId
    setNextImageId(startId + files.length)
    setImages(function (prev) {
      return prev.concat(files.map(function (f, i) { return { id: startId + i, file: f, previewUrl: URL.createObjectURL(f) } }))
    })
  }
  function removeImage(id) {
    setImages(function (prev) {
      var hit = prev.find(function (im) { return im.id === id })
      if (hit) URL.revokeObjectURL(hit.previewUrl)
      return prev.filter(function (im) { return im.id !== id })
    })
  }

  async function submit() {
    if (!canSubmit || saving) return
    setSaving(true)
    setError('')
    var imagePaths = []
    for (var k = 0; k < images.length; k++) {
      var f = await prepUpload(images[k].file, 200)
      var ext = (images[k].file.name && images[k].file.name.indexOf('.') !== -1) ? images[k].file.name.split('.').pop() : 'jpg'
      var path = profile.id + '/storetransfer_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.' + ext
      var up = await uploadWithRetry('receipts', path, f, { upsert: true })
      if (up.error) {
        if (imagePaths.length) supabase.storage.from('receipts').remove(imagePaths)
        setSaving(false)
        setError('Image upload failed: ' + up.error.message)
        return
      }
      imagePaths.push(path)
    }
    var args = {
      p_from_venue_id: Number(fromVenueId),
      p_to_venue_id: Number(toVenueId),
      p_transfer_date: transferDate,
      p_transfer_no: transferNo.trim() || null,
      p_remarks: remarks.trim() || null,
      p_items: lines.map(function (l) {
        return {
          item_source: l.itemSource, item_id: l.itemId, qty: Number(l.qty),
          rate_paise: l.rateEdited ? Math.round(Number(l.ratePaise) || 0) : null,
        }
      }),
    }
    if (imagePaths.length) args.p_image_paths = imagePaths
    var res = await supabase.rpc('rpc_request_store_transfer', args)
    if (res.error && imagePaths.length) supabase.storage.from('receipts').remove(imagePaths)
    setSaving(false)
    if (res.error) { setError(res.error.message || 'Failed to submit'); return }

    var fromCode = (venues.find(function (v) { return String(v.id) === fromVenueId }) || {}).code || fromVenueId
    var toCode = (venues.find(function (v) { return String(v.id) === toVenueId }) || {}).code || toVenueId
    logActivity('STORE_TRANSFER_REQUEST', '#' + res.data + ' ' + fromCode + ' → ' + toCode + ' ' + rupees(total))
    onDone()
  }

  function swapVenues() {
    var f = fromVenueId
    setFromVenueId(toVenueId)
    setToVenueId(f)
  }

  // Phone keeps its stacked layout; from sm up the page gets the desktop
  // treatment (bigger cards, From → To side by side, stock columns).
  var LBL = 'block text-[12px] font-medium text-slate-500 mb-1 sm:mb-1.5 sm:font-semibold sm:text-slate-600'
  var FIELD = 'w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20'
  var CARD_CLS = 'bg-white border border-slate-200 rounded-xl p-3.5 space-y-3 sm:rounded-2xl sm:p-5 sm:shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)]'
  var HEAD = 'text-[11px] font-semibold text-slate-400 uppercase tracking-wide'

  function venueSelect(value, setValue, other) {
    return (
      <SmartSelect value={value} onChange={function (e) { setValue(e.target.value) }}
        className={FIELD} style={{ fontSize: '15px' }}>
        <option value="">Select venue…</option>
        {venues.filter(function (v) { return String(v.id) !== other }).map(function (v) {
          return <option key={v.id} value={v.id}>{v.code} — {v.name}</option>
        })}
      </SmartSelect>
    )
  }

  // Desktop: each side's stock as a small neutral pill, muted when there is none.
  function stockCell(qty, warnOver, l) {
    var over = warnOver && qty != null && Number(l.qty) > qty
    var tone = qty == null ? 'bg-transparent text-slate-300'
      : Number(qty) === 0 ? 'bg-slate-50 text-slate-400'
      : 'bg-slate-100 text-slate-800'
    return (
      <span className="hidden sm:flex justify-end">
        <span className={'inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-[13px] font-bold tabular-nums ' + tone}
          title={over ? 'Less than the quantity asked for' : undefined}>
          {qty == null ? '—' : qty}
          {qty != null && l.unit && <span className="text-[10.5px] font-semibold opacity-70">{l.unit}</span>}
        </span>
      </span>
    )
  }

  return (
    <div className="space-y-4 sm:space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <span aria-hidden="true" className="hidden sm:inline-flex shrink-0 w-11 h-11 rounded-xl bg-indigo-50 text-indigo-600 items-center justify-center">
            <Icon name="transfer" size={20} />
          </span>
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-gray-900 sm:font-display sm:text-[21px] sm:font-extrabold sm:text-slate-900 sm:tracking-[-0.01em] sm:leading-tight">New Store Transfer</h2>
            <p className="hidden sm:block mt-0.5 text-[13px] font-medium text-slate-500">Move stock from one venue's store to another</p>
          </div>
        </div>
        <button onClick={onCancel} className="text-sm font-semibold text-slate-500 hover:text-slate-700 sm:h-9 sm:px-3 sm:rounded-lg sm:hover:bg-slate-100 sm:transition-colors">Cancel</button>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700">{error}</div>
      )}

      <div className={CARD_CLS + ' sm:space-y-4'}>
        <p className="hidden sm:block text-[14px] font-bold text-slate-900">Transfer details</p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_40px_minmax(0,1fr)] sm:items-end sm:gap-2">
          <div>
            <label className={LBL}>From<span className="hidden sm:inline"> (sending venue)</span>{' '}<span className="text-rose-500">*</span></label>
            {venueSelect(fromVenueId, setFromVenueId, toVenueId)}
          </div>
          <button type="button" onClick={swapVenues} disabled={!fromVenueId && !toVenueId}
            title="Swap From and To" aria-label="Swap From and To"
            className="hidden sm:inline-flex w-10 h-10 rounded-full border border-slate-200 bg-slate-50 text-indigo-600 items-center justify-center hover:bg-indigo-50 hover:border-indigo-200 disabled:opacity-40 transition-colors">
            <Icon name="transfer" size={16} />
          </button>
          <div>
            {/* phone: the swap sits on the To label's line instead of a row of its own */}
            <div className="flex items-end justify-between gap-2">
              <label className={LBL}>To<span className="hidden sm:inline"> (receiving venue)</span>{' '}<span className="text-rose-500">*</span></label>
              <button type="button" onClick={swapVenues} disabled={!fromVenueId && !toVenueId}
                className="sm:hidden mb-1 inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11.5px] font-semibold text-indigo-600 hover:bg-indigo-50 disabled:opacity-40">
                <Icon name="transfer" size={12} />Swap
              </button>
            </div>
            {venueSelect(toVenueId, setToVenueId, fromVenueId)}
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-[200px_220px_minmax(0,1fr)] sm:gap-3">
          <div className="min-w-0">
            <label className={LBL}><span className="sm:hidden">Date</span><span className="hidden sm:inline">Transfer Date</span></label>
            <EventDatePicker value={transferDate} placeholder="Select date" collapsible plain includePast
              onChange={function (v) { setTransferDate(v) }} />
          </div>
          <div className="min-w-0">
            <label className={LBL}><span className="sm:hidden">Slip no.</span><span className="hidden sm:inline">Transfer No <span className="font-normal text-slate-400">(optional slip number)</span></span></label>
            <input type="text" value={transferNo} onChange={function (e) { setTransferNo(e.target.value) }} placeholder="Optional"
              className={FIELD + ' sm:placeholder:text-transparent'} style={{ fontSize: '15px' }} />
          </div>
          <div className="col-span-2 sm:col-span-1">
            <label className={LBL}>Remarks <span className="hidden sm:inline font-normal text-slate-400">(optional)</span></label>
            <VoiceInput type="text" value={remarks} onChange={function (e) { setRemarks(e.target.value) }} placeholder="Optional"
              className={FIELD + ' sm:placeholder:text-transparent'} style={{ fontSize: '15px' }} />
          </div>
          <div className="col-span-2 sm:col-span-3">
            <label className={LBL}>Photos <span className="font-normal text-slate-400">(optional)</span></label>
            <div className="flex flex-wrap gap-2">
              {images.map(function (im) {
                return (
                  <div key={im.id} className="relative w-14 h-14 shrink-0">
                    <a href={im.previewUrl} target="_blank" rel="noreferrer">
                      <img src={im.previewUrl} alt="Transfer slip" className="w-14 h-14 object-cover rounded-lg border border-slate-200" />
                    </a>
                    <button type="button" onClick={function () { removeImage(im.id) }} aria-label="Remove photo"
                      className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-slate-800 text-white flex items-center justify-center shadow">
                      <Icon name="close" size={9} />
                    </button>
                  </div>
                )
              })}
              <label title="Add photo"
                className={(images.length ? 'w-14 ' : 'px-4 ') + 'h-14 shrink-0 rounded-lg border-2 border-dashed border-indigo-200 text-indigo-600 flex items-center justify-center gap-1.5 cursor-pointer hover:bg-indigo-50'}>
                <Icon name={images.length ? 'plus' : 'camera'} size={16} />
                {images.length === 0 && <span className="text-[13px] font-semibold">Add photo</span>}
                <input type="file" accept="image/*" multiple className="hidden" onChange={onPickImages} />
              </label>
            </div>
          </div>
        </div>
      </div>

      <div className={CARD_CLS}>
        <div className="flex items-center gap-2">
          <p className="text-[13px] font-bold text-slate-700 sm:text-[14px] sm:text-slate-900">Items</p>
          {lines.length > 0 && <span className="hidden sm:inline-flex px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold tabular-nums">{lines.length}</span>}
        </div>

        {lines.length > 0 && (
          <>
            <div className={LINE_GRID + ' gap-2.5 px-1 pb-1.5 border-b border-slate-100 hidden sm:grid sm:px-3 sm:py-2 sm:-mx-1 sm:rounded-lg sm:bg-slate-50 sm:border-0'}>
              <span className={HEAD}>Item</span>
              <span className={HEAD + ' text-right'} title="Current stock at the sending venue">{fromCode || 'From'} stock</span>
              <span className={HEAD + ' text-right'} title="Current stock at the receiving venue">{toCode || 'To'} stock</span>
              <span className={HEAD + ' text-right'}>Qty</span>
              <span className={HEAD + ' text-right'}>Rate</span>
              <span className={HEAD + ' text-right'}>Amount</span>
              <span></span>
            </div>
            {lines.map(function (l, i) {
              var err = lineError(l)
              var warn = lineWarning(l)
              // If nothing is open (say the open one was removed), the newest shows.
              var anyOpen = lines.some(function (x) { return openIds.indexOf(x.id) !== -1 })
              var isOpen = openIds.indexOf(l.id) !== -1 || (!anyOpen && i === lines.length - 1)
              var folded = lines.length > 1 && !isOpen
              return (
                <div key={l.id} className={(i > 0 ? 'sm:border-t sm:border-slate-100 sm:pt-2.5 ' : '') + (folded ? '' : 'space-y-2 ') + 'sm:space-y-1 rounded-xl border ' + (folded ? 'border-slate-200 bg-white p-0' : 'border-slate-200 bg-slate-50/60 p-3') + ' sm:border-x-0 sm:border-b-0 sm:bg-transparent sm:p-0 sm:px-2 sm:pb-2.5 sm:-mx-1 sm:hover:bg-slate-50/60 sm:transition-colors' + (i > 0 ? '' : ' sm:border-t-0')}>
                  {folded && (
                    <button type="button" onClick={function () { openLine(l.id) }}
                      className="sm:hidden w-full flex items-center gap-2 px-3 py-2.5 text-left rounded-xl active:bg-slate-50">
                      {err && <span aria-label="Needs attention" className="shrink-0 w-1.5 h-1.5 rounded-full bg-rose-500" />}
                      <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-slate-900">{l.name}</span>
                      <span className="shrink-0 text-[12.5px] font-semibold text-slate-500 tabular-nums">{l.qty === '' ? '—' : l.qty}{l.unit ? ' ' + l.unit : ''}</span>
                      <span className="shrink-0 w-20 text-right text-[13.5px] font-bold text-slate-900 tabular-nums truncate">{rupees(lineAmount(l))}</span>
                      <Icon name="chevronDown" size={14} className="shrink-0 text-slate-400" />
                    </button>
                  )}
                  <div className={(folded ? 'hidden sm:block ' : '') + 'space-y-2 sm:space-y-1'}>
                  <div className={LINE_GRID + ' gap-x-2 gap-y-2.5 sm:gap-2.5 items-end sm:items-center'}>
                    <div className="min-w-0 col-span-3 row-start-1 sm:flex sm:items-center sm:gap-3 sm:col-span-1 sm:col-start-auto sm:row-start-auto">
                      <span aria-hidden="true" className="hidden sm:inline-flex shrink-0 w-9 h-9 rounded-xl bg-indigo-50 text-indigo-600 items-center justify-center">
                        <Icon name="box" size={16} />
                      </span>
                      <div className="min-w-0">
                      <div className="flex items-center gap-1 min-w-0">
                        <p className="min-w-0 font-bold text-[14px] text-slate-900 truncate sm:font-semibold" title={l.name}>{l.name}</p>
                        {lines.length > 1 && (
                          <button type="button" onClick={function () { foldLine(l.id) }} aria-label={'Fold ' + l.name} title="Fold"
                            className="sm:hidden shrink-0 w-6 h-6 -my-1 rounded-md inline-flex items-center justify-center text-slate-400 hover:bg-slate-100">
                            <Icon name="chevronDown" size={14} className="rotate-180" />
                          </button>
                        )}
                      </div>
                      <div className="mt-1 sm:mt-0 flex items-center gap-1.5 text-[11.5px] text-slate-500 flex-wrap">
                        {/* phone: both stores' stock as one pill, sender → receiver */}
                        {(l.availableQty != null || l.destAvailableQty != null) ? (function () {
                          return (
                            <span className={'sm:hidden inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11px] font-semibold ' + 'bg-slate-100 text-slate-600'}>
                              <span className="opacity-60">{fromCode || 'From'}</span>
                              <b className="font-bold tabular-nums">{l.availableQty == null ? '—' : l.availableQty}</b>
                              <Icon name="arrowRight" size={11} className="opacity-50" />
                              <span className="opacity-60">{toCode || 'To'}</span>
                              <b className="font-bold tabular-nums">{l.destAvailableQty == null ? '—' : l.destAvailableQty}</b>
                              {l.unit && <span className="opacity-60">{l.unit}</span>}
                            </span>
                          )
                        })() : (
                          l.unit && <span className="sm:hidden inline-flex items-center h-6 px-2 rounded-md bg-slate-100 text-[11px] font-semibold text-slate-600">{l.unit}</span>
                        )}
                        {l.rateSource && <span className="sm:hidden text-[11px] text-slate-400">{RATE_SOURCE_LABEL[l.rateSource]} rate</span>}
                        {l.rateSource && <span className="hidden sm:inline text-slate-500">Rate from {RATE_SOURCE_LABEL[l.rateSource].toLowerCase()}</span>}
                      </div>
                      </div>
                    </div>
                    {stockCell(l.availableQty, true, l)}
                    {stockCell(l.destAvailableQty, false, l)}
                    {/* Desktop: the unit sits beside the number inside one
                        box (the box is the wrapper, the input is borderless),
                        so a long unit like "Packets" never runs under the digits. */}
                    <span className="row-start-2 col-start-1 sm:col-span-1 sm:col-start-auto sm:row-start-auto sm:flex sm:items-center sm:h-9 sm:rounded-lg sm:border sm:border-slate-200 sm:bg-slate-50/70 sm:hover:border-slate-300 sm:focus-within:bg-white sm:focus-within:border-indigo-500 sm:focus-within:ring-2 sm:focus-within:ring-indigo-500/20">
                      <span className="sm:hidden block mb-1 text-[10.5px] font-bold uppercase tracking-[0.06em] text-slate-400 truncate">Qty{l.unit ? ' · ' + l.unit : ''}</span>
                      <input id={'st-qty-' + l.id} type="text" inputMode="decimal" autoComplete="off" value={l.qty} onChange={function (e) { changeQty(l.id, e) }} onFocus={caretToEnd} placeholder="0" aria-label="Quantity"
                        className={NUM_IN + ' sm:flex-1 sm:min-w-0 sm:h-full sm:border-0 sm:!bg-transparent sm:rounded-lg sm:focus:ring-0'} style={{ fontSize: '15px' }} />
                      {l.unit && <span aria-hidden="true" className="hidden sm:block shrink-0 pr-2.5 text-[11px] font-semibold text-slate-400">{l.unit}</span>}
                    </span>
                    <span className="row-start-2 col-start-2 sm:col-span-1 sm:col-start-auto sm:row-start-auto">
                      <span className="sm:hidden block mb-1 text-[10.5px] font-bold uppercase tracking-[0.06em] text-slate-400">Rate</span>
                      <span className="relative block">
                        <span aria-hidden="true" className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[13px] text-slate-400 pointer-events-none">₹</span>
                        <input type="text" inputMode="decimal" autoComplete="off" value={rateShown(l)} onChange={function (e) { changeRate(l.id, e) }} onFocus={caretToEnd} placeholder="0" aria-label="Rate"
                          className={NUM_IN + ' pl-6'} style={{ fontSize: '15px' }} />
                      </span>
                    </span>
                    <div className="row-start-2 col-start-3 col-span-2 min-w-0 text-right sm:col-span-1 sm:col-start-auto sm:row-start-auto">
                      <span className="sm:hidden block mb-1 text-right text-[10.5px] font-bold uppercase tracking-[0.06em] text-slate-400">Amount</span>
                      <p className="h-9 sm:h-auto flex items-center justify-end text-[15px] sm:text-[14px] font-bold text-slate-900 tabular-nums break-all leading-tight" title={rupees(lineAmount(l))}>{rupees(lineAmount(l))}</p>
                    </div>
                    <button onClick={function () { removeLine(l.id) }} aria-label={'Remove ' + l.name} title="Remove"
                      className="row-start-1 col-start-4 justify-self-end self-start -mt-1 -mr-1 sm:m-0 sm:self-auto sm:col-start-auto sm:row-start-auto w-8 h-8 rounded-lg text-slate-400 flex items-center justify-center hover:bg-red-50 hover:text-red-600 transition-colors">
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                  {err && <p className="text-[11.5px] font-semibold text-rose-600">{err}</p>}
                  {!err && warn && <p className="text-[11.5px] font-medium text-slate-500">{warn}</p>}
                  </div>
                </div>
              )
            })}
          </>
        )}

        <div className="relative pt-1">
          <span aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 text-indigo-500 pointer-events-none"><Icon name="search" size={15} /></span>
          <input type="text" value={invSearch} onChange={onInvSearchChange} disabled={!fromVenueId}
            onKeyDown={function (e) {
              if (invResults.length === 0) return
              if (e.key === 'ArrowDown') { e.preventDefault(); setInvHlIdx(Math.min(invHlIdx + 1, invResults.length - 1)) }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setInvHlIdx(Math.max(invHlIdx - 1, 0)) }
              else if (e.key === 'Enter') { if (invHlIdx >= 0 && invHlIdx < invResults.length) { e.preventDefault(); addItem(invResults[invHlIdx]) } }
              else if (e.key === 'Escape') { setInvResults([]); setInvHlIdx(-1) }
            }}
            placeholder={fromVenueId ? 'Search for an item to add…' : 'Pick the sending venue first'}
            className="w-full h-10 pl-9 pr-3 rounded-lg border border-dashed border-indigo-300 bg-indigo-50/30 text-sm text-slate-800 placeholder:text-indigo-700/60 focus:outline-none focus:border-solid focus:border-indigo-500 focus:bg-white focus:ring-2 focus:ring-indigo-500/20 disabled:bg-slate-50 disabled:border-slate-200 disabled:placeholder:text-slate-400 sm:h-11 sm:rounded-xl"
            style={{ fontSize: '16px' }} />
          {invResults.length > 0 && (
            <div className="absolute z-20 left-0 right-0 top-full mt-1 bg-white border border-slate-200 rounded-xl shadow-[0_12px_28px_-8px_rgba(15,23,42,0.25)] max-h-72 overflow-y-auto">
              {invResults.map(function (r, rIdx) {
                return (
                  <button key={r.itemSource + ':' + r.itemId} type="button"
                    ref={function (el) { if (el && rIdx === invHlIdx) el.scrollIntoView({ block: 'nearest' }) }}
                    onMouseEnter={function () { setInvHlIdx(rIdx) }}
                    onClick={function () { addItem(r) }}
                    className={'flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-[13.5px] border-b border-slate-100 last:border-0 ' +
                      (rIdx === invHlIdx ? 'bg-indigo-50' : 'hover:bg-indigo-50')}>
                    <span className="min-w-0 truncate font-semibold text-slate-800">{r.name}</span>
                    <span className="shrink-0 text-[12px] text-slate-500">{r.unit}</span>
                  </button>
                )
              })}
            </div>
          )}
          {invSearching && <p className="mt-1 text-[11.5px] text-slate-400">Searching…</p>}
        </div>

        {lines.length > 0 && (
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 sm:pt-3">
            <p className="text-[14px] font-semibold text-slate-700">Total: <span className="text-[18px] font-bold text-indigo-700 tabular-nums sm:text-[20px]">{rupees(total)}</span></p>
          </div>
        )}
      </div>

      <div className="flex items-center justify-end gap-2 sm:justify-between">
        <p className="hidden sm:block text-[13px] font-medium text-slate-500">
          {fromCode && toCode
            ? <span><b className="font-bold text-slate-700">{fromCode}</b> → <b className="font-bold text-slate-700">{toCode}</b> · {lines.length} item{lines.length === 1 ? '' : 's'}</span>
            : 'Pick both venues and add items to submit'}
        </p>
        <div className="flex items-center gap-2">
          <button onClick={onCancel} className="h-10 px-4 rounded-xl text-[13px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 transition-colors">
            Cancel
          </button>
          <button onClick={submit} disabled={!canSubmit}
            className="h-10 px-5 rounded-xl text-[13px] font-bold text-white bg-indigo-600 hover:bg-indigo-700 active:scale-[0.98] disabled:opacity-40 disabled:hover:bg-indigo-600 transition-all">
            {saving ? 'Submitting…' : 'Submit Request'}
          </button>
        </div>
      </div>
    </div>
  )
}

export default StoreTransferForm
