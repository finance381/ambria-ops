import { useState, useEffect, useRef } from 'react'
import { supabase } from '../../lib/supabase'
import { formatDate, formatPoints } from '../../lib/format'
import { hasPerm } from '../../lib/permissions'
import { useRealtime } from '../../lib/useRealtime'
import StoreTransferForm from './StoreTransferForm'
import StoreTransferDetail from './StoreTransferDetail'
import Icon from '../../components/ui/Icon'

var PAGE_SIZE = 20
var STATUS_BADGE = {
  requested: { label: 'Requested', cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  fulfilled: { label: 'Fulfilled', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  rejected: { label: 'Rejected', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  cancelled: { label: 'Cancelled', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
  reversed: { label: 'Reversed', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
}

function StoreTransfers({ profile }) {
  var canFulfil = hasPerm(profile?.permsNew, 'procurement.store_transfers.fulfil')
  var [view, setView] = useState('list')
  var [detailId, setDetailId] = useState(null)
  var [tab, setTab] = useState(canFulfil ? 'tofulfil' : 'mine')

  var [rows, setRows] = useState([])
  var [totalCount, setTotalCount] = useState(0)
  var [page, setPage] = useState(0)
  var [loading, setLoading] = useState(true)
  var [loadError, setLoadError] = useState(null)
  var [venueMap, setVenueMap] = useState({})

  var loadSeq = useRef(0)

  async function load() {
    var mySeq = ++loadSeq.current
    setLoading(true)
    var offset = page * PAGE_SIZE
    var q = supabase.from('store_transfers')
      .select('id, transfer_no, from_venue_id, to_venue_id, transfer_date, status, total_paise, requested_by, requested_at', { count: 'exact' })
      .order('transfer_date', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + PAGE_SIZE - 1)
    if (tab === 'tofulfil') {
      q = q.eq('status', 'requested')
      // Non-admins can't self-fulfil (server-enforced); admins can, so their
      // own requests still show up here.
      if (profile?.role !== 'admin') q = q.neq('requested_by', profile.id)
    }
    else if (tab === 'mine') q = q.eq('requested_by', profile.id)
    var res = await q
    if (mySeq !== loadSeq.current) return
    if (res.error) { setLoadError(res.error.message || 'Failed to load'); setLoading(false); return }
    setLoadError(null)
    if ((res.data || []).length === 0 && (res.count || 0) > 0 && page > 0) {
      setPage(Math.max(0, Math.ceil((res.count || 0) / PAGE_SIZE) - 1))
      return
    }
    setRows(res.data || [])
    setTotalCount(res.count || 0)
    setLoading(false)
  }

  var loadRef = useRef(load)
  loadRef.current = load
  useEffect(function () { loadRef.current() }, [page, tab])
  useEffect(function () { setPage(0) }, [tab])
  useRealtime(['store_transfers'], function () { loadRef.current() })

  useEffect(function () {
    supabase.from('venues').select('id, code, name').then(function (res) {
      var m = {}; (res.data || []).forEach(function (v) { m[v.id] = v })
      setVenueMap(m)
    })
  }, [])

  var totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE))
  var pageNow = Math.min(page, totalPages - 1)

  function venueCode(id) { return (venueMap[id] && venueMap[id].code) || ('#' + id) }

  function openForm() { setView('form') }
  function openDetail(id) { setDetailId(id); setView('detail') }

  if (view === 'form') {
    return (
      <StoreTransferForm profile={profile}
        onCancel={function () { setView('list') }}
        onDone={function () { setView('list'); loadRef.current() }} />
    )
  }
  if (view === 'detail') {
    return (
      <StoreTransferDetail id={detailId} profile={profile}
        onBack={function () { setView('list'); loadRef.current() }} />
    )
  }

  var tabs = [].concat(
    canFulfil ? [{ key: 'tofulfil', label: 'To Fulfil' }] : [],
    [{ key: 'mine', label: 'My Requests' }, { key: 'all', label: 'All' }]
  )

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 flex-nowrap">
        <div className="min-w-0">
          <h2 className="text-lg font-bold text-gray-900 truncate">Store Transfer</h2>
          <p className="text-xs text-gray-400">{totalCount} transfer{totalCount === 1 ? '' : 's'}</p>
        </div>
        <button onClick={openForm}
          className="shrink-0 px-4 py-2 text-sm font-bold text-white bg-teal-600 rounded-lg hover:bg-teal-700 active:bg-teal-800 transition-colors whitespace-nowrap">
          + New Transfer
        </button>
      </div>

      <div className="inline-flex h-10 p-1 rounded-lg bg-slate-100 border border-slate-200">
        {tabs.map(function (t) {
          var on = tab === t.key
          return (
            <button key={t.key} type="button" aria-pressed={on} onClick={function () { setTab(t.key) }}
              className={'px-3.5 rounded-md text-[13px] font-semibold whitespace-nowrap transition-colors ' +
                (on ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800')}>
              {t.label}
            </button>
          )
        })}
      </div>

      {loadError ? (
        <p className="text-red-600 text-sm text-center py-8">Failed to load: {loadError}</p>
      ) : loading ? (
        <p className="text-gray-400 text-sm text-center py-8">Loading...</p>
      ) : rows.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-xl p-8 text-center">
          <p className="text-gray-400 text-sm">No store transfers here</p>
        </div>
      ) : (
        <>
          <div className="space-y-3">
            {rows.map(function (r) {
              var badge = STATUS_BADGE[r.status] || STATUS_BADGE.requested
              return (
                <div key={r.id} onClick={function () { openDetail(r.id) }}
                  className="group bg-white border border-slate-200 rounded-xl px-3.5 py-3 cursor-pointer transition-all duration-200 ease-out hover:border-teal-300 hover:shadow-[0_10px_24px_-12px_rgba(13,148,136,0.3)]">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex items-center gap-2">
                      <span className="shrink-0 text-[13px] font-bold text-slate-800">{venueCode(r.from_venue_id)}</span>
                      <Icon name="transfer" size={14} className="shrink-0 text-slate-400" />
                      <span className="shrink-0 text-[13px] font-bold text-slate-800">{venueCode(r.to_venue_id)}</span>
                      <span className="shrink-0 text-[11px] font-semibold text-slate-400">#{r.id}{r.transfer_no ? ' · ' + r.transfer_no : ''}</span>
                    </div>
                    <span className={'shrink-0 inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border ' + badge.cls}>{badge.label}</span>
                  </div>
                  <div className="mt-1.5 flex items-center justify-between gap-3">
                    <p className="text-[12px] text-slate-500">{formatDate(r.transfer_date)}</p>
                    <p className="text-[15px] font-bold text-slate-900 tabular-nums">{formatPoints(r.total_paise || 0)}</p>
                  </div>
                </div>
              )
            })}
          </div>

          {totalPages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-gray-200 rounded-xl px-4 py-2.5">
              <p className="text-[12px] font-semibold text-gray-500">Page {pageNow + 1} of {totalPages}</p>
              <div className="flex items-center gap-1">
                <button type="button" disabled={pageNow === 0} onClick={function () { setPage(Math.max(0, pageNow - 1)) }}
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white text-gray-500 hover:bg-gray-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} className="rotate-180" />
                </button>
                <button type="button" disabled={pageNow >= totalPages - 1} onClick={function () { setPage(Math.min(totalPages - 1, pageNow + 1)) }}
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white text-gray-500 hover:bg-gray-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} />
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

export default StoreTransfers
