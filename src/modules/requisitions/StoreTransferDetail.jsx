import { useState, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import { formatDateTime, formatDate, formatPoints } from '../../lib/format'
import { hasPerm } from '../../lib/permissions'
import { logActivity } from '../../lib/logger'
import Icon from '../../components/ui/Icon'
import ReverseDialog from '../../components/ui/ReverseDialog'
import Modal from '../../components/ui/Modal'
import { getReceiptUrl } from '../../lib/uploadHelper'

var STATUS_BADGE = {
  requested: { label: 'Requested', cls: 'bg-amber-50 text-amber-700', dot: 'bg-amber-500' },
  fulfilled: { label: 'Fulfilled', cls: 'bg-emerald-50 text-emerald-700', dot: 'bg-emerald-500' },
  rejected: { label: 'Rejected', cls: 'bg-slate-100 text-slate-600', dot: 'bg-slate-400' },
  cancelled: { label: 'Cancelled', cls: 'bg-slate-100 text-slate-600', dot: 'bg-slate-400' },
  reversed: { label: 'Reversed', cls: 'bg-rose-50 text-rose-700', dot: 'bg-rose-500' },
}
var RATE_SOURCE_LABEL = { last_purchase: 'Last purchase', catalog: 'Catalog', manual: 'Manual' }

// A plain reason prompt for Reject — ReverseDialog is reserved for the
// actual Reverse action (its icon/copy assume a reversal specifically).
function ReasonModal({ open, onClose, onConfirm, busy, title, confirmLabel }) {
  var [reason, setReason] = useState('')
  useEffect(function () { if (open) setReason('') }, [open])
  var trimmed = reason.trim()
  var ready = !busy && trimmed.length >= 3
  return (
    <Modal open={open} onClose={busy ? function () {} : onClose} title={title}>
      <div className="space-y-4">
        <div>
          <label htmlFor="st-reason" className="block text-[11px] font-semibold text-slate-600 mb-1.5">Reason</label>
          <textarea id="st-reason" rows={3} value={reason} autoFocus
            onChange={function (e) { setReason(e.target.value) }}
            placeholder="Why is this being rejected?"
            className="w-full px-3 py-2.5 bg-white border border-slate-300 rounded-xl text-[13px] text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow resize-none"
            style={{ fontSize: '16px' }} />
          {trimmed.length > 0 && trimmed.length < 3 && (
            <p className="mt-1.5 text-[11.5px] font-semibold text-rose-600">A few more characters, so the reason says something.</p>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} disabled={busy}
            className="h-10 px-4 rounded-xl text-[13px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-40 transition-colors">
            Cancel
          </button>
          <button type="button" onClick={function () { if (ready) onConfirm(trimmed) }} disabled={!ready}
            className="h-10 px-4 rounded-xl text-[13px] font-bold text-white bg-rose-600 hover:bg-rose-700 active:scale-[0.98] disabled:opacity-40 disabled:hover:bg-rose-600 transition-all">
            {busy ? 'Working…' : (confirmLabel || 'Confirm')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

function StoreTransferDetail({ id, profile, onBack, onConvertToRequisition }) {
  var [row, setRow] = useState(null)
  var [lines, setLines] = useState([])
  var [venueMap, setVenueMap] = useState({})
  var [nameMap, setNameMap] = useState({})
  var [sysRateMap, setSysRateMap] = useState({})
  var [loading, setLoading] = useState(true)
  var [loadError, setLoadError] = useState(null)
  var [busy, setBusy] = useState(false)
  var [actionError, setActionError] = useState('')
  var [rejectOpen, setRejectOpen] = useState(false)
  var [reverseOpen, setReverseOpen] = useState(false)

  async function load() {
    setLoading(true)
    var res = await Promise.all([
      supabase.from('store_transfers').select('*').eq('id', id).maybeSingle(),
      supabase.from('store_transfer_items').select('*').eq('store_transfer_id', id).order('sort_order'),
      supabase.from('venues').select('id, code, name'),
      supabase.rpc('fn_profile_names'),
      supabase.from('departments').select('id, name'),
    ])
    if (res[0].error || !res[0].data) { setLoadError((res[0].error && res[0].error.message) || 'Not found'); setLoading(false); return }
    var vm = {}; (res[2].data || []).forEach(function (v) { vm[v.id] = v })
    var um = {}; (res[3].data || []).forEach(function (u) { um[u.id] = u.name })
    var dm = {}; (res[4].data || []).forEach(function (d) { dm[d.id] = d.name })
    setVenueMap(vm)
    setNameMap(um)
    setRow(res[0].data)
    var allLines = (res[1].data || []).map(function (l) { return Object.assign({}, l, { _deptName: l.department_id ? (dm[l.department_id] || '—') : 'Unassigned' }) })
    setLines(allLines)
    setLoadError(null)
    setLoading(false)

    // Manually-priced lines get the current system rate fetched alongside,
    // so whoever fulfils can see a lowballed (or inflated) manual rate
    // next to what the system would have resolved, instead of trusting it blind.
    var manualLines = allLines.filter(function (l) { return l.rate_source === 'manual' })
    if (manualLines.length > 0) {
      Promise.all(manualLines.map(function (l) {
        return supabase.rpc('fn_item_latest_rate', { p_item_id: l.item_id, p_item_source: l.item_source })
          .then(function (r) { return { id: l.id, rate: r.data } })
          .catch(function () { return { id: l.id, rate: null } })
      })).then(function (results) {
        var srm = {}
        results.forEach(function (r) { srm[r.id] = r.rate })
        setSysRateMap(srm)
      })
    }
  }
  useEffect(function () { load() }, [id])

  async function doFulfil() {
    setBusy(true); setActionError('')
    var res = await supabase.rpc('rpc_fulfil_store_transfer', { p_id: id })
    setBusy(false)
    if (res.error) { setActionError(res.error.message || 'Failed to fulfil'); return }
    logActivity('STORE_TRANSFER_FULFIL', '#' + id)
    load()
  }
  async function doCancel() {
    setBusy(true); setActionError('')
    var res = await supabase.rpc('rpc_cancel_store_transfer', { p_id: id })
    setBusy(false)
    if (res.error) { setActionError(res.error.message || 'Failed to cancel'); return }
    logActivity('STORE_TRANSFER_CANCEL', '#' + id)
    load()
  }
  async function doReject(reason) {
    setBusy(true); setActionError('')
    var res = await supabase.rpc('rpc_reject_store_transfer', { p_id: id, p_reason: reason })
    setBusy(false)
    if (res.error) { setActionError(res.error.message || 'Failed to reject'); return }
    setRejectOpen(false)
    logActivity('STORE_TRANSFER_REJECT', '#' + id + ' ' + reason)
    load()
  }
  async function doReverse(reason) {
    setBusy(true); setActionError('')
    var res = await supabase.rpc('rpc_reverse_store_transfer', { p_id: id, p_reason: reason })
    setBusy(false)
    if (res.error) { setActionError(res.error.message || 'Failed to reverse'); return }
    setReverseOpen(false)
    logActivity('STORE_TRANSFER_REVERSE', '#' + id + ' ' + reason)
    load()
  }
  // Nothing is written here -- this just hands the receiving screen enough
  // to pre-fill a brand-new Store Requisition form with; nothing is saved
  // until that form itself is submitted.
  function convertToRequisition() {
    onConvertToRequisition({
      nonce: Date.now(), // fresh identity per click, so the form remounts cleanly even converting twice in a row
      transferId: row.id,
      transferNo: row.transfer_no || null,
      venueId: row.to_venue_id, // fulfilment moved the allocation here -- this is the store that now holds the stock
      items: lines.map(function (l) {
        return {
          itemSource: l.item_source, itemId: l.item_id, name: l.item_name, unit: l.unit,
          qty: Number(l.qty), ratePaise: l.rate_paise, departmentId: l.department_id || null,
        }
      }),
    })
  }

  if (loading) return (
    <div className="space-y-3">
      <div className="h-[150px] rounded-xl bg-white border border-slate-200 animate-pulse" />
      <div className="h-[120px] rounded-xl bg-white border border-slate-200 animate-pulse" />
    </div>
  )
  if (loadError) return (
    <div className="space-y-3">
      <button onClick={onBack} className="text-sm font-semibold text-slate-500 hover:text-slate-700">&larr; Back</button>
      <p className="text-red-600 text-sm text-center py-8">Failed to load: {loadError}</p>
    </div>
  )

  var canFulfil = hasPerm(profile?.permsNew, 'procurement.store_transfers.fulfil') && row.status === 'requested' &&
    !(row.requested_by === profile?.id && profile?.role !== 'admin')
  var canReject = hasPerm(profile?.permsNew, 'procurement.store_transfers.fulfil') && row.status === 'requested'
  var canCancel = row.status === 'requested' && (row.requested_by === profile?.id || profile?.role === 'admin')
  var canReverse = hasPerm(profile?.permsNew, 'procurement.store_transfers.reverse') && row.status === 'fulfilled'
  // Gated on procurement.requisitions (what rpc_submit_store_requisition itself
  // checks), not this screen's own procurement.store_transfers -- converting
  // leads to creating a Store Requisition, a different permission. Not shown
  // on a reversed transfer: the stock has gone back, so there's nothing here
  // to requisition out anymore.
  var canConvert = !!onConvertToRequisition && row.status === 'fulfilled' && lines.length > 0 &&
    hasPerm(profile?.permsNew, 'procurement.requisitions')
  var badge = STATUS_BADGE[row.status] || STATUS_BADGE.requested
  var total = lines.reduce(function (sum, l) { return sum + l.amount_paise }, 0)

  function venueBox(vid, label, tone) {
    var v = venueMap[vid]
    return (
      <div className={'min-w-0 flex-1 sm:flex-none sm:w-64 rounded-lg px-3 py-2 ' + tone}>
        <p className="text-[11px] font-bold uppercase tracking-wide opacity-75">{label}</p>
        <p className="text-[17px] font-extrabold leading-tight">{v ? v.code : '#' + vid}</p>
        {v && <p className="text-[12.5px] font-semibold leading-snug truncate opacity-90" title={v.name}>{v.name}</p>}
      </div>
    )
  }
  function infoRow(label, value, sub) {
    return (
      <div className="flex items-baseline justify-between gap-3 py-1.5 sm:block sm:py-0">
        <dt className="shrink-0 text-[12.5px] font-medium text-slate-500 sm:text-[11px] sm:font-bold sm:uppercase sm:tracking-wide sm:text-slate-500">{label}</dt>
        <dd className="min-w-0 text-right text-[13px] text-slate-900 sm:mt-0.5 sm:text-left sm:text-[14px]">
          <span className="font-bold">{value}</span>
          {sub && <span className="block text-[11.5px] font-medium text-slate-500">{sub}</span>}
        </dd>
      </div>
    )
  }
  var closedLabel = row.status === 'rejected' ? 'Rejected by' : 'Cancelled by'

  return (
    <div className="space-y-3 sm:space-y-4">
      <div className="flex items-center justify-between gap-3">
        <button onClick={onBack}
          className="inline-flex items-center gap-1 h-8 pl-1.5 pr-2.5 -ml-1.5 rounded-lg text-sm font-semibold text-slate-600 hover:bg-white hover:text-slate-900 transition-colors">
          <Icon name="chevronRight" size={15} className="rotate-180" />Back
        </button>
        <span className={'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-bold ' + badge.cls}>
          <span className={'w-1.5 h-1.5 rounded-full ' + badge.dot} />{badge.label}
        </span>
      </div>

      {actionError && (
        <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700">{actionError}</div>
      )}

      <div className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-5 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-[18px] sm:text-xl font-extrabold text-slate-900">Store Transfer #{row.id}</h2>
            {row.transfer_no && <p className="text-[12px] text-slate-500">Slip {row.transfer_no}</p>}
          </div>
          <div className="shrink-0 text-right">
            <p className="text-[10.5px] font-semibold uppercase tracking-wide text-slate-400">Total</p>
            <p className="text-[19px] font-bold text-slate-900 tabular-nums leading-tight">{formatPoints(total)}</p>
          </div>
        </div>

        <div className="flex items-stretch gap-2">
          {venueBox(row.from_venue_id, 'From', 'bg-slate-50 text-slate-800')}
          <div className="shrink-0 self-center w-7 h-7 rounded-full bg-white border border-slate-200 text-slate-500 flex items-center justify-center">
            <Icon name="arrowRight" size={14} />
          </div>
          {venueBox(row.to_venue_id, 'To', 'bg-indigo-50 text-indigo-900')}
        </div>

        <dl className="divide-y divide-slate-100 border-t border-slate-100 sm:flex sm:flex-wrap sm:gap-x-12 sm:gap-y-3 sm:pt-3 sm:divide-y-0">
          {infoRow('Transfer date', formatDate(row.transfer_date))}
          {infoRow('Requested by', nameMap[row.requested_by] || '—', formatDateTime(row.requested_at))}
          {(row.status === 'fulfilled' || row.status === 'reversed') && infoRow('Fulfilled by', nameMap[row.fulfilled_by] || '—', formatDateTime(row.fulfilled_at))}
          {(row.status === 'rejected' || row.status === 'cancelled') && infoRow(closedLabel, nameMap[row.closed_by] || '—', formatDateTime(row.closed_at))}
          {row.status === 'reversed' && infoRow('Reversed by', nameMap[row.reversed_by] || '—', formatDateTime(row.reversed_at))}
        </dl>

        {row.close_reason && (row.status === 'rejected' || row.status === 'cancelled') && (
          <p className="text-[12.5px] text-slate-600 bg-slate-50 rounded-lg px-3 py-2"><span className="font-semibold">Reason:</span> {row.close_reason}</p>
        )}
        {row.reverse_reason && row.status === 'reversed' && (
          <p className="text-[12.5px] text-rose-700 bg-rose-50 rounded-lg px-3 py-2"><span className="font-semibold">Reverse reason:</span> {row.reverse_reason}</p>
        )}
        {row.remarks && (
          <p className="text-[12.5px] text-slate-600 bg-slate-50 rounded-lg px-3 py-2"><span className="font-semibold">Remarks:</span> {row.remarks}</p>
        )}
        {(row.image_paths || []).length > 0 && (
          <div className="flex flex-wrap gap-2">
            {row.image_paths.map(function (p) {
              var url = getReceiptUrl(p)
              return (
                <a key={p} href={url} target="_blank" rel="noreferrer" title="Open photo">
                  <img src={url} alt="Transfer slip" className="w-16 h-16 object-cover rounded-lg border border-slate-200 hover:border-indigo-300" />
                </a>
              )
            })}
          </div>
        )}
        {(row.status === 'fulfilled' || row.status === 'reversed') && (
          <p className="text-[12px] text-slate-500 bg-slate-50 rounded-lg px-3 py-2">
            Credits {venueMap[row.from_venue_id] ? venueMap[row.from_venue_id].code : row.from_venue_id} {formatPoints(total)} · Debits {venueMap[row.to_venue_id] ? venueMap[row.to_venue_id].code : row.to_venue_id} {formatPoints(total)}
            {row.status === 'reversed' ? ' — reversed' : ''}
          </p>
        )}
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-5">
        <div className="flex items-center gap-2 mb-1.5">
          <p className="text-[13px] font-bold text-slate-700">Items</p>
          <span className="px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[11px] font-bold tabular-nums">{lines.length}</span>
        </div>
        <div className="hidden sm:grid grid-cols-[minmax(0,2fr)_minmax(0,1.2fr)_minmax(0,0.6fr)_minmax(0,0.8fr)_minmax(0,0.8fr)] gap-2.5 px-1 py-1.5 border-b border-slate-100">
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide">Item</span>
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide">Department</span>
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide text-right">Qty</span>
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide text-right">Rate</span>
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide text-right">Amount</span>
        </div>
        {lines.map(function (l, i) {
          var sysDiff = l.rate_source === 'manual' && sysRateMap[l.id] != null && sysRateMap[l.id] !== l.rate_paise
          var meta = (RATE_SOURCE_LABEL[l.rate_source] || l.rate_source) + ' rate'
          return (
            <div key={l.id} className={'py-2.5 sm:px-1 ' + (i > 0 ? 'border-t border-slate-100' : '')}>
              {/* phone: name on top, qty x rate under it, amount on the right */}
              <div className="sm:hidden flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-semibold text-[13.5px] text-slate-900 leading-snug line-clamp-2">{l.item_name}</p>
                  <p className="mt-0.5 text-[12px] text-slate-600 tabular-nums">{l.qty} {l.unit} × {formatPoints(l.rate_paise)}</p>
                  <p className="text-[11px] text-slate-400 truncate">{meta}{l._deptName ? ' · ' + l._deptName : ''}</p>
                  {sysDiff && <p className="text-[11px] font-semibold text-amber-600">System rate: {formatPoints(sysRateMap[l.id])}</p>}
                </div>
                <p className="shrink-0 text-[14px] font-bold text-slate-900 tabular-nums">{formatPoints(l.amount_paise)}</p>
              </div>
              <div className="hidden sm:grid grid-cols-[minmax(0,2fr)_minmax(0,1.2fr)_minmax(0,0.6fr)_minmax(0,0.8fr)_minmax(0,0.8fr)] gap-2.5 items-center">
                <div className="min-w-0">
                  <p className="font-semibold text-[13.5px] text-slate-900 truncate" title={l.item_name}>{l.item_name}</p>
                  <p className="text-[11.5px] text-slate-500">{l.unit} · {meta}
                    {sysDiff && <span className="font-semibold text-amber-600"> (system: {formatPoints(sysRateMap[l.id])})</span>}
                  </p>
                </div>
                <p className="text-[12.5px] text-slate-600 truncate">{l._deptName}</p>
                <p className="text-right text-[13.5px] text-slate-700 tabular-nums">{l.qty}</p>
                <p className="text-right text-[13.5px] text-slate-700 tabular-nums">{formatPoints(l.rate_paise)}</p>
                <p className="text-right text-[14px] font-bold text-slate-900 tabular-nums">{formatPoints(l.amount_paise)}</p>
              </div>
            </div>
          )
        })}
        <div className="mt-1 pt-2.5 border-t border-slate-200 flex items-center justify-between sm:px-1">
          <p className="text-[13px] font-bold text-slate-700">Total</p>
          <p className="text-[15px] font-bold text-slate-900 tabular-nums">{formatPoints(total)}</p>
        </div>
      </div>

      {(canFulfil || canReject || canCancel || canReverse || canConvert) && (
        <div className="flex items-center gap-2 sm:justify-end">
          {canCancel && (
            <button onClick={doCancel} disabled={busy}
              className="flex-1 sm:flex-none h-11 sm:h-10 px-4 rounded-xl text-[13px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-40 transition-colors">
              Cancel Request
            </button>
          )}
          {canReject && (
            <button onClick={function () { setRejectOpen(true) }} disabled={busy}
              className="flex-1 sm:flex-none h-11 sm:h-10 px-4 rounded-xl text-[13px] font-bold text-rose-600 bg-white border border-slate-300 hover:bg-rose-50 disabled:opacity-40 transition-colors">
              Reject
            </button>
          )}
          {canFulfil && (
            <button onClick={doFulfil} disabled={busy}
              className="flex-1 sm:flex-none h-11 sm:h-10 px-5 rounded-xl text-[13px] font-bold text-white bg-indigo-600 hover:bg-indigo-700 active:scale-[0.98] disabled:opacity-40 transition-all">
              {busy ? 'Fulfilling…' : 'Fulfil'}
            </button>
          )}
          {canReverse && (
            <button onClick={function () { setReverseOpen(true) }} disabled={busy}
              className="flex-1 sm:flex-none h-11 sm:h-10 px-4 rounded-xl text-[13px] font-bold text-white bg-rose-600 hover:bg-rose-700 active:scale-[0.98] disabled:opacity-40 transition-all">
              Reverse
            </button>
          )}
          {canConvert && (
            <button onClick={convertToRequisition} disabled={busy}
              className="flex-1 sm:flex-none h-11 sm:h-10 px-4 rounded-xl text-[13px] font-bold text-white bg-indigo-600 hover:bg-indigo-700 active:scale-[0.98] disabled:opacity-40 transition-all inline-flex items-center justify-center gap-1.5">
              <Icon name="box" size={15} />Convert to Store Requisition
            </button>
          )}
        </div>
      )}

      <ReasonModal open={rejectOpen} onClose={function () { setRejectOpen(false) }} onConfirm={doReject} busy={busy}
        title="Reject this transfer" confirmLabel="Reject" />
      <ReverseDialog open={reverseOpen} onClose={function () { setReverseOpen(false) }} onConfirm={doReverse} busy={busy}
        title="Reverse this transfer" confirmLabel="Reverse"
        description="This moves the stock back and posts an offsetting credit/debit pair. The original entries stay in the ledger — nothing is deleted."
        reasonLabel="Reason" reasonRequired />
    </div>
  )
}

export default StoreTransferDetail
