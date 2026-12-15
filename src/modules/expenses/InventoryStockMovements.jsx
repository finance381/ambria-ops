import { useState, useEffect, useMemo, lazy, Suspense } from 'react'
import { createPortal } from 'react-dom'
import { useBackButtonClose } from '../../lib/useBackButtonClose'
import { supabase, fetchAll } from '../../lib/supabase'
import { formatDate } from '../../lib/format'
import { useReferenceData } from '../../lib/referenceData.jsx'
import Icon from '../../components/ui/Icon'
import { CARD } from '../../lib/ui'

function fmtQty(n) {
  var num = Number(n || 0)
  if (!isFinite(num)) return '0'
  var rounded = Math.round(num * 100) / 100
  return String(rounded)
}

var TYPE_BADGE = {
  opening: { label: 'Opening', icon: 'info', cls: 'bg-slate-100 text-slate-600' },
  purchase: { label: 'Purchase', icon: 'truck', cls: 'bg-emerald-100 text-emerald-700' },
  requisition: { label: 'Requisition', icon: 'box', cls: 'bg-rose-100 text-rose-700' },
  transfer: { label: 'Transfer', icon: 'transfer', cls: 'bg-indigo-100 text-indigo-700' },
}

function movementLabel(m) {
  var base = TYPE_BADGE[m.movement_type] || { label: m.movement_type, icon: 'box', cls: 'bg-slate-100 text-slate-600' }
  var label = base.label
  if (m.movement_type === 'transfer') label += m.leg === 'in' ? ' in' : ' out'
  if (m.is_reversal) label += ' (reversal)'
  return { label: label, icon: base.icon, cls: m.is_reversal ? 'bg-amber-100 text-amber-700' : base.cls }
}

function docRef(m) {
  if (m.store_requisition_id) return 'Requisition #' + m.store_requisition_id
  if (m.store_transfer_id) return 'Transfer #' + m.store_transfer_id
  if (m.po_item_id) return 'Purchase order'
  if (m.expense_id) return 'Expense #' + m.expense_id
  return '—'
}

// The requisition and transfer screens load only when a row is opened.
var StoreRequisitionDetail = lazy(function () { return import('../requisitions/StoreRequisitionDetail') })
var StoreTransferDetail = lazy(function () { return import('../requisitions/StoreTransferDetail') })

// What a row's reference opens, matching what docRef() names it after.
function rowTarget(m, canOpenExpense) {
  if (m.store_requisition_id) return { kind: 'req', id: m.store_requisition_id, label: 'Requisition #' + m.store_requisition_id }
  if (m.store_transfer_id) return { kind: 'trf', id: m.store_transfer_id, label: 'Transfer #' + m.store_transfer_id }
  if (m.po_item_id) return null
  if (m.expense_id && canOpenExpense) return { kind: 'exp', id: m.expense_id, label: 'Expense #' + m.expense_id }
  return null
}

function InventoryStockMovements({ source, itemId, name, unit, venueId, venueLabel, unassignedOnly, dateFrom, dateTo, onBack, onOpenExpense, profile }) {
  var [docView, setDocView] = useState(null) // { kind: 'req' | 'trf', id }
  useBackButtonClose(!!docView, function () { setDocView(null) })
  function openTarget(t) {
    if (t.kind === 'exp') onOpenExpense(t.id)
    else setDocView({ kind: t.kind, id: t.id })
  }
  var refData = useReferenceData()
  var venues = (refData && refData.venues) || []
  var venueNameById = useMemo(function () {
    var m = {}
    venues.forEach(function (v) { m[v.id] = (v.code ? v.code + ' — ' : '') + v.name })
    return m
  }, [venues])

  var [rows, setRows] = useState([])
  var [loading, setLoading] = useState(true)

  useEffect(function () {
    async function load() {
      setLoading(true)
      try {
        // The RPC's own ORDER BY (business_date, id) is what fetchAll's
        // range-based paging relies on to stay stable across pages -- an
        // item with more than 1000 historical movements would otherwise
        // silently lose whichever page a plain single call didn't fetch.
        var data = await fetchAll(supabase.rpc('rpc_stock_item_movements', {
          p_source: source, p_item_id: itemId, p_from: '2000-01-01', p_to: dateTo, p_venue_id: venueId,
        }))
        // p_venue_id NULL means "every venue" to the RPC -- there's no
        // separate way to ask it for only the Unassigned bucket, so that
        // filter happens here instead.
        var filtered = unassignedOnly ? (data || []).filter(function (r) { return r.venue_id == null }) : (data || [])
        setRows(filtered)
      } catch (e) {
        console.error('STOCK_ITEM_MOVEMENTS_LOAD_FAIL', e)
        setRows([])
      }
      setLoading(false)
    }
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, itemId, venueId, unassignedOnly, dateTo])

  // Running balance up to and including dateFrom's eve, then each row within
  // the visible range in order -- same "balance as you read down the page"
  // a bank or wallet statement gives you.
  var withBalance = useMemo(function () {
    var running = 0
    var before = []
    var within = []
    rows.forEach(function (r) {
      if (r.business_date < dateFrom) { running += Number(r.qty || 0); before.push(r) }
    })
    var openingBalance = running
    rows.forEach(function (r) {
      if (r.business_date < dateFrom) return
      running += Number(r.qty || 0)
      within.push(Object.assign({}, r, { _balance: running }))
    })
    return { openingBalance: openingBalance, rows: within }
  }, [rows, dateFrom])

  var totals = withBalance.rows.reduce(function (t, m) {
    var q = Number(m.qty || 0)
    if (q > 0) t.inQty += q; else t.outQty += -q
    return t
  }, { inQty: 0, outQty: 0 })
  var closingBalance = withBalance.rows.length ? withBalance.rows[withBalance.rows.length - 1]._balance : withBalance.openingBalance
  var showVenue = venueId == null && !unassignedOnly
  // Date | Type | Reference | (Venue) | In | Out | Balance
  var COLS = showVenue
    ? '@3xl:grid-cols-[6.5rem_9.5rem_minmax(0,1fr)_minmax(0,11rem)_5rem_5rem_5.5rem]'
    : '@3xl:grid-cols-[6.5rem_9.5rem_minmax(0,1fr)_5rem_5rem_5.5rem]'
  var HEAD = 'text-[10px] font-extrabold uppercase tracking-[0.08em] text-slate-600 whitespace-nowrap'
  var stats = [
    { label: 'Opening', value: withBalance.openingBalance, icon: 'info', tile: 'bg-slate-100 text-slate-600', tone: 'text-slate-900' },
    { label: 'In', value: totals.inQty, icon: 'download', tile: 'bg-emerald-50 text-emerald-600', tone: 'text-emerald-700', sign: '+' },
    { label: 'Out', value: totals.outQty, icon: 'send', tile: 'bg-rose-50 text-rose-600', tone: 'text-rose-700', sign: '−' },
    { label: 'Closing', value: closingBalance, icon: 'box', tile: 'bg-indigo-50 text-indigo-600', tone: 'text-indigo-700' },
  ]

  return (
    <div className="@container space-y-3">
      {docView && createPortal((
        <div className="fixed inset-0 z-[9998] bg-black/70 flex items-start sm:items-center justify-center p-0 sm:p-4 overflow-y-auto"
          onClick={function () { setDocView(null) }}>
          <div className="relative bg-slate-50 rounded-t-2xl sm:rounded-2xl w-full sm:max-w-5xl p-4 sm:p-5 min-h-screen sm:min-h-0 sm:max-h-[92vh] overflow-y-auto"
            onClick={function (ev) { ev.stopPropagation() }}>
            <div className="flex justify-end mb-1">
              <button type="button" onClick={function () { setDocView(null) }} aria-label="Close"
                className="-mr-1 -mt-1 w-9 h-9 flex items-center justify-center rounded-xl text-[17px] leading-none text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 active:scale-95 transition-all">
                ✕
              </button>
            </div>
            <Suspense fallback={<div className="py-16 text-center text-[13px] font-medium text-slate-500">Loading…</div>}>
              {docView.kind === 'req'
                ? <StoreRequisitionDetail key={'req' + docView.id} id={docView.id} onBack={function () { setDocView(null) }} />
                : <StoreTransferDetail key={'trf' + docView.id} id={docView.id} profile={profile} onBack={function () { setDocView(null) }} />}
            </Suspense>
          </div>
        </div>
      ), document.body)}
      <div className={CARD + ' px-4 py-3.5 space-y-3'}>
        <div className="flex items-center gap-3">
          <button type="button" onClick={onBack} aria-label="Back"
            className="h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 hover:bg-slate-50">
            <Icon name="arrowLeft" size={16} />
          </button>
          <div className="min-w-0">
            <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-indigo-600">Stock movements</p>
            <h2 className="font-display text-[18px] @lg:text-[20px] font-extrabold text-slate-900 leading-tight truncate" title={name}>{name}</h2>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[12px] font-bold">
          <span className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-slate-100 text-slate-800">
            <Icon name="mapPin" size={12} className="text-slate-500" />{venueLabel || 'All venues'}
          </span>
          {unit && (
            <span className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-slate-100 text-slate-800">
              <Icon name="tag" size={12} className="text-slate-500" />{unit}
            </span>
          )}
          <span className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg bg-slate-100 text-slate-800">
            <Icon name="calendar" size={12} className="text-slate-500" />{formatDate(dateFrom)} – {formatDate(dateTo)}
          </span>
        </div>
        <div className="grid grid-cols-2 @lg:grid-cols-4 gap-2">
          {stats.map(function (st) {
            return (
              <div key={st.label} className="min-w-0 flex items-center gap-2.5 rounded-xl border border-slate-200 bg-white px-3 py-2.5">
                <span aria-hidden="true" className={'shrink-0 w-9 h-9 rounded-lg inline-flex items-center justify-center ' + st.tile}>
                  <Icon name={st.icon} size={16} />
                </span>
                <div className="min-w-0">
                  <p className="text-[12px] font-extrabold text-slate-700">{st.label}</p>
                  <p className={'text-[18px] font-extrabold leading-tight tabular-nums ' + (st.value ? st.tone : 'text-slate-900')} data-notranslate>
                    {loading ? '…' : (st.sign && st.value ? st.sign : '') + fmtQty(st.value)}
                    {!loading && unit && <span className="ml-1 text-[11.5px] font-bold text-slate-500">{unit}</span>}
                  </p>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {loading ? (
        <div className={CARD + ' overflow-hidden divide-y divide-slate-100'}>
          {[0, 1, 2, 3].map(function (i) { return <div key={i} className="h-14 bg-white animate-pulse" /> })}
        </div>
      ) : (
        <div className={CARD + ' overflow-hidden'}>
          <div className={'hidden @3xl:grid ' + COLS + ' gap-x-3 px-4 py-2.5 bg-slate-50 border-b border-slate-200'}>
            <span className={HEAD}>Date</span>
            <span className={HEAD}>Type</span>
            <span className={HEAD}>Reference</span>
            {showVenue && <span className={HEAD}>Venue</span>}
            <span className={HEAD + ' text-right'}>In</span>
            <span className={HEAD + ' text-right'}>Out</span>
            <span className={HEAD + ' text-right'}>Balance</span>
          </div>

          <div className={'grid grid-cols-[minmax(0,1fr)_auto] @3xl:grid ' + COLS + ' gap-x-3 items-center px-4 py-2.5 bg-indigo-50/40 border-b border-slate-100'}>
            <span className="text-[12.5px] font-extrabold text-slate-900 @3xl:col-span-full @3xl:hidden">Opening balance · {formatDate(dateFrom)}</span>
            <span className="hidden @3xl:block text-[12.5px] font-semibold text-slate-700 tabular-nums">{formatDate(dateFrom)}</span>
            <span className="hidden @3xl:block text-[13px] font-extrabold text-slate-900">Opening balance</span>
            <span className="hidden @3xl:block" />
            {showVenue && <span className="hidden @3xl:block" />}
            <span className="hidden @3xl:block" />
            <span className="hidden @3xl:block" />
            <span className="text-right text-[13.5px] font-extrabold text-slate-900 tabular-nums" data-notranslate>{fmtQty(withBalance.openingBalance)}</span>
          </div>

          {withBalance.rows.length === 0 ? (
            <div className="py-12 text-center">
              <div className="mx-auto w-11 h-11 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center"><Icon name="inbox" size={20} /></div>
              <p className="mt-2 text-sm font-semibold text-slate-500">No movements in this range</p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {withBalance.rows.map(function (m) {
                var tag = movementLabel(m)
                var vLabel = m.venue_id == null ? 'Unassigned' : (venueNameById[m.venue_id] || ('Venue #' + m.venue_id))
                var cp = m.counterparty_venue_id != null ? (venueNameById[m.counterparty_venue_id] || ('Venue #' + m.counterparty_venue_id)) : null
                var q = Number(m.qty || 0)
                var mismatch = m.unit_mismatch && (
                  <span title={'Recorded as ' + m.line_unit + ', catalog unit is ' + unit} className="inline-flex text-amber-600 align-middle">
                    <Icon name="alert" size={12} />
                  </span>
                )
                // A row opens the expense, requisition or transfer it came from.
                var target = rowTarget(m, !!onOpenExpense)
                var openable = !!target
                var refCls = openable ? 'text-indigo-600' : 'text-slate-800'
                return (
                  <div key={m.id}
                    onClick={openable ? function () { openTarget(target) } : undefined}
                    role={openable ? 'button' : undefined}
                    title={openable ? 'Open ' + target.label : undefined}
                    className={'group transition-colors ' + (openable ? 'cursor-pointer hover:bg-indigo-50/50' : 'hover:bg-slate-50/60')}>
                    {/* Phone: badge, reference and date on the left; the move and the balance on the right. */}
                    <div className="@3xl:hidden px-4 py-2.5 flex items-center gap-3">
                      <span className={'shrink-0 h-8 w-8 rounded-full inline-flex items-center justify-center ' + tag.cls}>
                        <Icon name={tag.icon} size={14} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-bold text-slate-800">{tag.label} {mismatch}</p>
                        <p className="text-[11.5px] font-semibold text-slate-600 truncate"><span className={openable ? 'font-bold text-indigo-600' : ''}>{docRef(m)}</span>{m.is_backfill ? ' · backfilled' : ''}</p>
                        <p className="text-[11px] font-semibold text-slate-500 truncate">{formatDate(m.business_date)}{showVenue ? ' · ' + vLabel + (cp ? ' → ' + cp : '') : ''}</p>
                      </div>
                      <div className="shrink-0 text-right">
                        <p className={'text-[14px] font-extrabold tabular-nums ' + (q > 0 ? 'text-emerald-700' : 'text-rose-700')} data-notranslate>{q > 0 ? '+' : ''}{fmtQty(q)}</p>
                        <p className="text-[11px] font-bold text-slate-500 tabular-nums" data-notranslate>bal {fmtQty(m._balance)}</p>
                      </div>
                    </div>
                    {/* Desktop: one statement line. */}
                    <div className={'hidden @3xl:grid ' + COLS + ' gap-x-3 items-center px-4 py-2.5 text-[13px]'}>
                      <span className="font-semibold text-slate-800 tabular-nums">{formatDate(m.business_date)}</span>
                      <span>
                        <span className={'inline-flex items-center gap-1.5 h-6 px-2 rounded-md text-[11.5px] font-bold ' + tag.cls}>
                          <Icon name={tag.icon} size={12} />{tag.label}
                        </span>
                      </span>
                      <span className="min-w-0">
                        <span className={'flex items-center gap-1.5 min-w-0 font-bold ' + refCls}>
                          <span className={'truncate' + (openable ? ' group-hover:underline underline-offset-2' : '')}>{docRef(m)}</span>
                          {openable && (
                            <span className="shrink-0 inline-flex items-center gap-1 h-5 px-1.5 rounded-md bg-indigo-50 text-indigo-600 text-[11px] font-bold group-hover:bg-indigo-600 group-hover:text-white transition-colors">
                              <Icon name="eye" size={11} />View
                            </span>
                          )}
                          {mismatch}
                        </span>
                        {m.is_backfill && <span className="block text-[11px] font-semibold text-slate-500">Backfilled</span>}
                      </span>
                      {showVenue && (
                        <span className="min-w-0 truncate font-semibold text-slate-800" title={vLabel + (cp ? ' → ' + cp : '')}>
                          {vLabel}{cp ? <span className="text-slate-400"> → {cp}</span> : null}
                        </span>
                      )}
                      <span className="text-right tabular-nums font-extrabold text-emerald-700" data-notranslate>{q > 0 ? '+' + fmtQty(q) : <span className="text-slate-300 font-normal">—</span>}</span>
                      <span className="text-right tabular-nums font-extrabold text-rose-700" data-notranslate>{q < 0 ? '−' + fmtQty(-q) : <span className="text-slate-300 font-normal">—</span>}</span>
                      <span className="text-right tabular-nums font-extrabold text-slate-900" data-notranslate>{fmtQty(m._balance)}</span>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          <div className={'grid grid-cols-[minmax(0,1fr)_auto] @3xl:grid ' + COLS + ' gap-x-3 items-center px-4 py-3 bg-indigo-50/70 border-t border-indigo-100'}>
            <span className="text-[13px] font-extrabold text-slate-900 @3xl:hidden">Closing balance · {formatDate(dateTo)}</span>
            <span className="hidden @3xl:block text-[12.5px] font-semibold text-slate-700 tabular-nums">{formatDate(dateTo)}</span>
            <span className="hidden @3xl:block text-[13px] font-extrabold text-slate-900">Closing balance</span>
            <span className="hidden @3xl:block" />
            {showVenue && <span className="hidden @3xl:block" />}
            <span className="hidden @3xl:block text-right tabular-nums font-extrabold text-emerald-700" data-notranslate>{totals.inQty ? '+' + fmtQty(totals.inQty) : ''}</span>
            <span className="hidden @3xl:block text-right tabular-nums font-extrabold text-rose-700" data-notranslate>{totals.outQty ? '−' + fmtQty(totals.outQty) : ''}</span>
            <span className="text-right text-[14.5px] font-extrabold text-indigo-800 tabular-nums" data-notranslate>{fmtQty(closingBalance)}</span>
          </div>
        </div>
      )}
    </div>
  )
}

export default InventoryStockMovements
