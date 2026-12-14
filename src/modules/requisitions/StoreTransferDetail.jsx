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
  requested: { label: 'Requested', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  fulfilled: { label: 'Fulfilled', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  rejected: { label: 'Rejected', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  cancelled: { label: 'Cancelled', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  reversed: { label: 'Reversed', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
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

function StoreTransferDetail({ id, profile, onBack }) {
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

  function venueLabel(vid) {
    var v = venueMap[vid]
    return v ? (v.code + ' — ' + v.name) : ('#' + vid)
  }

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

  if (loading) return <p className="text-gray-400 text-sm text-center py-8">Loading...</p>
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
  var badge = STATUS_BADGE[row.status] || STATUS_BADGE.requested
  var total = lines.reduce(function (sum, l) { return sum + l.amount_paise }, 0)

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <button onClick={onBack} className="text-sm font-semibold text-slate-500 hover:text-slate-700">&larr; Back</button>
        <span className={'inline-flex items-center px-2.5 py-1 rounded-full text-[11.5px] font-bold border ' + badge.cls}>{badge.label}</span>
      </div>

      {actionError && (
        <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 text-sm text-red-700">{actionError}</div>
      )}

      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-bold text-gray-900">
            Store Transfer #{row.id}{row.transfer_no ? ' — ' + row.transfer_no : ''}
          </h2>
          <p className="text-[18px] font-bold text-teal-700 tabular-nums">{formatPoints(total)}</p>
        </div>
        <div className="flex items-center gap-2 text-[14px] font-semibold text-slate-700">
          <span>{venueLabel(row.from_venue_id)}</span>
          <Icon name="transfer" size={16} className="text-slate-400" />
          <span>{venueLabel(row.to_venue_id)}</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 text-[12.5px] text-slate-500">
          <p>Transfer date: <span className="font-semibold text-slate-700">{formatDate(row.transfer_date)}</span></p>
          <p>Requested by: <span className="font-semibold text-slate-700">{nameMap[row.requested_by] || '—'}</span> · {formatDateTime(row.requested_at)}</p>
          {row.status === 'fulfilled' || row.status === 'reversed' ? (
            <p>Fulfilled by: <span className="font-semibold text-slate-700">{nameMap[row.fulfilled_by] || '—'}</span> · {formatDateTime(row.fulfilled_at)}</p>
          ) : null}
          {(row.status === 'rejected' || row.status === 'cancelled') && (
            <p className="sm:col-span-2">
              {row.status === 'rejected' ? 'Rejected' : 'Cancelled'} by <span className="font-semibold text-slate-700">{nameMap[row.closed_by] || '—'}</span> · {formatDateTime(row.closed_at)}
              {row.close_reason ? ': "' + row.close_reason + '"' : ''}
            </p>
          )}
          {row.status === 'reversed' && (
            <p className="sm:col-span-2">
              Reversed by <span className="font-semibold text-slate-700">{nameMap[row.reversed_by] || '—'}</span> · {formatDateTime(row.reversed_at)}
              {row.reverse_reason ? ': "' + row.reverse_reason + '"' : ''}
            </p>
          )}
          {row.remarks && <p className="sm:col-span-2">Remarks: {row.remarks}</p>}
        </div>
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
          <p className="text-[12.5px] text-slate-500 bg-slate-50 border border-slate-100 rounded-lg px-3 py-2">
            Credits {venueMap[row.from_venue_id] ? venueMap[row.from_venue_id].code : row.from_venue_id} {formatPoints(total)} · Debits {venueMap[row.to_venue_id] ? venueMap[row.to_venue_id].code : row.to_venue_id} {formatPoints(total)}
            {row.status === 'reversed' ? ' — reversed' : ''}
          </p>
        )}
      </div>

      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-2">
        <p className="text-[13px] font-bold text-slate-700">Items</p>
        <div className="grid grid-cols-[minmax(0,1fr)_70px_90px_90px] sm:grid-cols-[minmax(0,1fr)_140px_80px_100px_100px] gap-2.5 px-1 pb-1.5 border-b border-slate-100">
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide">Item</span>
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide hidden sm:block">Department</span>
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide text-right">Qty</span>
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide text-right">Rate</span>
          <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide text-right">Amount</span>
        </div>
        {lines.map(function (l, i) {
          return (
            <div key={l.id} className={'grid grid-cols-[minmax(0,1fr)_70px_90px_90px] sm:grid-cols-[minmax(0,1fr)_140px_80px_100px_100px] gap-2.5 items-center px-1 py-2 ' + (i > 0 ? 'border-t border-slate-100' : '')}>
              <div className="min-w-0">
                <p className="font-semibold text-[13.5px] text-slate-900 truncate" title={l.item_name}>{l.item_name}</p>
                <p className="text-[11.5px] text-slate-500">{l.unit} · {RATE_SOURCE_LABEL[l.rate_source] || l.rate_source}
                  {l.rate_source === 'manual' && sysRateMap[l.id] != null && sysRateMap[l.id] !== l.rate_paise && (
                    <span className="font-semibold text-amber-600"> (system: {formatPoints(sysRateMap[l.id])})</span>
                  )}
                </p>
              </div>
              <p className="hidden sm:block text-[12.5px] text-slate-600 truncate">{l._deptName}</p>
              <p className="text-right text-[13.5px] text-slate-700 tabular-nums">{l.qty}</p>
              <p className="text-right text-[13.5px] text-slate-700 tabular-nums">{formatPoints(l.rate_paise)}</p>
              <p className="text-right text-[14px] font-bold text-slate-900 tabular-nums">{formatPoints(l.amount_paise)}</p>
            </div>
          )
        })}
      </div>

      {(canFulfil || canReject || canCancel || canReverse) && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {canCancel && (
            <button onClick={doCancel} disabled={busy}
              className="h-10 px-4 rounded-xl text-[13px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-40 transition-colors">
              Cancel Request
            </button>
          )}
          {canReject && (
            <button onClick={function () { setRejectOpen(true) }} disabled={busy}
              className="h-10 px-4 rounded-xl text-[13px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-40 transition-colors">
              Reject
            </button>
          )}
          {canFulfil && (
            <button onClick={doFulfil} disabled={busy}
              className="h-10 px-5 rounded-xl text-[13px] font-bold text-white bg-emerald-600 hover:bg-emerald-700 active:scale-[0.98] disabled:opacity-40 transition-all">
              {busy ? 'Fulfilling…' : 'Fulfil'}
            </button>
          )}
          {canReverse && (
            <button onClick={function () { setReverseOpen(true) }} disabled={busy}
              className="h-10 px-4 rounded-xl text-[13px] font-bold text-white bg-rose-600 hover:bg-rose-700 active:scale-[0.98] disabled:opacity-40 transition-all">
              Reverse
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
