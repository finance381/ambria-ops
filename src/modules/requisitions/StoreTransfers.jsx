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
  requested: { label: 'Requested', cls: 'bg-amber-50 text-amber-700', dot: 'bg-amber-500' },
  fulfilled: { label: 'Fulfilled', cls: 'bg-emerald-50 text-emerald-700', dot: 'bg-emerald-500' },
  rejected: { label: 'Rejected', cls: 'bg-slate-100 text-slate-600', dot: 'bg-slate-400' },
  cancelled: { label: 'Cancelled', cls: 'bg-slate-100 text-slate-600', dot: 'bg-slate-400' },
  reversed: { label: 'Reversed', cls: 'bg-rose-50 text-rose-700', dot: 'bg-rose-500' },
}

// iOS Safari ignores minimum-scale while the fingers are down: a pinch-out
// shrinks the whole page into a corner and only springs back on release.
// Its gesture events report the pinch scale, so a pinch that would go below
// 1x is cancelled; pinching in to zoom still works.
function useNoPinchOut() {
  useEffect(function () {
    function block(e) {
      var vs = window.visualViewport ? window.visualViewport.scale : 1
      if (e.scale < 1 && vs <= 1.01) e.preventDefault()
    }
    document.addEventListener('gesturestart', block, { passive: false })
    document.addEventListener('gesturechange', block, { passive: false })
    return function () {
      document.removeEventListener('gesturestart', block)
      document.removeEventListener('gesturechange', block)
    }
  }, [])
}

function StoreTransfers({ profile }) {
  useNoPinchOut()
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
      .select('id, transfer_no, from_venue_id, to_venue_id, transfer_date, status, total_paise, requested_by, requested_at, store_transfer_items(count)', { count: 'exact' })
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
  function venueName(id) { return (venueMap[id] && venueMap[id].name) || '' }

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
          <h2 className="text-lg font-bold text-slate-900 truncate">Store Transfer</h2>
          <p className="text-xs text-slate-400">{totalCount} transfer{totalCount === 1 ? '' : 's'}</p>
        </div>
        <button onClick={openForm}
          className="shrink-0 inline-flex items-center gap-1.5 h-10 px-4 text-sm font-bold text-white bg-indigo-600 rounded-lg shadow-sm hover:bg-indigo-700 active:bg-indigo-800 transition-colors whitespace-nowrap">
          <Icon name="plus" size={16} />New Transfer
        </button>
      </div>

      <div className="flex sm:inline-flex h-10 p-1 rounded-lg bg-white border border-slate-200">
        {tabs.map(function (t) {
          var on = tab === t.key
          return (
            <button key={t.key} type="button" aria-pressed={on} onClick={function () { setTab(t.key) }}
              className={'flex-1 sm:flex-none px-3.5 rounded-md text-[13px] font-semibold whitespace-nowrap transition-colors ' +
                (on ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-500 hover:text-slate-800')}>
              {t.label}
            </button>
          )
        })}
      </div>

      {loadError ? (
        <p className="text-red-600 text-sm text-center py-8">Failed to load: {loadError}</p>
      ) : loading ? (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
          {[0, 1, 2].map(function (i) { return <div key={i} className="h-[92px] rounded-xl bg-white border border-slate-200 animate-pulse" /> })}
        </div>
      ) : rows.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center">
          <div className="mx-auto w-11 h-11 rounded-full bg-indigo-50 text-indigo-500 flex items-center justify-center"><Icon name="transfer" size={20} /></div>
          <p className="mt-2 text-sm font-semibold text-slate-600">No store transfers here</p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
            {rows.map(function (r) {
              var badge = STATUS_BADGE[r.status] || STATUS_BADGE.requested
              var names = [venueName(r.from_venue_id), venueName(r.to_venue_id)]
              var itemCount = (r.store_transfer_items && r.store_transfer_items[0] && r.store_transfer_items[0].count) || 0
              return (
                <button key={r.id} type="button" onClick={function () { openDetail(r.id) }}
                  className="w-full min-w-0 text-left bg-white border border-slate-200 rounded-xl px-3.5 pt-3 pb-2.5 transition-all duration-200 ease-out hover:border-indigo-300 hover:shadow-[0_10px_24px_-12px_rgba(79,70,229,0.3)]">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="px-2 py-0.5 rounded-md bg-slate-100 text-[13px] font-extrabold text-slate-800">{venueCode(r.from_venue_id)}</span>
                        <Icon name="arrowRight" size={14} className="shrink-0 text-slate-500" />
                        <span className="px-2 py-0.5 rounded-md bg-indigo-50 text-[13px] font-extrabold text-indigo-700">{venueCode(r.to_venue_id)}</span>
                      </div>
                      {(names[0] || names[1]) && (
                        <p className="mt-1 text-[12.5px] font-semibold text-slate-600 truncate">{names[0]} → {names[1]}</p>
                      )}
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="text-[17px] font-extrabold text-slate-900 tabular-nums leading-tight">{formatPoints(r.total_paise || 0)}</p>
                      <p className="mt-0.5 text-[12px] font-semibold text-slate-600 tabular-nums">{itemCount} item{itemCount === 1 ? '' : 's'}</p>
                    </div>
                  </div>
                  <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between gap-3">
                    <p className="min-w-0 truncate text-[12px] font-medium text-slate-500">
                      {formatDate(r.transfer_date)} · #{r.id}{r.transfer_no ? ' · Slip ' + r.transfer_no : ''}
                    </p>
                    <span className={'shrink-0 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold ' + badge.cls}>
                      <span className={'w-1.5 h-1.5 rounded-full ' + badge.dot} />{badge.label}
                    </span>
                  </div>
                </button>
              )
            })}
          </div>

          {totalPages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200 rounded-xl px-4 py-2.5">
              <p className="text-[12px] font-semibold text-slate-500">Page {pageNow + 1} of {totalPages}</p>
              <div className="flex items-center gap-1">
                <button type="button" disabled={pageNow === 0} onClick={function () { setPage(Math.max(0, pageNow - 1)) }}
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:bg-slate-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} className="rotate-180" />
                </button>
                <button type="button" disabled={pageNow >= totalPages - 1} onClick={function () { setPage(Math.min(totalPages - 1, pageNow + 1)) }}
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:bg-slate-100 disabled:opacity-30 transition-colors">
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
