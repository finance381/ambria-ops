import { useState, useEffect, useMemo } from 'react'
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

function InventoryStockMovements({ source, itemId, name, unit, venueId, venueLabel, unassignedOnly, dateFrom, dateTo, onBack }) {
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

  return (
    <div className="@container space-y-3">
      <div className={CARD + ' px-4 py-3'}>
        <div className="flex items-center gap-2">
          <button type="button" onClick={onBack}
            className="h-9 w-9 shrink-0 inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white text-slate-600 hover:bg-slate-50">
            <Icon name="arrowLeft" size={16} />
          </button>
          <div className="min-w-0">
            <h2 className="text-[15px] font-bold text-slate-900 truncate">{name}</h2>
            <p className="text-[11.5px] text-slate-500">
              {venueLabel || 'All venues'}{unit ? ' · ' + unit : ''} · {formatDate(dateFrom)} – {formatDate(dateTo)}
            </p>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="text-center py-12 text-sm text-slate-400">Loading…</div>
      ) : (
        <div className={CARD + ' overflow-hidden'}>
          <div className="px-4 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-[11.5px] font-bold text-slate-600">
            <span>Opening balance as of {formatDate(dateFrom)}</span>
            <span className="tabular-nums" data-notranslate>{fmtQty(withBalance.openingBalance)}</span>
          </div>
          {withBalance.rows.length === 0 ? (
            <div className="py-12 text-center text-sm text-slate-400">No movements in this range.</div>
          ) : (
            <div className="divide-y divide-slate-100">
              {withBalance.rows.map(function (m) {
                var tag = movementLabel(m)
                var vLabel = m.venue_id == null ? 'Unassigned' : (venueNameById[m.venue_id] || ('Venue #' + m.venue_id))
                var cp = m.counterparty_venue_id != null ? (venueNameById[m.counterparty_venue_id] || ('Venue #' + m.counterparty_venue_id)) : null
                return (
                  <div key={m.id} className="px-4 py-2.5 flex items-center gap-3">
                    <span className={'shrink-0 h-7 w-7 rounded-full inline-flex items-center justify-center ' + tag.cls}>
                      <Icon name={tag.icon} size={13} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="text-[12.5px] font-bold text-slate-800">{tag.label}</span>
                        <span className="text-[11px] text-slate-400">{formatDate(m.business_date)}</span>
                        {venueId == null && !unassignedOnly && <span className="text-[11px] text-slate-500">· {vLabel}{cp ? ' → ' + cp : ''}</span>}
                        {m.unit_mismatch && (
                          <span title={'Recorded as ' + m.line_unit + ', catalog unit is ' + unit} className="text-amber-600">
                            <Icon name="alert" size={12} />
                          </span>
                        )}
                      </div>
                      <div className="text-[11.5px] text-slate-500 mt-0.5">{docRef(m)}{m.is_backfill ? ' · backfilled' : ''}</div>
                    </div>
                    <div className="shrink-0 text-right">
                      <div className={'text-[13px] font-bold tabular-nums ' + (m.qty > 0 ? 'text-emerald-700' : 'text-rose-700')} data-notranslate>
                        {m.qty > 0 ? '+' : ''}{fmtQty(m.qty)}
                      </div>
                      <div className="text-[11px] text-slate-400 tabular-nums" data-notranslate>bal {fmtQty(m._balance)}</div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default InventoryStockMovements
