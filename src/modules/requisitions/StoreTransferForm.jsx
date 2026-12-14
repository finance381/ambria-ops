import { useState, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import { logActivity } from '../../lib/logger'
import { useReferenceData } from '../../lib/referenceData.jsx'
import Icon from '../../components/ui/Icon'
import SmartSelect from '../../components/ui/SmartSelect'
import EventDatePicker from '../../components/ui/EventDatePicker'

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

var LINE_GRID = 'grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_32px] sm:grid-cols-[minmax(0,1fr)_100px_120px_120px_36px]'
var NUM_IN = 'w-full h-9 px-2 text-right border border-slate-200 rounded-lg bg-slate-50/70 text-slate-900 tabular-nums hover:border-slate-300 focus:outline-none focus:bg-white focus:border-teal-500 focus:ring-2 focus:ring-teal-500/20'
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
  var [lines, setLines] = useState([])
  var [nextLineId, setNextLineId] = useState(1)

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
      focusQty(existing.id)
      return
    }
    var lineId = nextLineId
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

  function changeQty(lineId, e) {
    patchLine(lineId, { qty: e.target.value })
  }
  function changeRate(lineId, e) {
    var raw = e.target.value
    var paise = raw === '' ? '' : Math.round((Number(raw) || 0) * 100)
    patchLine(lineId, { ratePaise: paise, rateSource: 'manual', rateEdited: true })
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

  async function submit() {
    if (!canSubmit || saving) return
    setSaving(true)
    setError('')
    var res = await supabase.rpc('rpc_request_store_transfer', {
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
    })
    setSaving(false)
    if (res.error) { setError(res.error.message || 'Failed to submit'); return }

    var fromCode = (venues.find(function (v) { return String(v.id) === fromVenueId }) || {}).code || fromVenueId
    var toCode = (venues.find(function (v) { return String(v.id) === toVenueId }) || {}).code || toVenueId
    logActivity('STORE_TRANSFER_REQUEST', '#' + res.data + ' ' + fromCode + ' → ' + toCode + ' ' + rupees(total))
    onDone()
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-bold text-gray-900">New Store Transfer</h2>
        <button onClick={onCancel} className="text-sm font-semibold text-slate-500 hover:text-slate-700">Cancel</button>
      </div>

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700">{error}</div>
      )}

      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-[12px] font-medium text-slate-500 mb-1.5">From (sending venue){' '}<span className="text-rose-500">*</span></label>
            <SmartSelect value={fromVenueId} onChange={function (e) { setFromVenueId(e.target.value) }}
              className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:border-teal-500 focus:ring-2 focus:ring-teal-500/20" style={{ fontSize: '15px' }}>
              <option value="">Select venue…</option>
              {venues.filter(function (v) { return String(v.id) !== toVenueId }).map(function (v) {
                return <option key={v.id} value={v.id}>{v.code} — {v.name}</option>
              })}
            </SmartSelect>
          </div>
          <div>
            <label className="block text-[12px] font-medium text-slate-500 mb-1.5">To (receiving venue){' '}<span className="text-rose-500">*</span></label>
            <SmartSelect value={toVenueId} onChange={function (e) { setToVenueId(e.target.value) }}
              className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:border-teal-500 focus:ring-2 focus:ring-teal-500/20" style={{ fontSize: '15px' }}>
              <option value="">Select venue…</option>
              {venues.filter(function (v) { return String(v.id) !== fromVenueId }).map(function (v) {
                return <option key={v.id} value={v.id}>{v.code} — {v.name}</option>
              })}
            </SmartSelect>
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-[12px] font-medium text-slate-500 mb-1.5">Transfer Date</label>
            <EventDatePicker value={transferDate} placeholder="Select date" collapsible plain includePast
              onChange={function (v) { setTransferDate(v) }} />
          </div>
          <div>
            <label className="block text-[12px] font-medium text-slate-500 mb-1.5">Transfer No <span className="font-normal text-slate-400">(optional slip number)</span></label>
            <input type="text" value={transferNo} onChange={function (e) { setTransferNo(e.target.value) }}
              className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-teal-500 focus:ring-2 focus:ring-teal-500/20" style={{ fontSize: '15px' }} />
          </div>
        </div>
        <div>
          <label className="block text-[12px] font-medium text-slate-500 mb-1.5">Remarks <span className="font-normal text-slate-400">(optional)</span></label>
          <input type="text" value={remarks} onChange={function (e) { setRemarks(e.target.value) }}
            className="w-full h-10 px-3 border border-slate-300 rounded-lg bg-white text-slate-800 placeholder:text-slate-400 focus:outline-none focus:border-teal-500 focus:ring-2 focus:ring-teal-500/20" style={{ fontSize: '15px' }} />
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <p className="text-[13px] font-bold text-slate-700">Items</p>

        {lines.length > 0 && (
          <>
            <div className={LINE_GRID + ' gap-2.5 px-1 pb-1.5 border-b border-slate-100 hidden sm:grid'}>
              <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide">Item</span>
              <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide text-right">Qty</span>
              <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide text-right">Rate</span>
              <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide text-right">Amount</span>
              <span></span>
            </div>
            {lines.map(function (l, i) {
              var err = lineError(l)
              var warn = lineWarning(l)
              return (
                <div key={l.id} className={(i > 0 ? 'border-t border-slate-100 pt-2.5 ' : '') + 'space-y-1'}>
                  <div className={LINE_GRID + ' gap-2.5 items-center'}>
                    <div className="min-w-0">
                      <p className="font-semibold text-[13.5px] text-slate-900 truncate" title={l.name}>{l.name}</p>
                      <div className="flex items-center gap-1.5 text-[11.5px] text-slate-500 flex-wrap">
                        <span>{l.unit}</span>
                        {l.availableQty != null && <span>· {fromCode || 'Source'}: <span className="font-semibold text-slate-700">{l.availableQty}</span></span>}
                        {l.destAvailableQty != null && <span>· {toCode || 'Dest'}: <span className="font-semibold text-slate-700">{l.destAvailableQty}</span></span>}
                        {l.rateSource && <span className="text-slate-400">· {RATE_SOURCE_LABEL[l.rateSource]}</span>}
                      </div>
                    </div>
                    <input id={'st-qty-' + l.id} type="number" value={l.qty} onChange={function (e) { changeQty(l.id, e) }} placeholder="0" aria-label="Quantity"
                      className={NUM_IN} style={{ fontSize: '15px' }} />
                    <span className="relative">
                      <span aria-hidden="true" className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[13px] text-slate-400 pointer-events-none">₹</span>
                      <input type="number" value={l.ratePaise === '' ? '' : l.ratePaise / 100} onChange={function (e) { changeRate(l.id, e) }} placeholder="0" aria-label="Rate"
                        className={NUM_IN + ' pl-6'} style={{ fontSize: '15px' }} />
                    </span>
                    <p className="text-right text-[14px] font-bold text-slate-900 tabular-nums truncate">{rupees(lineAmount(l))}</p>
                    <button onClick={function () { removeLine(l.id) }} aria-label={'Remove ' + l.name} title="Remove"
                      className="w-8 h-8 rounded-lg text-slate-400 flex items-center justify-center hover:bg-red-50 hover:text-red-600 transition-colors">
                      <Icon name="trash" size={14} />
                    </button>
                  </div>
                  {err && <p className="text-[11.5px] font-semibold text-rose-600">{err}</p>}
                  {!err && warn && <p className="text-[11.5px] font-semibold text-amber-600">{warn}</p>}
                </div>
              )
            })}
          </>
        )}

        <div className="relative pt-1">
          <span aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 text-teal-500 pointer-events-none"><Icon name="search" size={15} /></span>
          <input type="text" value={invSearch} onChange={onInvSearchChange} disabled={!fromVenueId}
            onKeyDown={function (e) {
              if (invResults.length === 0) return
              if (e.key === 'ArrowDown') { e.preventDefault(); setInvHlIdx(Math.min(invHlIdx + 1, invResults.length - 1)) }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setInvHlIdx(Math.max(invHlIdx - 1, 0)) }
              else if (e.key === 'Enter') { if (invHlIdx >= 0 && invHlIdx < invResults.length) { e.preventDefault(); addItem(invResults[invHlIdx]) } }
              else if (e.key === 'Escape') { setInvResults([]); setInvHlIdx(-1) }
            }}
            placeholder={fromVenueId ? 'Search for an item to add…' : 'Pick the sending venue first'}
            className="w-full h-10 pl-9 pr-3 rounded-lg border border-dashed border-teal-300 bg-teal-50/30 text-sm text-slate-800 placeholder:text-teal-700/60 focus:outline-none focus:border-solid focus:border-teal-500 focus:bg-white focus:ring-2 focus:ring-teal-500/20 disabled:bg-slate-50 disabled:border-slate-200 disabled:placeholder:text-slate-400"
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
                      (rIdx === invHlIdx ? 'bg-teal-50' : 'hover:bg-teal-50')}>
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
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
            <p className="text-[14px] font-semibold text-slate-700">Total: <span className="text-[18px] font-bold text-teal-700 tabular-nums">{rupees(total)}</span></p>
          </div>
        )}
      </div>

      <div className="flex items-center justify-end gap-2">
        <button onClick={onCancel} className="h-10 px-4 rounded-xl text-[13px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 transition-colors">
          Cancel
        </button>
        <button onClick={submit} disabled={!canSubmit}
          className="h-10 px-5 rounded-xl text-[13px] font-bold text-white bg-teal-600 hover:bg-teal-700 active:scale-[0.98] disabled:opacity-40 disabled:hover:bg-teal-600 transition-all">
          {saving ? 'Submitting…' : 'Submit Request'}
        </button>
      </div>
    </div>
  )
}

export default StoreTransferForm
