import SmartSelect from '../../components/ui/SmartSelect'
import React, { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { supabase } from '../../lib/supabase'
import { hasPerm } from '../../lib/permissions'
import { appConfirm } from '../../components/ui/AppDialog'
import { loadRateCardConfig, saveRateCardKey } from './rateCardData'
import { useDragReorder, moveItem, DragHandle, DropLine } from '../../components/ui/DragReorder'

/* ═══════════════════════════════════════════════════════
   RATE CARD EDITOR — Fully dynamic, admin-only
   All sections: add/remove items, responsive layout
   ═══════════════════════════════════════════════════════ */

// Same indigo/slate palette as the rest of Masters. Key names kept from
// the old maroon theme so every editor below picks the new colours up.
var C = {
  maroon: '#0F172A', maroon2: '#4F46E5', gold: '#4F46E5',
  cream: '#EEF2FF', border: '#E2E8F0', muted: '#64748B', bg: '#F8FAFC',
  red: '#B91C1C', green: '#047857', blue: '#0369A1',
}
var TIERS = ['q', 't', 'f']
var TIER_LABELS = ['Quote', 'Target', 'Floor']
var TIER_COLORS = [C.maroon, C.blue, C.red]

var DEFAULT_CATS = [{ label: "King's", color: C.red }, { label: 'Perfect', color: C.blue }, { label: 'Filler', color: C.green }]
var DEFAULT_SLOTS = ['Dinner', 'Sundowner', 'Lunch']
var DECOR_OPTS = [
  { val: 'p', label: 'Pushpanjali' }, { val: 'eg', label: 'EG/Aura' },
  { val: 'f', label: 'Valencia' }, { val: '', label: 'None' },
]

function clone(o) { return JSON.parse(JSON.stringify(o)) }
// Rental rates are always quoted in half-lakh steps (16.5, 7, 13.5...) —
// auto-computed Target/Floor/Perfect values round to the nearest 0.5
// instead of 2 decimal places, so they land on the same steps someone
// would actually type by hand.
function roundHalf(n) { return Math.round(n * 2) / 2 }

// ── Shared UI atoms ──

function Card({ title, children, style }) {
  return (
    <div style={Object.assign({ background: '#fff', borderRadius: 16, padding: 18, marginBottom: 14, border: '1px solid ' + C.border, boxShadow: '0 1px 2px rgba(15,23,42,0.04), 0 1px 3px rgba(15,23,42,0.06)' }, style || {})}>
      {title && <div style={{ fontSize: 16, fontWeight: 800, color: C.maroon, letterSpacing: '-0.01em', paddingBottom: 10, borderBottom: '1px solid ' + C.border, marginBottom: 14 }}>{title}</div>}
      {children}
    </div>
  )
}

function Btn({ label, onClick, disabled, variant, style }) {
  var isPrimary = variant === 'primary'
  var isDanger = variant === 'danger'
  var isSmall = variant === 'small' || variant === 'danger'
  return (
    <button onClick={onClick} disabled={disabled} style={Object.assign({
      padding: isSmall ? '5px 10px' : '11px 16px', borderRadius: isSmall ? 7 : 10, cursor: disabled ? 'not-allowed' : 'pointer',
      border: isPrimary ? 'none' : isDanger ? '1px solid #FECACA' : '1px solid ' + C.border,
      background: isPrimary ? '#4F46E5' : isDanger ? '#FEF2F2' : '#fff',
      color: isPrimary ? '#fff' : isDanger ? C.red : '#334155',
      fontSize: isSmall ? 11 : 14, fontWeight: 700, opacity: disabled ? 0.5 : 1,
      boxShadow: isPrimary ? '0 1px 2px rgba(79,70,229,0.25)' : 'none',
    }, style || {})}>{label}</button>
  )
}

// A plain controlled <input value={value}> here snapped straight back to
// "0" the instant you cleared the field (onChange(0) -> parent state 0 ->
// re-renders showing "0"), before you could ever type a replacement digit.
// Keeping the box's own text in local state — synced from value only while
// not focused — lets it actually sit blank (or "-", or "16.") mid-edit; the
// parent still gets a real number (0 while blank) for any live calc that
// reads it, same as before.
function Num({ value, onChange }) {
  var [text, setText] = useState(value == null ? '' : String(value))
  var focused = useRef(false)

  useEffect(function () {
    if (!focused.current) setText(value == null ? '' : String(value))
  }, [value])

  function handleInput(e) {
    var v = e.target.value
    setText(v)
    var n = v === '' || v === '-' ? 0 : +v
    if (!isNaN(n)) onChange(n)
  }

  return (
    <input type="number" inputMode="decimal" step="any" value={text}
      onFocus={function () { focused.current = true }}
      onBlur={function () { focused.current = false; setText(value == null ? '' : String(value)) }}
      onInput={handleInput}
      style={{
        width: '100%', padding: '8px 4px', borderRadius: 8, border: '1px solid ' + C.border,
        fontSize: 13, fontWeight: 600, textAlign: 'center', color: C.maroon, background: C.bg,
        fontFamily: 'inherit', outline: 'none', minWidth: 0,
      }} />
  )
}

function TextIn({ value, onChange, placeholder, style }) {
  return (
    <input value={value || ''} placeholder={placeholder}
      onChange={function (e) { onChange(e.target.value) }}
      style={Object.assign({
        padding: '8px 10px', borderRadius: 8, border: '1px solid ' + C.border,
        fontSize: 13, fontWeight: 600, color: C.maroon, fontFamily: 'inherit', minWidth: 0, width: '100%', background: '#fff',
      }, style || {})} />
  )
}

function AddRow({ label, onClick }) {
  return (
    <button onClick={onClick} style={{
      width: '100%', padding: 10, borderRadius: 10, border: '1.5px dashed #C7D2FE',
      background: '#F5F7FF', color: C.gold, fontSize: 13, fontWeight: 700, cursor: 'pointer',
      marginTop: 8,
    }}>+ {label}</button>
  )
}

// A small floating toast instead of a banner wedged above the tab bar —
// that pushed every tab's content down by its own height for 3 seconds on
// every single save, which shifted whatever you were looking at right out
// from under your cursor. Portaled so the fixed position escapes this
// page's own overflow:hidden wrapper.
function SaveToast({ message }) {
  if (!message) return null
  var isError = message.indexOf('Error') === 0
  return createPortal((
    <div style={{
      position: 'fixed', top: 24, left: '50%', transform: 'translateX(-50%)',
      zIndex: 9999, padding: '10px 18px', borderRadius: 10,
      background: isError ? '#FEE2E2' : '#DCFCE7',
      color: isError ? C.red : C.green, fontWeight: 600, fontSize: 13,
      boxShadow: '0 8px 24px rgba(0,0,0,0.18)', border: '1px solid ' + (isError ? '#FCA5A5' : '#86EFAC'),
      maxWidth: '90vw', textAlign: 'center',
    }}>{message}</div>
  ), document.body)
}

// Quiet grey trash icon that only turns red on hover, so a column of them
// doesn't shout louder than the values beside it.
function RemoveBtn({ onClick, label }) {
  return (
    <button type="button" onClick={onClick} title={label || 'Remove'} aria-label={label || 'Remove'}
      className="w-8 h-8 shrink-0 rounded-lg flex items-center justify-center text-slate-400 hover:bg-rose-50 hover:text-rose-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 transition-colors">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 6h18" /><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M10 11v6" /><path d="M14 11v6" />
      </svg>
    </button>
  )
}

// After an "Add …" button appends a row, scroll the new (last) row of that
// card into view and put the cursor in its name field.
function focusNewRow(btn) {
  var root = btn && btn.closest('.rounded-2xl')
  setTimeout(function () {
    if (!root) return
    var rows = root.querySelectorAll('[data-row]')
    var last = rows[rows.length - 1]
    if (!last) return
    last.scrollIntoView({ behavior: 'smooth', block: 'center' })
    var inp = last.querySelector('input')
    if (inp) { inp.focus({ preventScroll: true }); if (inp.select) inp.select() }
  }, 60)
}

function TierGrid({ cats, children }) {
  var cols = '56px ' + TIERS.map(function () { return '1fr' }).join(' ')
  return (
    <div style={{ display: 'grid', gridTemplateColumns: cols, gap: 5, alignItems: 'center' }}>
      <div />
      {TIER_LABELS.map(function (l, i) {
        return <div key={i} style={{ fontSize: 10, fontWeight: 700, color: TIER_COLORS[i], textAlign: 'center', paddingBottom: 2 }}>{l}</div>
      })}
      {children}
    </div>
  )
}

// ══════════════════════════════════════
//  CATEGORIES & SLOTS EDITOR
// ══════════════════════════════════════

function CategoriesEditor({ config, onSave, saving }) {
  var [cats, setCats] = useState(clone(config.categories || DEFAULT_CATS))
  var [slots, setSlots] = useState(clone(config.slots || DEFAULT_SLOTS))

  useEffect(function () { setCats(clone(config.categories || DEFAULT_CATS)) }, [config.categories])
  useEffect(function () { setSlots(clone(config.slots || DEFAULT_SLOTS)) }, [config.slots])

  function updCat(idx, field, val) { var d = clone(cats); d[idx][field] = val; setCats(d) }
  function addCat() { setCats(cats.concat([{ label: '', color: '#6B5B4E' }])) }
  async function rmCat(idx) {
    if (!(await appConfirm('Delete this category? Saved quotes (date_category), rentals, and season dates reference categories by position. Deleting shifts all later indexes and can mis-map existing data.'))) return
    var d = clone(cats); d.splice(idx, 1); setCats(d)
  }

  function updSlot(idx, val) { var d = clone(slots); d[idx] = val; setSlots(d) }
  function addSlot() { setSlots(slots.concat([''])) }
  async function rmSlot(idx) {
    if (!(await appConfirm('Delete this slot? Rental grids and saved quotes reference slots by column index. Deleting shifts columns and can mis-map rates.'))) return
    var d = clone(slots); d.splice(idx, 1); setSlots(d)
  }

  var catsDirty = JSON.stringify(cats) !== JSON.stringify(config.categories || DEFAULT_CATS)
  var slotsDirty = JSON.stringify(slots) !== JSON.stringify(config.slots || DEFAULT_SLOTS)
  var CARDCLS = 'bg-white rounded-2xl border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden flex flex-col'
  var HEAD = 'text-[10.5px] font-bold uppercase tracking-[0.08em] text-slate-500'
  var NAME_INPUT = 'w-full min-w-0 h-9 px-3 rounded-lg border border-transparent bg-transparent text-[14px] font-semibold text-slate-900 placeholder:text-slate-400 hover:border-slate-200 focus:bg-white focus:border-indigo-400 focus:outline-none focus:ring-4 focus:ring-indigo-500/10'
  var ADD_BTN = 'w-full h-10 rounded-xl border-2 border-dashed border-indigo-200 bg-indigo-50/30 text-indigo-600 text-[13.5px] font-bold hover:bg-indigo-50 hover:border-indigo-300 transition-colors flex items-center justify-center gap-1.5'

  function header(title, count, sub) {
    return (
      <div className="px-4 sm:px-5 py-4 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <h3 className="text-[18px] font-extrabold text-slate-900 leading-tight">{title}</h3>
          <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold tabular-nums">{count}</span>
        </div>
        <p className="mt-0.5 text-[12.5px] font-medium text-slate-500">{sub}</p>
      </div>
    )
  }

  function footer(label, dirty, onClick) {
    return (
      <div className="mt-auto px-4 sm:px-5 py-3 bg-slate-50/70 border-t border-slate-200 flex items-center gap-3">
        <span className={'flex-1 text-[12px] font-semibold ' + (dirty ? 'text-amber-700' : 'text-slate-400')}>
          {dirty ? '● Unsaved changes' : 'All changes saved'}
        </span>
        <Btn label={saving ? 'Saving...' : label} variant="primary" onClick={onClick} disabled={saving || !dirty} />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <p className="flex items-start gap-2 rounded-xl bg-amber-50 border border-amber-200 px-3.5 py-2.5 text-[12.5px] font-medium text-amber-800">
        <span aria-hidden="true">⚠</span>
        <span>Rentals, season dates and saved quotes point to categories and slots by their position (#). Rename freely, but removing one from the middle shifts everything below it.</span>
      </p>

      <div className="grid gap-4 grid-cols-1 lg:grid-cols-2 items-start">
        <div className={CARDCLS}>
          {header('Date Categories', cats.length, 'Pricing tiers by date demand · #1 is the highest')}
          <div className="grid grid-cols-[40px_44px_minmax(0,1fr)_32px] gap-2 items-center px-4 sm:px-5 py-2 bg-slate-50 border-b border-slate-200">
            <span className={HEAD + ' text-center'}>#</span>
            <span className={HEAD + ' text-center'}>Colour</span>
            <span className={HEAD + ' pl-3'}>Name</span>
            <span />
          </div>
          <div className="divide-y divide-slate-100">
            {cats.map(function (c, idx) {
              var col = c.color || '#6B5B4E'
              return (
                <div key={idx} data-row className="grid grid-cols-[40px_44px_minmax(0,1fr)_32px] gap-2 items-center px-4 sm:px-5 py-1.5 hover:bg-slate-50/70 transition-colors">
                  <span className="mx-auto min-w-7 h-6 px-1.5 rounded-md bg-slate-100 text-[12px] font-bold text-slate-600 tabular-nums flex items-center justify-center">{idx + 1}</span>
                  <label className="mx-auto relative w-8 h-8 rounded-lg cursor-pointer ring-1 ring-black/10 shadow-xs hover:ring-2 hover:ring-indigo-300 transition" style={{ background: col }} title="Change colour">
                    <input type="color" value={col} onChange={function (e) { updCat(idx, 'color', e.target.value) }}
                      aria-label={'Colour for ' + (c.label || 'category')} className="absolute inset-0 w-full h-full opacity-0 cursor-pointer" />
                  </label>
                  <div className="flex items-center gap-2 min-w-0">
                    <input value={c.label || ''} onChange={function (e) { updCat(idx, 'label', e.target.value) }} placeholder="Category name" aria-label="Category name" className={NAME_INPUT} />
                    {c.label && (
                      <span className="hidden sm:inline-flex shrink-0 h-6 px-2 items-center rounded-full text-[11px] font-bold text-white max-w-[120px] truncate" style={{ background: col }}>{c.label}</span>
                    )}
                  </div>
                  <div className="flex justify-end">{cats.length > 1 && <RemoveBtn onClick={function () { rmCat(idx) }} label={'Remove ' + (c.label || 'category')} />}</div>
                </div>
              )
            })}
          </div>
          <div className="px-4 sm:px-5 py-3 border-t border-slate-100">
            <button type="button" onClick={function (e) { addCat(); focusNewRow(e.currentTarget) }} className={ADD_BTN}>
              <span className="text-[18px] leading-none">+</span> Add category
            </button>
          </div>
          {footer('Save categories', catsDirty, function () { onSave('categories', cats) })}
        </div>

        <div className={CARDCLS}>
          {header('Time Slots', slots.length, 'Bookable slots · order = column in the rental grids')}
          <div className="grid grid-cols-[40px_minmax(0,1fr)_32px] gap-2 items-center px-4 sm:px-5 py-2 bg-slate-50 border-b border-slate-200">
            <span className={HEAD + ' text-center'}>#</span>
            <span className={HEAD + ' pl-3'}>Slot</span>
            <span />
          </div>
          <div className="divide-y divide-slate-100">
            {slots.map(function (s, idx) {
              return (
                <div key={idx} data-row className="grid grid-cols-[40px_minmax(0,1fr)_32px] gap-2 items-center px-4 sm:px-5 py-1.5 hover:bg-slate-50/70 transition-colors">
                  <span className="mx-auto min-w-7 h-6 px-1.5 rounded-md bg-slate-100 text-[12px] font-bold text-slate-600 tabular-nums flex items-center justify-center">{idx + 1}</span>
                  <input value={s || ''} onChange={function (e) { updSlot(idx, e.target.value) }} placeholder="Slot name" aria-label="Slot name" className={NAME_INPUT} />
                  <div className="flex justify-end">{slots.length > 1 && <RemoveBtn onClick={function () { rmSlot(idx) }} label={'Remove ' + (s || 'slot')} />}</div>
                </div>
              )
            })}
          </div>
          <div className="px-4 sm:px-5 py-3 border-t border-slate-100">
            <button type="button" onClick={function (e) { addSlot(); focusNewRow(e.currentTarget) }} className={ADD_BTN}>
              <span className="text-[18px] leading-none">+</span> Add slot
            </button>
          </div>
          {footer('Save slots', slotsDirty, function () { onSave('slots', slots) })}
        </div>
      </div>
    </div>
  )
}

// ══════════════════════════════════════
//  EVENT TYPES EDITOR
// ══════════════════════════════════════

function EventTypesEditor({ config, onSave, saving }) {
  var [types, setTypes] = useState(clone(config.event_types || []))
  var [q, setQ] = useState('')
  useEffect(function () { setTypes(clone(config.event_types || [])) }, [config.event_types])

  function upd(idx, field, val) { var d = clone(types); d[idx][field] = val; setTypes(d) }
  function addType() { setTypes(types.concat([{ label: '', icon: '', wedding: false, pinned: false }])) }
  function rmType(idx) { var d = clone(types); d.splice(idx, 1); setTypes(d) }
  // Drag-to-reorder by the grip (off while searching: hidden rows would make the drop spot ambiguous).
  var dr = useDragReorder(function (from, to) { setTypes(moveItem(types, from, to)) })

  function toggleCell(on, onClick, label) {
    return (
      <button type="button" role="switch" aria-checked={!!on} aria-label={label} onClick={onClick}
        className={'relative inline-flex w-9 h-5 rounded-full transition-colors ' + (on ? 'bg-indigo-600' : 'bg-slate-300')}>
        <span className={'absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow-sm transition-transform ' + (on ? 'translate-x-4' : '')} />
      </button>
    )
  }
  var COLS = 'grid grid-cols-[52px_minmax(0,1fr)_60px_56px_32px] gap-2 items-center'
  var needle = q.trim().toLowerCase()
  // Rows keep their real index (upd/rmType/drag work on the full list).
  // A row with no label yet stays visible so a just-added one isn't hidden.
  var visible = types.map(function (t, idx) { return { t: t, idx: idx } }).filter(function (r) {
    return !needle || !r.t.label || r.t.label.toLowerCase().indexOf(needle) !== -1
  })
  var HEAD = 'text-[10.5px] font-bold uppercase tracking-[0.08em] text-slate-500'

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden flex flex-col">
      <div className="px-4 sm:px-5 py-4 border-b border-slate-100 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="text-[18px] font-extrabold text-slate-900 leading-tight">Event Types</h3>
              <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold tabular-nums">{types.length}</span>
            </div>
            <p className="mt-0.5 text-[12.5px] font-medium text-slate-500">Wedding turns on wedding-tier pricing · Pinned shows as a quick chip on the quote</p>
          </div>
        </div>
        <div className="relative">
          <svg className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
          <input value={q} onChange={function (e) { setQ(e.target.value) }} placeholder="Search event types..." aria-label="Search event types"
            className="w-full h-9 pl-9 pr-8 rounded-lg border border-slate-200 bg-white text-[16px] sm:text-[13.5px] text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10" />
          {q && (
            <button type="button" onClick={function () { setQ('') }} aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full flex items-center justify-center text-slate-400 hover:bg-slate-100 hover:text-slate-700">×</button>
          )}
        </div>
      </div>

      <div className={COLS + ' px-4 sm:px-5 py-2 bg-slate-50 border-b border-slate-200'}>
        <span className={HEAD + ' text-center'}>#</span>
        <span className={HEAD + ' pl-3'}>Label</span>
        <span className={HEAD + ' text-center'}>Wedding</span>
        <span className={HEAD + ' text-center'}>Pinned</span>
        <span />
      </div>
      <div className="divide-y divide-slate-100">
        {visible.map(function (r) {
          var t = r.t, idx = r.idx
          return (
            <div key={idx} data-row {...dr.rowProps(idx)} className={COLS + ' relative px-4 sm:px-5 py-1 transition-colors ' + (dr.isDragged(idx) ? 'bg-indigo-50/70 opacity-60' : 'hover:bg-slate-50/70')}>
              <DropLine edge={dr.dropEdge(idx)} />
              <span className="flex items-center gap-0.5">
                <DragHandle {...dr.handleProps(idx, !!needle)} label={'Drag to reorder ' + (t.label || 'event type')} title={needle ? 'Clear search to reorder' : 'Drag to reorder'} />
                <span className="w-5 text-center text-[12px] font-bold text-slate-400 tabular-nums">{idx + 1}</span>
              </span>
              <input value={t.label || ''} onChange={function (e) { upd(idx, 'label', e.target.value) }} placeholder="Event name" aria-label="Event name"
                className="w-full min-w-0 h-9 px-3 rounded-lg border border-transparent bg-transparent text-[14px] font-semibold text-slate-900 placeholder:text-slate-400 hover:border-slate-200 focus:bg-white focus:border-indigo-400 focus:outline-none focus:ring-4 focus:ring-indigo-500/10" />
              <div className="flex justify-center">{toggleCell(t.wedding, function () { upd(idx, 'wedding', !t.wedding) }, 'Wedding')}</div>
              <div className="flex justify-center">{toggleCell(t.pinned, function () { upd(idx, 'pinned', !t.pinned) }, 'Pinned')}</div>
              <div className="flex items-center justify-end">
                <RemoveBtn onClick={function () { rmType(idx) }} label={'Remove ' + (t.label || 'event type')} />
              </div>
            </div>
          )
        })}
        {visible.length === 0 && (
          <p className="px-4 py-6 text-center text-[13px] font-medium text-slate-500">No event types match "{q.trim()}".</p>
        )}
      </div>

      <div className="px-4 sm:px-5 py-3 border-t border-slate-100">
        <button type="button" onClick={function (e) { setQ(''); addType(); focusNewRow(e.currentTarget) }}
          className="w-full h-10 rounded-xl border-2 border-dashed border-indigo-200 bg-indigo-50/30 text-indigo-600 text-[13.5px] font-bold hover:bg-indigo-50 hover:border-indigo-300 transition-colors flex items-center justify-center gap-1.5">
          <span className="text-[18px] leading-none">+</span> Add event type
        </button>
      </div>
      <div className="mt-auto px-4 sm:px-5 py-3 bg-slate-50/70 border-t border-slate-200">
        <Btn label={saving ? 'Saving...' : 'Save event types'} variant="primary" onClick={function () { onSave('event_types', types) }} disabled={saving} style={{ width: '100%' }} />
      </div>
    </div>
  )
}

// ══════════════════════════════════════
//  INQUIRY MODES EDITOR
// ══════════════════════════════════════

function InquiryModesEditor({ config, onSave, saving }) {
  var [modes, setModes] = useState(clone(config.inquiry_modes || []))
  useEffect(function () { setModes(clone(config.inquiry_modes || [])) }, [config.inquiry_modes])

  function updMode(idx, val) { var d = clone(modes); d[idx] = val; setModes(d) }
  function addMode() { setModes(modes.concat([''])) }
  function rmMode(idx) { var d = clone(modes); d.splice(idx, 1); setModes(d) }

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden flex flex-col">
      <div className="px-4 sm:px-5 py-4 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <h3 className="text-[18px] font-extrabold text-slate-900 leading-tight">Inquiry Modes</h3>
          <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold tabular-nums">{modes.length}</span>
        </div>
        <p className="mt-0.5 text-[12.5px] font-medium text-slate-500">Shown in the quote form's "Mode of inquiry" dropdown</p>
        <p className="mt-2 flex items-start gap-1.5 rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1.5 text-[12px] font-medium text-amber-800">
          <span aria-hidden="true">⚠</span>
          <span>The number is the code sent to LMS (fis_enq_mode). Removing a mode shifts the codes of every mode below it.</span>
        </p>
      </div>
      <div className="grid grid-cols-[44px_minmax(0,1fr)_32px] gap-2 items-center px-4 sm:px-5 py-2 bg-slate-50 border-b border-slate-200">
        <span className="text-[10.5px] font-bold uppercase tracking-[0.08em] text-slate-500 text-center">Code</span>
        <span className="pl-3 text-[10.5px] font-bold uppercase tracking-[0.08em] text-slate-500">Mode</span>
        <span />
      </div>
      <div className="divide-y divide-slate-100">
        {modes.map(function (m, idx) {
          return (
            <div key={idx} data-row className="grid grid-cols-[44px_minmax(0,1fr)_32px] gap-2 items-center px-4 sm:px-5 py-1 hover:bg-slate-50/70 transition-colors">
              <span className="mx-auto min-w-8 h-6 px-1.5 rounded-md bg-slate-100 text-[12px] font-bold text-slate-600 tabular-nums flex items-center justify-center">{idx}</span>
              <input value={m || ''} onChange={function (e) { updMode(idx, e.target.value) }} placeholder="Mode name" aria-label="Mode name"
                className="w-full min-w-0 h-9 px-3 rounded-lg border border-transparent bg-transparent text-[14px] font-semibold text-slate-900 placeholder:text-slate-400 hover:border-slate-200 focus:bg-white focus:border-indigo-400 focus:outline-none focus:ring-4 focus:ring-indigo-500/10" />
              <div className="flex justify-end">{modes.length > 1 && <RemoveBtn onClick={function () { rmMode(idx) }} label={'Remove ' + (m || 'mode')} />}</div>
            </div>
          )
        })}
      </div>
      <div className="px-4 sm:px-5 py-3 border-t border-slate-100">
        <button type="button" onClick={function (e) { addMode(); focusNewRow(e.currentTarget) }}
          className="w-full h-10 rounded-xl border-2 border-dashed border-indigo-200 bg-indigo-50/30 text-indigo-600 text-[13.5px] font-bold hover:bg-indigo-50 hover:border-indigo-300 transition-colors flex items-center justify-center gap-1.5">
          <span className="text-[18px] leading-none">+</span> Add mode
        </button>
      </div>
      <div className="mt-auto px-4 sm:px-5 py-3 bg-slate-50/70 border-t border-slate-200">
        <Btn label={saving ? 'Saving...' : 'Save inquiry modes'} variant="primary" onClick={function () { onSave('inquiry_modes', modes) }} disabled={saving} style={{ width: '100%' }} />
      </div>
    </div>
  )
}

// ══════════════════════════════════════
//  VENUES EDITOR (parent + sub-venues)
// ══════════════════════════════════════

function VenuesEditor({ config, onSave, saving }) {
  var raw = config.venues || []
  var [draft, setDraft] = useState(clone(raw))
  var [q, setQ] = useState('')
  useEffect(function () { setDraft(clone(config.venues || [])) }, [config.venues])

  function slugify(name) {
    if (!name) return ''
    var s = name.toLowerCase().trim()
    s = s.replace(/^the\s+/, '')
    s = s.replace(/[^a-z0-9]+/g, '_')
    s = s.replace(/^_+|_+$/g, '')
    return s
  }

  function updParent(pIdx, field, val) {
    var d = clone(draft); d[pIdx][field] = val; setDraft(d)
  }
  function updSub(pIdx, sIdx, field, val) {
    var d = clone(draft); d[pIdx].sub_venues[sIdx][field] = val; setDraft(d)
  }
  function addParent() {
    setDraft(draft.concat([{
      id: '', name: '', location: '', lms_venue_id: '', status: 'placeholder',
      decor_mode: null, sub_venues: []
    }]))
  }
  async function rmParent(pIdx) {
    if (!(await appConfirm('Remove parent "' + (draft[pIdx].name || 'unnamed') + '"? Its rate cards will be orphaned.'))) return
    var d = clone(draft); d.splice(pIdx, 1); setDraft(d)
  }
  async function addSub(pIdx) {
    var d = clone(draft)
    if (!Array.isArray(d[pIdx].sub_venues)) d[pIdx].sub_venues = []
    if (d[pIdx].sub_venues.length === 0 && d[pIdx].id) {
      if (!(await appConfirm('Adding a sub-venue converts "' + d[pIdx].name + '" to a grouped parent. Its own rate cards will become orphaned. Continue?'))) return
      d[pIdx].decor_mode = null
    }
    d[pIdx].sub_venues.push({
      id: '', parent_id: d[pIdx].id, name: '', status: 'placeholder', decor_mode: null
    })
    setDraft(d)
  }
  async function rmSub(pIdx, sIdx) {
    if (!(await appConfirm('Remove sub "' + (draft[pIdx].sub_venues[sIdx].name || 'unnamed') + '"? Its rate cards will be orphaned.'))) return
    var d = clone(draft); d[pIdx].sub_venues.splice(sIdx, 1); setDraft(d)
  }

  function handleSave() {
    if (saving) return
    var out = clone(draft)
    var ids = []
    var err = null
    out.forEach(function (p) {
      if (!p.id) p.id = slugify(p.name)
      if (!p.id) { err = 'Parent name missing'; return }
      if (ids.indexOf(p.id) !== -1) { err = 'Duplicate id: ' + p.id; return }
      ids.push(p.id)
      if (!Array.isArray(p.sub_venues)) p.sub_venues = []
      p.sub_venues.forEach(function (s) {
        if (!s.id) s.id = slugify(s.name)
        if (!s.id) { err = 'Sub name missing under ' + p.name; return }
        if (ids.indexOf(s.id) !== -1) { err = 'Duplicate id: ' + s.id; return }
        ids.push(s.id)
        s.parent_id = p.id
      })
    })
    if (err) { window.alert('Cannot save: ' + err); return }
    onSave('venues', out)
  }

  var subTotal = draft.reduce(function (n, p) { return n + ((p.sub_venues || []).length) }, 0)
  // Always-visible light border so it's obvious every cell can be edited;
  // it darkens on hover and turns indigo on focus.
  var CELL = 'w-full min-w-0 h-9 px-2.5 rounded-lg border border-slate-200 bg-white shadow-[0_1px_0_rgba(15,23,42,0.03)] text-[16px] md:text-[13.5px] text-slate-900 placeholder:text-slate-400 placeholder:font-normal hover:border-slate-300 focus:outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10 transition-colors'
  var SEL = 'w-full min-w-0 h-9 pl-2.5 pr-7 rounded-lg border border-slate-200 bg-white text-[16px] md:text-[13px] font-semibold focus:outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10'
  var HEAD = 'text-[10.5px] font-bold uppercase tracking-[0.08em] text-slate-500'
  var MLABEL = 'md:hidden block mb-1 ' + HEAD
  var COLS = 'grid grid-cols-2 md:grid-cols-[minmax(0,2fr)_minmax(0,1.3fr)_88px_minmax(0,1.2fr)_minmax(0,1fr)_72px] gap-x-3 gap-y-2 md:items-center'

  var needle = q.trim().toLowerCase()
  function hit(v) { return !!v && String(v).toLowerCase().indexOf(needle) !== -1 }
  // A parent shows if it (or any of its subs) matches; when only subs match,
  // just those subs show under it. Unnamed rows always show so a newly added
  // one isn't hidden by the search.
  var rowsShown = draft.map(function (p, pIdx) {
    var subs = (p.sub_venues || []).map(function (s, sIdx) { return { s: s, sIdx: sIdx } })
    if (!needle || !p.name) return { p: p, pIdx: pIdx, subs: subs }
    if (hit(p.name) || hit(p.location) || hit(p.id) || hit(p.lms_venue_id)) return { p: p, pIdx: pIdx, subs: subs }
    var subHits = subs.filter(function (r) { return !r.s.name || hit(r.s.name) || hit(r.s.id) })
    return subHits.length ? { p: p, pIdx: pIdx, subs: subHits } : null
  }).filter(Boolean)

  function decorSelect(value, onChange) {
    return (
      <SmartSelect value={value || ''} onChange={function (e) { onChange(e.target.value || null) }} className={SEL + ' text-slate-700'} aria-label="Décor">
        {DECOR_OPTS.map(function (o) { return <option key={o.val} value={o.val}>{o.label}</option> })}
      </SmartSelect>
    )
  }
  function statusSelect(value, onChange) {
    var ph = value === 'placeholder'
    return (
      <div className="relative">
        <span className={'absolute left-2.5 top-1/2 -translate-y-1/2 w-2 h-2 rounded-full pointer-events-none ' + (ph ? 'bg-amber-500' : 'bg-emerald-500')} />
        <SmartSelect value={value || 'live'} onChange={function (e) { onChange(e.target.value) }} aria-label="Status"
          className={SEL + ' pl-6 ' + (ph ? 'text-amber-700 bg-amber-50/60 border-amber-200' : 'text-emerald-700 bg-emerald-50/50 border-emerald-200')}>
          <option value="live">Live</option>
          <option value="placeholder">Placeholder</option>
        </SmartSelect>
      </div>
    )
  }
  function iconBtn(title, onClick, path, danger) {
    return (
      <button type="button" onClick={onClick} title={title} aria-label={title}
        className={'w-8 h-8 shrink-0 rounded-lg flex items-center justify-center text-slate-400 transition-colors ' +
          (danger ? 'hover:bg-rose-50 hover:text-rose-600' : 'hover:bg-indigo-50 hover:text-indigo-600')}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>
      </button>
    )
  }
  var TRASH = 'M3 6h18 M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2 M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6 M10 11v6 M14 11v6'
  var PLUS = 'M12 5v14 M5 12h14'

  // Name box with the venue's id tucked inside it on the right, so a row
  // stays one line tall instead of growing a second line for the id.
  function nameInput(value, id, placeholder, onChange, bold) {
    return (
      <div className="relative">
        <input value={value || ''} onChange={function (e) { onChange(e.target.value) }} placeholder={placeholder} aria-label={placeholder}
          className={CELL + ' pr-28 ' + (bold ? '!font-bold' : 'font-semibold')} />
        <span title={id ? 'id: ' + id : 'id is made from the name on save'}
          className={'absolute right-2 top-1/2 -translate-y-1/2 max-w-[45%] truncate h-5 px-1.5 rounded inline-flex items-center text-[11.5px] font-semibold pointer-events-auto ' +
            (id ? 'bg-slate-100 text-slate-500' : 'bg-amber-50 text-amber-600')}>
          {id || 'new'}
        </span>
      </div>
    )
  }

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
      <div className="px-4 sm:px-5 py-4 flex flex-wrap items-center gap-3 border-b border-slate-100">
        <div className="min-w-0 mr-auto">
          <h3 className="text-[18px] font-extrabold text-slate-900 leading-tight">Venues</h3>
          <p className="mt-0.5 text-[12.5px] font-medium text-slate-500">
            {draft.length} parent venue{draft.length === 1 ? '' : 's'} · {subTotal} sub-venue{subTotal === 1 ? '' : 's'}
          </p>
        </div>
        <div className="relative w-full sm:w-64 order-last sm:order-none">
          <svg className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
          <input value={q} onChange={function (e) { setQ(e.target.value) }} placeholder="Search venues..." aria-label="Search venues"
            className="w-full h-9 pl-9 pr-8 rounded-lg border border-slate-200 bg-white text-[16px] sm:text-[13.5px] text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10" />
          {q && <button type="button" onClick={function () { setQ('') }} aria-label="Clear search" className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full flex items-center justify-center text-slate-400 hover:bg-slate-100 hover:text-slate-700">×</button>}
        </div>
        <button type="button" onClick={function () { setQ(''); addParent() }}
          className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-indigo-600 text-white text-[13px] font-bold shadow-sm hover:bg-indigo-700 transition-colors">
          <span className="text-[16px] leading-none">+</span> Add parent venue
        </button>
      </div>

      {/* Column headings, once, instead of a label over every field */}
      <div className={COLS + ' hidden md:grid px-5 py-2.5 bg-slate-50 border-b border-slate-200'}>
        <span className={HEAD}>Venue</span>
        <span className={HEAD}>Location</span>
        <span className={HEAD}>LMS ID</span>
        <span className={HEAD}>Décor</span>
        <span className={HEAD}>Status</span>
        <span />
      </div>

      {/* Each parent venue is its own card, so one group never runs into the next */}
      <div className="p-3 md:p-4 space-y-3 bg-slate-100/60">
        {rowsShown.map(function (r, gi) {
          var p = r.p, pIdx = r.pIdx
          var hasSubs = Array.isArray(p.sub_venues) && p.sub_venues.length > 0
          return (
            <div key={pIdx} className="relative rounded-xl border border-slate-200 bg-white shadow-[0_1px_2px_rgba(15,23,42,0.05)] overflow-hidden">
              <span aria-hidden="true" className="absolute left-0 top-0 bottom-0 w-1 bg-indigo-500" />
              {/* Parent row */}
              <div className={COLS + ' px-3 md:px-5 py-3'}>
                <div className="col-span-2 md:col-span-1 min-w-0">
                  <span className={MLABEL}>Venue</span>
                  {nameInput(p.name, p.id, 'Venue name', function (v) { updParent(pIdx, 'name', v) }, true)}
                </div>
                <div>
                  <span className={MLABEL}>Location</span>
                  <input value={p.location || ''} onChange={function (e) { updParent(pIdx, 'location', e.target.value) }} placeholder="Add location" aria-label="Location" className={CELL + ' font-medium'} />
                </div>
                <div>
                  <span className={MLABEL}>LMS ID</span>
                  <input value={p.lms_venue_id || ''} onChange={function (e) { updParent(pIdx, 'lms_venue_id', e.target.value) }} placeholder="—" aria-label="LMS venue ID" className={CELL + ' tabular-nums font-medium'} />
                </div>
                {hasSubs ? (
                  <div className="hidden md:flex col-span-2 items-center">
                    <span className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full bg-indigo-50 text-indigo-700 text-[12px] font-bold">
                      {p.sub_venues.length} sub-venues · prices set on each
                    </span>
                  </div>
                ) : (
                  <>
                    <div>
                      <span className={MLABEL}>Décor</span>
                      {decorSelect(p.decor_mode, function (v) { updParent(pIdx, 'decor_mode', v) })}
                    </div>
                    <div>
                      <span className={MLABEL}>Status</span>
                      {statusSelect(p.status, function (v) { updParent(pIdx, 'status', v) })}
                    </div>
                  </>
                )}
                <div className="col-span-2 md:col-span-1 flex items-center justify-end gap-0.5">
                  {!hasSubs && iconBtn('Add sub-venue (makes this a grouped parent)', function () { addSub(pIdx) }, PLUS)}
                  {draft.length > 1 && iconBtn('Remove parent venue', function () { rmParent(pIdx) }, TRASH, true)}
                </div>
              </div>

              {/* Sub-venues sit in the same columns as the parent above */}
              {hasSubs && (
                <div className="pt-1.5 pb-2 bg-slate-50 border-t border-slate-200">
                  {r.subs.map(function (sr, si) {
                    var s = sr.s, sIdx = sr.sIdx
                    var last = si === r.subs.length - 1 && needle
                    return (
                      <div key={sIdx} className={COLS + ' px-3 md:px-5 py-1.5'}>
                        <div className="col-span-2 md:col-span-1 min-w-0 relative pl-6">
                          <span aria-hidden="true" className={'absolute left-2 -top-1.5 w-3 border-l-2 border-slate-300 ' + (last ? 'h-[calc(50%+6px)]' : '-bottom-1.5')} />
                          <span aria-hidden="true" className="absolute left-2 top-1/2 w-3 border-t-2 border-slate-300" />
                          {nameInput(s.name, s.id, 'Sub-venue name', function (v) { updSub(pIdx, sIdx, 'name', v) }, false)}
                        </div>
                        <span className="hidden md:block" />
                        <span className="hidden md:block" />
                        <div>
                          <span className={MLABEL}>Décor</span>
                          {decorSelect(s.decor_mode, function (v) { updSub(pIdx, sIdx, 'decor_mode', v) })}
                        </div>
                        <div>
                          <span className={MLABEL}>Status</span>
                          {statusSelect(s.status, function (v) { updSub(pIdx, sIdx, 'status', v) })}
                        </div>
                        <div className="col-span-2 md:col-span-1 flex items-center justify-end">
                          {iconBtn('Remove sub-venue', function () { rmSub(pIdx, sIdx) }, TRASH, true)}
                        </div>
                      </div>
                    )
                  })}
                  {!needle && (
                    <div className="px-3 md:px-5 py-1 relative">
                      <span aria-hidden="true" className="absolute left-5 md:left-7 -top-1.5 h-[calc(50%+6px)] w-3 border-l-2 border-b-2 border-slate-300 rounded-bl-md" />
                      <button type="button" onClick={function () { addSub(pIdx) }}
                        className="ml-6 inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[12.5px] font-bold text-indigo-600 hover:bg-indigo-50 transition-colors">
                        <span className="text-[15px] leading-none">+</span> Add sub-venue
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
        {rowsShown.length === 0 && (
          <p className="px-5 py-10 text-center text-[13px] font-medium text-slate-500">No venues match "{q.trim()}".</p>
        )}
      </div>

      <div className="px-4 sm:px-5 py-3 bg-slate-50/70 border-t border-slate-200">
        <Btn label={saving ? 'Saving...' : 'Save Venues'} variant="primary" onClick={handleSave} disabled={saving} style={{ width: '100%' }} />
      </div>
    </div>
  )
}

// ══════════════════════════════════════
//  RENTALS EDITOR
// ══════════════════════════════════════

function CollapsibleSection({ title, subtitle, defaultOpen, children }) {
  var [open, setOpen] = useState(!!defaultOpen)
  return (
    <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
      <button type="button" onClick={function () { setOpen(!open) }} aria-expanded={open}
        className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-slate-50/70 transition-colors">
        <div className="min-w-0">
          <p className="text-[14px] font-extrabold text-slate-900">{title}</p>
          {subtitle && <p className="mt-0.5 text-[12px] text-slate-500">{subtitle}</p>}
        </div>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
          className={'shrink-0 text-slate-400 transition-transform ' + (open ? 'rotate-180' : '')}><path d="m6 9 6 6 6-6" /></svg>
      </button>
      {open && <div className="px-4 pb-4 pt-4 bg-slate-50/50 border-t border-slate-100">{children}</div>}
    </div>
  )
}

function RentalsEditor({ config, onSave, saving }) {
  var rentals = config.rentals || {}
  var venues = config.venues || []
  var cats = config.categories || DEFAULT_CATS
  var slots = config.slots || DEFAULT_SLOTS
  var [draft, setDraft] = useState(clone(rentals))
  var [selV, setSelV] = useState('')
  // King's -> Perfect is one flat ₹L offset, shared by every venue and
  // sub-venue. Quote -> Target -> Floor is a chain of two % reductions
  // (Target off Quote, Floor off Target) that's venue-specific — each
  // venue/sub-venue has its own pair, since how much cheaper Target/Floor
  // run compared to Quote varies by venue. Matched to categories by label
  // rather than hardcoded index 0/1 so reordering categories doesn't
  // silently repoint it.
  var [offset, setOffset] = useState(config.rental_perfect_offset != null ? config.rental_perfect_offset : 0)
  // Perfect -> Filler is the same kind of flat ₹L offset as King's -> Perfect,
  // chained one category further: editing Perfect (directly, or because it
  // just got cascaded from King's) autofills Filler as Perfect − this.
  var [offsetPF, setOffsetPF] = useState(config.rental_filler_offset != null ? config.rental_filler_offset : 0)
  // Pushpanjali's own grid is the base; Manaktala's and Exotica's sub-venues
  // are each a flat ₹L subtraction off Pushpanjali's matching cell (every
  // category, tier and slot) — same flat-offset idea, but across venues
  // instead of across categories.
  var [offsetPM, setOffsetPM] = useState(config.rental_pushpanjali_manaktala_offset != null ? config.rental_pushpanjali_manaktala_offset : 0)
  var [offsetPE, setOffsetPE] = useState(config.rental_pushpanjali_exotica_offset != null ? config.rental_pushpanjali_exotica_offset : 0)
  var [tierPct, setTierPct] = useState(clone(config.rental_tier_pct || {}))
  // Lunch-session overrides: the same four flat-₹L cascades, but applied
  // only to the Lunch slot's own column instead of every slot — Lunch
  // pricing doesn't have to track the main (Dinner/Sundowner) cascade.
  var [offsetLunch, setOffsetLunch] = useState(config.rental_perfect_offset_lunch != null ? config.rental_perfect_offset_lunch : 0)
  var [offsetPFLunch, setOffsetPFLunch] = useState(config.rental_filler_offset_lunch != null ? config.rental_filler_offset_lunch : 0)
  var [offsetPMLunch, setOffsetPMLunch] = useState(config.rental_pushpanjali_manaktala_offset_lunch != null ? config.rental_pushpanjali_manaktala_offset_lunch : 0)
  var [offsetPELunch, setOffsetPELunch] = useState(config.rental_pushpanjali_exotica_offset_lunch != null ? config.rental_pushpanjali_exotica_offset_lunch : 0)
  var kingsIdx = 0
  var perfectIdx = 1
  var fillerIdx = 2
  for (var _ci = 0; _ci < cats.length; _ci++) {
    var _lbl = (cats[_ci].label || '').toLowerCase()
    if (_lbl.indexOf('king') !== -1) kingsIdx = _ci
    if (_lbl.indexOf('perfect') !== -1) perfectIdx = _ci
    if (_lbl.indexOf('filler') !== -1) fillerIdx = _ci
  }
  var lunchIdx = -1
  for (var _si0 = 0; _si0 < slots.length; _si0++) {
    if ((slots[_si0] || '').toLowerCase().indexOf('lunch') !== -1) { lunchIdx = _si0; break }
  }
  // Picks the Lunch override for the Lunch slot column, the normal offset
  // everywhere else.
  function offsetForSlot(si, normal, lunch) {
    return (lunchIdx !== -1 && si === lunchIdx) ? lunch : normal
  }

  function getTierPct(vid) {
    var p = tierPct[vid] || {}
    return { target: p.target || 0, floor: p.floor || 0 }
  }

  useEffect(function () { setDraft(clone(config.rentals || {})) }, [config.rentals])
  useEffect(function () { setOffset(config.rental_perfect_offset != null ? config.rental_perfect_offset : 0) }, [config.rental_perfect_offset])
  useEffect(function () { setOffsetPF(config.rental_filler_offset != null ? config.rental_filler_offset : 0) }, [config.rental_filler_offset])
  useEffect(function () { setOffsetPM(config.rental_pushpanjali_manaktala_offset != null ? config.rental_pushpanjali_manaktala_offset : 0) }, [config.rental_pushpanjali_manaktala_offset])
  useEffect(function () { setOffsetPE(config.rental_pushpanjali_exotica_offset != null ? config.rental_pushpanjali_exotica_offset : 0) }, [config.rental_pushpanjali_exotica_offset])
  useEffect(function () { setTierPct(clone(config.rental_tier_pct || {})) }, [config.rental_tier_pct])
  useEffect(function () { setOffsetLunch(config.rental_perfect_offset_lunch != null ? config.rental_perfect_offset_lunch : 0) }, [config.rental_perfect_offset_lunch])
  useEffect(function () { setOffsetPFLunch(config.rental_filler_offset_lunch != null ? config.rental_filler_offset_lunch : 0) }, [config.rental_filler_offset_lunch])
  useEffect(function () { setOffsetPMLunch(config.rental_pushpanjali_manaktala_offset_lunch != null ? config.rental_pushpanjali_manaktala_offset_lunch : 0) }, [config.rental_pushpanjali_manaktala_offset_lunch])
  useEffect(function () { setOffsetPELunch(config.rental_pushpanjali_exotica_offset_lunch != null ? config.rental_pushpanjali_exotica_offset_lunch : 0) }, [config.rental_pushpanjali_exotica_offset_lunch])

  // Group venues by parent; each group holds one or more leaf items
  var groups = venues.map(function (p) {
    var hasSubs = Array.isArray(p.sub_venues) && p.sub_venues.length > 0
    if (hasSubs) {
      return { parent: p.name, items: p.sub_venues.map(function (s) { return { id: s.id, name: s.name, status: s.status } }) }
    }
    return { parent: p.name, items: [{ id: p.id, name: p.name, status: p.status }] }
  })
  var leaves = []
  groups.forEach(function (g) { g.items.forEach(function (it) { leaves.push(it) }) })

  // Matched by parent-venue name (case-insensitive, partial) rather than a
  // hardcoded id so renaming/reordering venues doesn't silently break it.
  var pushLeafId = null
  var manaktalaIds = []
  var exoticaIds = []
  groups.forEach(function (g) {
    var gName = (g.parent || '').toLowerCase()
    if (gName.indexOf('pushpanjali') !== -1 && g.items.length > 0) pushLeafId = g.items[0].id
    if (gName.indexOf('manaktala') !== -1) g.items.forEach(function (it) { manaktalaIds.push(it.id) })
    if (gName.indexOf('exotica') !== -1) g.items.forEach(function (it) { exoticaIds.push(it.id) })
  })

  useEffect(function () {
    if (!selV && leaves.length > 0) {
      var firstLive = null
      for (var i = 0; i < leaves.length; i++) { if (leaves[i].status === 'live') { firstLive = leaves[i]; break } }
      if (firstLive) setSelV(firstLive.id)
    }
  }, [leaves.length])

  function emptyRental() {
    var r = {}
    TIERS.forEach(function (tier) {
      r[tier] = []
      for (var c = 0; c < cats.length; c++) {
        var row = []
        for (var s = 0; s < slots.length; s++) row.push(0)
        r[tier].push(row)
      }
    })
    return r
  }

  function padRental(rd) {
    var d = clone(rd)
    TIERS.forEach(function (tier) {
      if (!d[tier]) d[tier] = []
      while (d[tier].length < cats.length) {
        var row = []
        for (var s = 0; s < slots.length; s++) row.push(0)
        d[tier].push(row)
      }
      d[tier].forEach(function (row, ci) {
        while (row.length < slots.length) row.push(0)
      })
    })
    return d
  }

  // Cascades one slot's just-edited value outward: Quote -> Target -> Floor
  // is a chain (Target off Quote, then Floor off that Target — not off
  // Quote directly), and whichever tiers just changed also cascade along
  // the King's -> Perfect -> Filler flat-₹L chain: editing King's cascades
  // to Perfect (which then cascades on to Filler); editing Perfect directly
  // cascades only to Filler.
  // Mutates vd in place — callers clone first.
  function cascadeSlot(vd, tier, catIdx, slotIdx, offV, offPFV, targetPctV, floorPctV) {
    var touchedTiers = [tier]
    if (tier === 'q' && vd.t[catIdx] && vd.f[catIdx]) {
      var qv = vd.q[catIdx][slotIdx] || 0
      var tv = roundHalf(qv * (1 - targetPctV))
      vd.t[catIdx][slotIdx] = tv
      vd.f[catIdx][slotIdx] = roundHalf(tv * (1 - floorPctV))
      touchedTiers = ['q', 't', 'f']
    } else if (tier === 't' && vd.f[catIdx]) {
      var tv2 = vd.t[catIdx][slotIdx] || 0
      vd.f[catIdx][slotIdx] = roundHalf(tv2 * (1 - floorPctV))
      touchedTiers = ['t', 'f']
    }
    var cascadedToPerfect = false
    if (catIdx === kingsIdx && perfectIdx !== kingsIdx) {
      touchedTiers.forEach(function (tt) {
        if (vd[tt] && vd[tt][kingsIdx] && vd[tt][perfectIdx]) {
          vd[tt][perfectIdx][slotIdx] = roundHalf((vd[tt][kingsIdx][slotIdx] || 0) - offV)
        }
      })
      cascadedToPerfect = true
    }
    if ((catIdx === perfectIdx || cascadedToPerfect) && fillerIdx !== perfectIdx) {
      touchedTiers.forEach(function (tt) {
        if (vd[tt] && vd[tt][perfectIdx] && vd[tt][fillerIdx]) {
          vd[tt][fillerIdx][slotIdx] = roundHalf((vd[tt][perfectIdx][slotIdx] || 0) - offPFV)
        }
      })
    }
  }

  // Re-applies the offsets across an entire venue's grid (every category,
  // every slot) — used both for the "Apply to all venues" bulk action and
  // for live-recomputing the currently open venue the instant an offset
  // field itself changes, rather than only on the next cell edit. The
  // Lunch slot column uses offVLunch/offPFVLunch instead of offV/offPFV.
  function applyOffsetsToVenueData(vd, offV, offPFV, offVLunch, offPFVLunch, targetPctV, floorPctV) {
    var d = clone(vd)
    for (var ci = 0; ci < cats.length; ci++) {
      for (var si = 0; si < slots.length; si++) {
        cascadeSlot(d, 'q', ci, si, offsetForSlot(si, offV, offVLunch), offsetForSlot(si, offPFV, offPFVLunch), targetPctV, floorPctV)
      }
    }
    return d
  }

  // Subtracts a flat ₹L amount from every cell of a grid (all categories and
  // tiers) — the Pushpanjali-as-base mechanic. The Lunch slot column uses
  // offVLunch instead of offV.
  function subtractFlatGrid(vd, offV, offVLunch) {
    var d = {}
    TIERS.forEach(function (tier) {
      d[tier] = (vd[tier] || []).map(function (row) {
        return (row || []).map(function (v, si) { return roundHalf((v || 0) - offsetForSlot(si, offV, offVLunch)) })
      })
    })
    return d
  }

  // Pushes Pushpanjali's current grid (as the base) onto every Manaktala
  // and Exotica sub-venue, each via its own flat ₹L offset (plus its own
  // Lunch-session override).
  function applyPushBaseOffsets(d, offMK, offEX, offMKLunch, offEXLunch) {
    if (!pushLeafId) return d
    var baseGrid = padRental(d[pushLeafId] || emptyRental())
    manaktalaIds.forEach(function (id) { d[id] = subtractFlatGrid(baseGrid, offMK, offMKLunch) })
    exoticaIds.forEach(function (id) { d[id] = subtractFlatGrid(baseGrid, offEX, offEXLunch) })
    return d
  }

  function updateCell(tier, catIdx, slotIdx, val) {
    if (!selV) return
    var d = clone(draft)
    if (!d[selV]) d[selV] = emptyRental()
    d[selV] = padRental(d[selV])
    d[selV][tier][catIdx][slotIdx] = val
    var p = getTierPct(selV)
    cascadeSlot(d[selV], tier, catIdx, slotIdx, offsetForSlot(slotIdx, offset, offsetLunch), offsetForSlot(slotIdx, offsetPF, offsetPFLunch), p.target, p.floor)
    if (selV === pushLeafId) d = applyPushBaseOffsets(d, offsetPM, offsetPE, offsetPMLunch, offsetPELunch)
    setDraft(d)
  }

  // Live-recompute the venue currently on screen the moment an offset
  // field itself changes — editing an offset used to only affect the
  // *next* cell you typed into, leaving already-filled rates stale.
  function updateOffset(val) {
    setOffset(val)
    if (!selV) return
    var p = getTierPct(selV)
    setDraft(function (prev) {
      var d = clone(prev)
      d[selV] = applyOffsetsToVenueData(padRental(d[selV] || emptyRental()), val, offsetPF, offsetLunch, offsetPFLunch, p.target, p.floor)
      if (selV === pushLeafId) d = applyPushBaseOffsets(d, offsetPM, offsetPE, offsetPMLunch, offsetPELunch)
      return d
    })
  }

  function updateOffsetPF(val) {
    setOffsetPF(val)
    if (!selV) return
    var p = getTierPct(selV)
    setDraft(function (prev) {
      var d = clone(prev)
      d[selV] = applyOffsetsToVenueData(padRental(d[selV] || emptyRental()), offset, val, offsetLunch, offsetPFLunch, p.target, p.floor)
      if (selV === pushLeafId) d = applyPushBaseOffsets(d, offsetPM, offsetPE, offsetPMLunch, offsetPELunch)
      return d
    })
  }

  // Pushpanjali-as-base offsets only ever read Pushpanjali's own grid, so
  // they don't need the selected venue to be Pushpanjali to live-recompute.
  function updateOffsetPM(val) {
    setOffsetPM(val)
    setDraft(function (prev) { return applyPushBaseOffsets(clone(prev), val, offsetPE, offsetPMLunch, offsetPELunch) })
  }

  function updateOffsetPE(val) {
    setOffsetPE(val)
    setDraft(function (prev) { return applyPushBaseOffsets(clone(prev), offsetPM, val, offsetPMLunch, offsetPELunch) })
  }

  // Lunch-session override updates mirror the four above, but only ever
  // change what the Lunch slot column computes to.
  function updateOffsetLunch(val) {
    setOffsetLunch(val)
    if (!selV) return
    var p = getTierPct(selV)
    setDraft(function (prev) {
      var d = clone(prev)
      d[selV] = applyOffsetsToVenueData(padRental(d[selV] || emptyRental()), offset, offsetPF, val, offsetPFLunch, p.target, p.floor)
      if (selV === pushLeafId) d = applyPushBaseOffsets(d, offsetPM, offsetPE, offsetPMLunch, offsetPELunch)
      return d
    })
  }

  function updateOffsetPFLunch(val) {
    setOffsetPFLunch(val)
    if (!selV) return
    var p = getTierPct(selV)
    setDraft(function (prev) {
      var d = clone(prev)
      d[selV] = applyOffsetsToVenueData(padRental(d[selV] || emptyRental()), offset, offsetPF, offsetLunch, val, p.target, p.floor)
      if (selV === pushLeafId) d = applyPushBaseOffsets(d, offsetPM, offsetPE, offsetPMLunch, offsetPELunch)
      return d
    })
  }

  function updateOffsetPMLunch(val) {
    setOffsetPMLunch(val)
    setDraft(function (prev) { return applyPushBaseOffsets(clone(prev), offsetPM, offsetPE, val, offsetPELunch) })
  }

  function updateOffsetPELunch(val) {
    setOffsetPELunch(val)
    setDraft(function (prev) { return applyPushBaseOffsets(clone(prev), offsetPM, offsetPE, offsetPMLunch, val) })
  }

  function updateVenueTierPct(field, val) {
    if (!selV) return
    var next = clone(tierPct)
    if (!next[selV]) next[selV] = { target: 0, floor: 0 }
    next[selV][field] = val
    setTierPct(next)
    var p = { target: next[selV].target || 0, floor: next[selV].floor || 0 }
    setDraft(function (prev) {
      var d = clone(prev)
      d[selV] = applyOffsetsToVenueData(padRental(d[selV] || emptyRental()), offset, offsetPF, offsetLunch, offsetPFLunch, p.target, p.floor)
      if (selV === pushLeafId) d = applyPushBaseOffsets(d, offsetPM, offsetPE, offsetPMLunch, offsetPELunch)
      return d
    })
  }

  async function applyToAllVenues() {
    if (!(await appConfirm('Recalculate every venue and sub-venue’s Target/Floor (Perfect from King’s, Filler from Perfect, and Manaktala/Exotica from Pushpanjali) using each one’s own % offsets and the shared flat offsets — including the Lunch-session overrides for the Lunch slot? This overwrites whatever is already in those cells.'))) return
    var d = clone(draft)
    leaves.forEach(function (lf) {
      var p = getTierPct(lf.id)
      d[lf.id] = applyOffsetsToVenueData(padRental(d[lf.id] || emptyRental()), offset, offsetPF, offsetLunch, offsetPFLunch, p.target, p.floor)
    })
    d = applyPushBaseOffsets(d, offsetPM, offsetPE, offsetPMLunch, offsetPELunch)
    setDraft(d)
  }

  var vd = padRental(draft[selV] || emptyRental())
  var selLeaf = leaves.find(function (lf) { return lf.id === selV })
  var selPct = getTierPct(selV)
  var selGroup = groups.find(function (g) { return g.items.some(function (it) { return it.id === selV }) })
  // Where this venue's numbers get auto-filled from, so nobody edits a grid
  // that the next Pushpanjali change will overwrite.
  var autoFrom = null
  if (selV && pushLeafId && selV !== pushLeafId) {
    if (manaktalaIds.indexOf(selV) !== -1) autoFrom = { off: offsetPM, name: 'Manaktala' }
    if (exoticaIds.indexOf(selV) !== -1) autoFrom = { off: offsetPE, name: 'Exotica' }
  }

  var SUB = 'text-[12px] text-slate-500 leading-snug'
  function offsetTile(title, desc, value, onChange, key) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-3.5 flex flex-col gap-3">
        <div className="min-w-0">
          <p className="text-[13.5px] font-bold text-slate-900">{title}</p>
          {desc && <p className={SUB + ' mt-0.5'}>{desc}</p>}
        </div>
        <div className="mt-auto flex items-center gap-2">
          <div className="relative w-28">
            <Num value={value} onChange={onChange} />
            <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] font-bold text-slate-400 pointer-events-none">₹L</span>
          </div>
          <button type="button" onClick={function () { onSave(key, value) }} disabled={saving}
            className="h-9 px-3.5 rounded-lg border border-slate-200 bg-white text-[12.5px] font-bold text-slate-700 hover:bg-slate-50 hover:border-slate-300 disabled:opacity-50 transition-colors">
            Save
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
      <div className="px-4 sm:px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-[18px] font-extrabold text-slate-900 leading-tight">Rental Rates</h3>
          <p className="mt-0.5 text-[12.5px] font-medium text-slate-500">All amounts in ₹ lakh · pick a venue, then fill its grid</p>
        </div>
        <button type="button" onClick={applyToAllVenues} disabled={saving}
          className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg border border-slate-200 bg-white text-[13px] font-bold text-slate-700 hover:bg-slate-50 hover:border-slate-300 disabled:opacity-50 transition-colors">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" /></svg>
          Apply all offsets to all venues
        </button>
      </div>

      <div className="p-4 sm:p-5 space-y-5">
        {/* Venue picker, grouped by parent */}
        <div className="flex flex-wrap gap-2.5">
          {groups.map(function (g, gi) {
            return (
              <div key={gi} className="rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 pt-2 pb-2.5">
                <p className="px-0.5 mb-1.5 text-[10.5px] font-bold uppercase tracking-[0.08em] text-slate-500">{g.parent}</p>
                <div className="flex flex-wrap gap-1.5">
                  {g.items.map(function (it) {
                    var on = selV === it.id
                    var isPh = it.status === 'placeholder'
                    return (
                      <button key={it.id} type="button" onClick={function () { setSelV(it.id) }}
                        className={'h-8 px-3 rounded-lg text-[13px] font-bold transition-colors ' +
                          (on ? 'bg-indigo-600 text-white shadow-sm'
                            : isPh ? 'bg-white text-slate-400 border border-dashed border-slate-300 hover:text-slate-600'
                              : 'bg-white text-slate-700 border border-slate-200 hover:border-indigo-300 hover:text-indigo-700')}>
                        {it.name}{isPh && <span className="ml-1 font-semibold text-[11px]">· placeholder</span>}
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>

        {selLeaf && (
          <div className="rounded-2xl border border-indigo-100 bg-gradient-to-b from-indigo-50/60 to-white">
            {/* Selected venue: name, where it auto-fills from, its own % */}
            <div className="px-4 py-3.5 flex flex-wrap items-end justify-between gap-4 border-b border-indigo-100/70">
              <div className="min-w-0">
                <p className="text-[11px] font-bold uppercase tracking-[0.08em] text-indigo-500">{selGroup && selGroup.parent !== selLeaf.name ? selGroup.parent : 'Venue'}</p>
                <h4 className="text-[20px] font-extrabold text-slate-900 leading-tight">{selLeaf.name}</h4>
                {autoFrom ? (
                  <p className="mt-1 inline-flex items-center gap-1.5 text-[12px] font-semibold text-amber-700 bg-amber-50 ring-1 ring-amber-200 rounded-md px-2 py-0.5">
                    Auto-filled from Pushpanjali − {autoFrom.off} ₹L. Edits here are overwritten when Pushpanjali changes.
                  </p>
                ) : selV === pushLeafId ? (
                  <p className="mt-1 text-[12px] font-medium text-slate-500">Base grid: Manaktala and Exotica sub-venues fill from this.</p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <p className="mb-1 text-[11px] font-bold text-slate-600" title="Filling any Quote cell autofills that row's Target">Quote → Target</p>
                  <div className="relative w-24">
                    <Num value={Math.round(selPct.target * 10000) / 100} onChange={function (v) { updateVenueTierPct('target', v / 100) }} />
                    <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[12px] font-bold text-slate-400 pointer-events-none">%</span>
                  </div>
                </div>
                <div>
                  <p className="mb-1 text-[11px] font-bold text-slate-600" title="Floor is worked out off the Target just computed">Target → Floor</p>
                  <div className="relative w-24">
                    <Num value={Math.round(selPct.floor * 10000) / 100} onChange={function (v) { updateVenueTierPct('floor', v / 100) }} />
                    <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[12px] font-bold text-slate-400 pointer-events-none">%</span>
                  </div>
                </div>
                <button type="button" onClick={function () { onSave('rental_tier_pct', tierPct) }} disabled={saving}
                  className="h-9 px-3.5 rounded-lg border border-indigo-200 bg-white text-[12.5px] font-bold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50 transition-colors">
                  Save %
                </button>
              </div>
            </div>

            {/* Rate grid: one card per category, side by side on wide screens */}
            <div className="p-4 grid gap-3 grid-cols-1 lg:grid-cols-3">
              {cats.map(function (cat, catIdx) {
                var cols = '64px repeat(' + slots.length + ', minmax(0,1fr))'
                return (
                  <div key={catIdx} className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                    <div className="px-3.5 py-2.5 flex items-center gap-2 border-b border-slate-100">
                      <span className="w-2.5 h-2.5 rounded-full" style={{ background: cat.color || C.muted }} />
                      <span className="text-[14px] font-extrabold text-slate-900">{cat.label}</span>
                    </div>
                    <div className="p-3" style={{ display: 'grid', gridTemplateColumns: cols, gap: 6, alignItems: 'center' }}>
                      <span />
                      {slots.map(function (s, si) {
                        return <span key={si} className="text-center text-[11px] font-bold text-slate-500 truncate">{s}</span>
                      })}
                      {TIERS.map(function (tier, ti) {
                        return (
                          <React.Fragment key={tier}>
                            <span className="text-[12px] font-bold" style={{ color: TIER_COLORS[ti] }}>{TIER_LABELS[ti]}</span>
                            {slots.map(function (s, si) {
                              return <Num key={si} value={vd[tier][catIdx] ? vd[tier][catIdx][si] : 0} onChange={function (v) { updateCell(tier, catIdx, si, v) }} />
                            })}
                          </React.Fragment>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        <CollapsibleSection title="Cascade offsets" subtitle="King's → Perfect → Filler, and Pushpanjali as the base for Manaktala / Exotica. Shared by every venue." defaultOpen={false}>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {offsetTile("King's → Perfect", "Filling a King's cell autofills Perfect as King's − this.", offset, updateOffset, 'rental_perfect_offset')}
            {offsetTile('Perfect → Filler', 'Filling a Perfect cell autofills Filler as Perfect − this.', offsetPF, updateOffsetPF, 'rental_filler_offset')}
            {offsetTile('Pushpanjali → Manaktala', 'Every Manaktala sub-venue = Pushpanjali − this.', offsetPM, updateOffsetPM, 'rental_pushpanjali_manaktala_offset')}
            {offsetTile('Pushpanjali → Exotica', 'Every Exotica sub-venue = Pushpanjali − this.', offsetPE, updateOffsetPE, 'rental_pushpanjali_exotica_offset')}
          </div>
          {!pushLeafId && (
            <p className="mt-3 text-[12px] font-semibold text-rose-600">No venue matching "Pushpanjali" found — the Pushpanjali offsets won't autofill until one exists.</p>
          )}
        </CollapsibleSection>

        <CollapsibleSection title="Lunch session overrides" subtitle="Same four offsets, applied only to the Lunch column. Leave at 0 to use the main offsets." defaultOpen={false}>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {offsetTile("King's → Perfect", null, offsetLunch, updateOffsetLunch, 'rental_perfect_offset_lunch')}
            {offsetTile('Perfect → Filler', null, offsetPFLunch, updateOffsetPFLunch, 'rental_filler_offset_lunch')}
            {offsetTile('Pushpanjali → Manaktala', null, offsetPMLunch, updateOffsetPMLunch, 'rental_pushpanjali_manaktala_offset_lunch')}
            {offsetTile('Pushpanjali → Exotica', null, offsetPELunch, updateOffsetPELunch, 'rental_pushpanjali_exotica_offset_lunch')}
          </div>
          {lunchIdx === -1 && (
            <p className="mt-3 text-[12px] font-semibold text-rose-600">No slot named "Lunch" found — these overrides won't apply until one exists.</p>
          )}
        </CollapsibleSection>
      </div>

      <div className="px-4 sm:px-5 py-3 bg-slate-50/70 border-t border-slate-200">
        <Btn label={saving ? 'Saving...' : 'Save Rentals'} variant="primary" onClick={function () { onSave('rentals', draft) }} disabled={saving} style={{ width: '100%' }} />
      </div>
    </div>
  )
}

// ══════════════════════════════════════
//  DJ EDITOR
// ══════════════════════════════════════

function DJEditor({ config, onSave, saving }) {
  var cats = config.categories || DEFAULT_CATS
  var venues = config.venues || []

  // DJ is per-parent (shared across sub-venues under each parent)
  var DJ_SECTIONS = venues.map(function (p) { return { key: p.id, label: p.name, status: p.status } })

  var [subTab, setSubTab] = useState(0)
  var sec = DJ_SECTIONS[subTab] || DJ_SECTIONS[0] || { key: '', label: '', status: 'placeholder' }
  var [draft, setDraft] = useState({ labels: [], q: [], t: [], f: [] })

  useEffect(function () {
    if (subTab >= DJ_SECTIONS.length && DJ_SECTIONS.length > 0) setSubTab(0)
  }, [DJ_SECTIONS.length])

  useEffect(function () {
    var s = DJ_SECTIONS[subTab] || DJ_SECTIONS[0]
    if (!s || !s.key) return
    var d = clone((config.dj || {})[s.key] || { labels: ['Std DJ - No LED', 'DJ + LED'], q: [], t: [], f: [] })
    if (d.labels && d.labels.length > 0) {
      TIERS.forEach(function (tier) {
        if (!Array.isArray(d[tier])) d[tier] = []
      })
      var clean = {}
      TIERS.forEach(function (tier) { clean[tier] = [] })
      d.labels.forEach(function (_, optIdx) {
        TIERS.forEach(function (tier) {
          var existing = Array.isArray(d[tier][optIdx]) ? d[tier][optIdx] : []
          while (existing.length < cats.length) existing.push(0)
          clean[tier].push(existing)
        })
      })
      TIERS.forEach(function (tier) { d[tier] = clean[tier] })
    }
    setDraft(d)
  }, [subTab, config])

  function updateLabel(idx, val) { var d = clone(draft); d.labels[idx] = val; setDraft(d) }
  function updateTiered(tier, optIdx, catIdx, val) { var d = clone(draft); d[tier][optIdx][catIdx] = val; setDraft(d) }

  function addOption() {
    var d = clone(draft)
    if (!d.labels) d.labels = []
    d.labels.push('New Option')
    TIERS.forEach(function (tier) {
      var row = []
      for (var c = 0; c < cats.length; c++) row.push(0)
      d[tier].push(row)
    })
    setDraft(d)
  }

  function rmOption(idx) {
    var d = clone(draft)
    d.labels.splice(idx, 1)
    TIERS.forEach(function (tier) { d[tier].splice(idx, 1) })
    setDraft(d)
  }

  function saveDj() {
    if (!sec.key) return
    var merged = Object.assign({}, config.dj || {})
    merged[sec.key] = draft
    onSave('dj', merged)
  }
  var labels = draft.labels || []

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
      <div className="px-4 sm:px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-[18px] font-extrabold text-slate-900 leading-tight">DJ Rates</h3>
          <p className="mt-0.5 text-[12.5px] font-medium text-slate-500">All amounts in ₹ lakh · one set per venue, shared by its sub-venues</p>
        </div>
        <div className="inline-flex flex-wrap gap-1 p-1 rounded-xl bg-slate-100">
          {DJ_SECTIONS.map(function (s, idx) {
            var on = subTab === idx
            var isPh = s.status === 'placeholder'
            return (
              <button key={idx} type="button" onClick={function () { setSubTab(idx) }}
                className={'h-8 px-3.5 rounded-lg text-[13px] font-bold transition-colors ' +
                  (on ? 'bg-white text-indigo-700 shadow-sm' : isPh ? 'text-slate-400 hover:text-slate-600' : 'text-slate-600 hover:text-slate-900')}>
                {s.label}{isPh && <span className="ml-1 text-[11px] font-semibold">· placeholder</span>}
              </button>
            )
          })}
        </div>
      </div>

      <div className="p-4 sm:p-5 grid gap-4 grid-cols-1 lg:grid-cols-2">
        {labels.map(function (optLabel, optIdx) {
          return (
            <div key={optIdx} data-row className="rounded-xl border border-slate-200 bg-white overflow-hidden">
              <div className="px-3 py-2.5 flex items-center gap-2 bg-slate-50/70 border-b border-slate-100">
                <span className="w-7 h-7 shrink-0 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18V5l12-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="16" r="3" /></svg>
                </span>
                <input value={optLabel || ''} onChange={function (e) { updateLabel(optIdx, e.target.value) }} placeholder="Option name" aria-label="DJ option name"
                  className="flex-1 min-w-0 h-9 px-2.5 rounded-lg border border-slate-200 bg-white text-[16px] sm:text-[14px] font-bold text-slate-900 placeholder:text-slate-400 hover:border-slate-300 focus:outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10" />
                {labels.length > 1 && <RemoveBtn onClick={function () { rmOption(optIdx) }} label="Remove DJ option" />}
              </div>
              <div className="p-3" style={{ display: 'grid', gridTemplateColumns: '112px repeat(3, minmax(0,1fr))', gap: 6, alignItems: 'center' }}>
                <span />
                {TIER_LABELS.map(function (l, i) {
                  return <span key={i} className="text-center text-[11.5px] font-bold" style={{ color: TIER_COLORS[i] }}>{l}</span>
                })}
                {cats.map(function (cat, catIdx) {
                  return (
                    <React.Fragment key={catIdx}>
                      <span className="flex items-center gap-1.5 min-w-0">
                        <span className="w-2 h-2 shrink-0 rounded-full" style={{ background: cat.color || C.muted }} />
                        <span className="text-[12.5px] font-bold text-slate-700 truncate" title={cat.label}>{cat.label}</span>
                      </span>
                      {TIERS.map(function (tier) {
                        return <Num key={tier} value={(draft[tier][optIdx] || [])[catIdx] || 0} onChange={function (v) { updateTiered(tier, optIdx, catIdx, v) }} />
                      })}
                    </React.Fragment>
                  )
                })}
              </div>
            </div>
          )
        })}
        <button type="button" onClick={function (e) { addOption(); focusNewRow(e.currentTarget) }}
          className="lg:col-span-2 h-11 rounded-xl border-2 border-dashed border-indigo-200 bg-indigo-50/30 text-indigo-600 text-[13.5px] font-bold hover:bg-indigo-50 hover:border-indigo-300 transition-colors flex items-center justify-center gap-1.5">
          <span className="text-[18px] leading-none">+</span> Add DJ option
        </button>
      </div>

      <div className="px-4 sm:px-5 py-3 bg-slate-50/70 border-t border-slate-200">
        <Btn label={saving ? 'Saving...' : 'Save ' + sec.label + ' DJ'} variant="primary" onClick={saveDj} disabled={saving} style={{ width: '100%' }} />
      </div>
    </div>
  )
}

// ══════════════════════════════════════
//  TTD EDITOR
// ══════════════════════════════════════

function TTDEditor({ config, onSave, saving }) {
  var DEFAULT_TTD = { labels: ['12+ months', '6 months', '3 months', '2 months'], discounts: [0, 0.15, 0.20, 0.375] }
  var [subTab, setSubTab] = useState(0)
  var key = subTab === 0 ? 'ttd' : 'ttd_restro'
  var raw = config[key] || DEFAULT_TTD
  var [draft, setDraft] = useState(clone(raw))
  useEffect(function () { setDraft(clone(config[key] || DEFAULT_TTD)) }, [config[key], subTab])

  function updateLabel(idx, val) { var d = clone(draft); d.labels[idx] = val; setDraft(d) }
  function updateDiscount(idx, pctVal) { var d = clone(draft); d.discounts[idx] = pctVal / 100; setDraft(d) }

  function addTier() {
    var d = clone(draft)
    d.labels.push('New Tier')
    d.discounts.push(0)
    setDraft(d)
  }

  function rmTier(idx) {
    var d = clone(draft)
    d.labels.splice(idx, 1)
    d.discounts.splice(idx, 1)
    setDraft(d)
  }

  var tabs = [{ k: 'ttd', l: 'Default' }, { k: 'ttd_restro', l: 'Restro' }]

  var tierLabels = draft.labels || []
  var COLS = 'grid grid-cols-[28px_minmax(0,1fr)_104px_32px] md:grid-cols-[28px_minmax(0,1fr)_120px_32px] gap-2.5 items-center'

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
      <div className="px-4 sm:px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-[18px] font-extrabold text-slate-900 leading-tight">Time-to-Date Discounts</h3>
          <p className="mt-0.5 text-[12.5px] font-medium text-slate-500">
            Discount on rental only · {subTab === 0 ? 'all non-Restro venues' : 'Restro venues only'}
          </p>
        </div>
        <div className="inline-flex gap-1 p-1 rounded-xl bg-slate-100">
          {tabs.map(function (t, i) {
            var on = subTab === i
            return (
              <button key={t.k} type="button" onClick={function () { setSubTab(i) }}
                className={'h-8 px-4 rounded-lg text-[13px] font-bold transition-colors ' +
                  (on ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600 hover:text-slate-900')}>
                {t.l}
              </button>
            )
          })}
        </div>
      </div>

      <div className="p-4 sm:p-5">
        <div className={COLS + ' px-3 pb-2 text-[11px] font-bold uppercase tracking-wide text-slate-400'}>
          <span>#</span>
          <span>Booking window</span>
          <span className="text-center">Discount</span>
          <span />
        </div>

        <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 overflow-hidden">
          {tierLabels.map(function (label, idx) {
            var pct = Math.round((draft.discounts[idx] || 0) * 10000) / 100
            return (
              <div key={idx} data-row className={COLS + ' px-3 py-2.5 bg-white hover:bg-slate-50/60 transition-colors'}>
                <span className="w-7 h-7 rounded-lg bg-slate-100 text-slate-500 text-[12px] font-bold flex items-center justify-center">{idx + 1}</span>
                <input value={label || ''} onChange={function (e) { updateLabel(idx, e.target.value) }} placeholder="e.g. 3 months" aria-label="Tier name"
                  className="w-full min-w-0 h-9 px-2.5 rounded-lg border border-slate-200 bg-white text-[16px] sm:text-[14px] font-semibold text-slate-900 placeholder:text-slate-400 hover:border-slate-300 focus:outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10" />
                <div className={'flex items-center h-9 rounded-lg border bg-white focus-within:border-indigo-400 focus-within:ring-4 focus-within:ring-indigo-500/10 ' + (pct > 0 ? 'border-rose-200' : 'border-emerald-200')}>
                  <input type="number" inputMode="decimal" step="0.5" value={pct} aria-label="Discount percent"
                    onInput={function (e) { updateDiscount(idx, +e.target.value || 0) }}
                    className={'w-full min-w-0 h-full pl-2 bg-transparent text-center text-[16px] sm:text-[14px] font-extrabold tabular-nums focus:outline-none ' + (pct > 0 ? 'text-rose-600' : 'text-emerald-600')} />
                  <span className="pr-2.5 text-[13px] font-bold text-slate-400">%</span>
                </div>
                {tierLabels.length > 1 ? <RemoveBtn onClick={function () { rmTier(idx) }} label="Remove tier" /> : <span />}
              </div>
            )
          })}
        </div>

        <button type="button" onClick={function (e) { addTier(); focusNewRow(e.currentTarget) }}
          className="mt-3 w-full h-11 rounded-xl border-2 border-dashed border-indigo-200 bg-indigo-50/30 text-indigo-600 text-[13.5px] font-bold hover:bg-indigo-50 hover:border-indigo-300 transition-colors flex items-center justify-center gap-1.5">
          <span className="text-[18px] leading-none">+</span> Add TTD tier
        </button>
      </div>

      <div className="px-4 sm:px-5 py-3 bg-slate-50/70 border-t border-slate-200">
        <Btn label={saving ? 'Saving...' : 'Save ' + (subTab === 0 ? 'Default' : 'Restro') + ' TTD'} variant="primary" onClick={function () { onSave(key, draft) }} disabled={saving} style={{ width: '100%' }} />
      </div>
    </div>
  )
}

// ══════════════════════════════════════
//  MENU EDITOR
// ══════════════════════════════════════

function MenuEditor({ config, onSave, saving }) {
  var MENU_DEFAULTS = { labels: ['Magnum', 'Double Magnum', 'Multi Cuisine', 'Luxury'], base_rate: [1250, 1350, 0, 0], nv_upgrade: 300, flat_add: [0, 0, 0, 3], max_pax: [250, 300, 0, 0], is_sliding: [false, false, true, true], restro_only: [false, false, false, false], also_available_on: [[], [], [], []] }

  function normalizeMenu(m) {
    var out = clone(m || MENU_DEFAULTS)
    var n = (out.labels || []).length
    if (!Array.isArray(out.restro_only)) out.restro_only = []
    if (!Array.isArray(out.also_available_on)) out.also_available_on = []
    while (out.restro_only.length < n) out.restro_only.push(false)
    while (out.also_available_on.length < n) out.also_available_on.push([])
    return out
  }

  var nonRestroParents = ((config.venues || []).filter(function (p) { return p.id !== 'restro' }).map(function (p) { return { id: p.id, name: p.name } }))

  var [variant, setVariant] = useState('qc')
  var [menuQc, setMenuQc] = useState(normalizeMenu(config.menu))
  var [menuLms, setMenuLms] = useState(normalizeMenu(config.menu_lms || config.menu))
  var menu = variant === 'qc' ? menuQc : menuLms
  var setMenu = variant === 'qc' ? setMenuQc : setMenuLms
  var variantKey = variant === 'qc' ? 'menu' : 'menu_lms'
  var variantLabel = variant === 'qc' ? 'Quote Calc' : 'LMS Push'

  useEffect(function () { setMenuQc(normalizeMenu(config.menu)) }, [config.menu])
  useEffect(function () { setMenuLms(normalizeMenu(config.menu_lms || config.menu)) }, [config.menu_lms, config.menu])

  async function copyFromQc() {
    if (await appConfirm('Copy all menu structure and rates from Quote Calc? Overwrites current LMS Push values (unsaved).')) {
      setMenuLms(clone(menuQc))
    }
  }

  function updArr(field, idx, val) { var d = clone(menu); d[field][idx] = val; setMenu(d) }

  function addMenu() {
    var d = clone(menu)
    d.labels.push('New Menu')
    d.base_rate.push(0)
    d.flat_add.push(0)
    d.max_pax.push(0)
    d.is_sliding.push(false)
    d.restro_only.push(false)
    d.also_available_on.push([])
    setMenu(d)
  }

  function rmMenu(idx) {
    var d = clone(menu)
    d.labels.splice(idx, 1)
    d.base_rate.splice(idx, 1)
    d.flat_add.splice(idx, 1)
    d.max_pax.splice(idx, 1)
    d.is_sliding.splice(idx, 1)
    d.restro_only.splice(idx, 1)
    d.also_available_on.splice(idx, 1)
    setMenu(d)
  }

  function toggleRestroOnly(idx) {
    var d = clone(menu)
    d.restro_only[idx] = !d.restro_only[idx]
    if (!d.restro_only[idx]) d.also_available_on[idx] = []
    setMenu(d)
  }

  function toggleOverride(idx, parentId) {
    var d = clone(menu)
    var arr = (d.also_available_on[idx] || []).slice()
    var i = arr.indexOf(parentId)
    if (i >= 0) arr.splice(i, 1); else arr.push(parentId)
    d.also_available_on[idx] = arr
    setMenu(d)
  }

  var menuLabels = menu.labels || []
  var COLS = 'grid grid-cols-2 md:grid-cols-[28px_minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_128px_32px] gap-x-3 gap-y-2 md:items-center'
  var MOBILE_LBL = 'md:hidden text-[11px] font-bold uppercase tracking-wide text-slate-400 mb-1'

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
      <div className="px-4 sm:px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-[18px] font-extrabold text-slate-900 leading-tight">Menu Rates</h3>
          <p className="mt-0.5 text-[12.5px] font-medium text-slate-500">
            {variant === 'qc' ? 'Rates used by the Quote Calculator' : 'Rates pushed to LMS'} · ₹ per head unless noted
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {variant === 'lms' && (
            <button type="button" onClick={copyFromQc} title="Copy structure + rates from Quote Calc"
              className="h-9 px-3 rounded-lg border border-indigo-200 bg-indigo-50 text-indigo-700 text-[12.5px] font-bold hover:bg-indigo-100 transition-colors">
              Copy from Quote Calc
            </button>
          )}
          <div className="inline-flex gap-1 p-1 rounded-xl bg-slate-100">
            {[{ k: 'qc', l: 'Quote Calc' }, { k: 'lms', l: 'LMS Push' }].map(function (t) {
              var on = variant === t.k
              return (
                <button key={t.k} type="button" onClick={function () { setVariant(t.k) }}
                  className={'h-8 px-4 rounded-lg text-[13px] font-bold transition-colors ' +
                    (on ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-600 hover:text-slate-900')}>
                  {t.l}
                </button>
              )
            })}
          </div>
        </div>
      </div>

      <div className="p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-100 bg-gradient-to-r from-rose-50 to-white px-4 py-3">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-lg bg-white border border-rose-200 flex items-center justify-center" aria-hidden="true">
              <span className="w-3.5 h-3.5 border-2 border-rose-600 rounded-[3px] flex items-center justify-center"><span className="w-1.5 h-1.5 rounded-full bg-rose-600" /></span>
            </span>
            <div>
              <div className="text-[13.5px] font-bold text-slate-900">Non-veg upgrade</div>
              <div className="text-[12px] font-medium text-slate-500">Added per head on top of any menu</div>
            </div>
          </div>
          <div className="w-36 flex items-center gap-1.5 rounded-lg border border-rose-200 bg-white pl-3 pr-1 py-1 [&_input]:!bg-white [&_input]:!border-transparent">
            <span className="text-[13px] font-bold text-rose-500">₹</span>
            <Num value={menu.nv_upgrade} onChange={function (v) { var d = clone(menu); d.nv_upgrade = v; setMenu(d) }} />
          </div>
        </div>

        <div className={COLS + ' hidden md:grid px-3 pb-2 text-[11px] font-bold uppercase tracking-wide text-slate-400'}>
          <span>#</span>
          <span>Menu</span>
          <span className="text-center">Base rate ₹/hd</span>
          <span className="text-center">Flat add ₹L</span>
          <span className="text-center">Max pax</span>
          <span className="text-center">Restro only</span>
          <span />
        </div>

        <div className="rounded-xl border border-slate-200 divide-y divide-slate-100 overflow-hidden">
          {menuLabels.map(function (label, idx) {
            var ro = !!menu.restro_only[idx]
            return (
              <div key={idx} data-row className="px-3 py-3 bg-white hover:bg-slate-50/60 transition-colors">
                <div className={COLS}>
                  <span className="hidden md:flex w-7 h-7 rounded-lg bg-slate-100 text-slate-500 text-[12px] font-bold items-center justify-center">{idx + 1}</span>
                  <div className="col-span-2 md:col-span-1 flex items-center gap-2 min-w-0">
                    <input value={label || ''} onChange={function (e) { updArr('labels', idx, e.target.value) }} placeholder="Menu name" aria-label="Menu name"
                      className="w-full min-w-0 h-9 px-2.5 rounded-lg border border-slate-200 bg-white text-[16px] sm:text-[14px] font-bold text-slate-900 placeholder:text-slate-400 hover:border-slate-300 focus:outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10" />
                    <span className="md:hidden">{menuLabels.length > 1 && <RemoveBtn onClick={function () { rmMenu(idx) }} label="Remove menu" />}</span>
                  </div>
                  <div><div className={MOBILE_LBL}>Base rate ₹/hd</div><Num value={menu.base_rate[idx]} onChange={function (v) { updArr('base_rate', idx, v) }} /></div>
                  <div><div className={MOBILE_LBL}>Flat add ₹L</div><Num value={menu.flat_add[idx]} onChange={function (v) { updArr('flat_add', idx, v) }} /></div>
                  <div>
                    <div className={MOBILE_LBL}>Max pax</div>
                    <Num value={menu.max_pax[idx]} onChange={function (v) { updArr('max_pax', idx, v) }} />
                    {!(menu.max_pax[idx] > 0) && <div className="mt-0.5 text-center text-[10.5px] font-semibold text-slate-400">no limit</div>}
                  </div>
                  <div className="flex md:justify-center items-center">
                    <button type="button" role="switch" aria-checked={ro} onClick={function () { toggleRestroOnly(idx) }}
                      className="flex items-center gap-2">
                      <span className={'relative w-9 h-5 rounded-full transition-colors ' + (ro ? 'bg-indigo-600' : 'bg-slate-300')}>
                        <span className={'absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ' + (ro ? 'left-[18px]' : 'left-0.5')} />
                      </span>
                      <span className={'text-[12.5px] font-bold ' + (ro ? 'text-indigo-700' : 'text-slate-400')}>{ro ? 'Restro only' : 'All venues'}</span>
                    </button>
                  </div>
                  <span className="hidden md:block">{menuLabels.length > 1 && <RemoveBtn onClick={function () { rmMenu(idx) }} label="Remove menu" />}</span>
                </div>

                {ro && nonRestroParents.length > 0 && (
                  <div className="mt-2.5 md:ml-[40px] flex flex-wrap items-center gap-1.5 rounded-lg bg-slate-50 border border-dashed border-slate-200 px-3 py-2">
                    <span className="text-[12px] font-semibold text-slate-500 mr-1">Also available at:</span>
                    {nonRestroParents.map(function (p) {
                      var on = (menu.also_available_on[idx] || []).indexOf(p.id) >= 0
                      return (
                        <button key={p.id} type="button" onClick={function () { toggleOverride(idx, p.id) }}
                          className={'h-7 px-2.5 rounded-full text-[12px] font-bold border transition-colors ' +
                            (on ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-slate-200 text-slate-500 hover:border-slate-300 hover:text-slate-700')}>
                          {on ? '✓ ' : ''}{p.name}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        <button type="button" onClick={function (e) { addMenu(); focusNewRow(e.currentTarget) }}
          className="mt-3 w-full h-11 rounded-xl border-2 border-dashed border-indigo-200 bg-indigo-50/30 text-indigo-600 text-[13.5px] font-bold hover:bg-indigo-50 hover:border-indigo-300 transition-colors flex items-center justify-center gap-1.5">
          <span className="text-[18px] leading-none">+</span> Add menu
        </button>
      </div>

      <div className="px-4 sm:px-5 py-3 bg-slate-50/70 border-t border-slate-200">
        <Btn label={saving ? 'Saving...' : 'Save ' + variantLabel + ' menu rates'} variant="primary" onClick={function () { onSave(variantKey, menu) }} disabled={saving} style={{ width: '100%' }} />
      </div>
    </div>
  )
}

// ══════════════════════════════════════
//  DÉCOR EDITOR
// ══════════════════════════════════════

// A tier always means "a real named row with a cell per date category" now
// — the quote_decor_rate_cards table (and quote_dj_options, the same
// shape) can't store anything else, so there's no separate "flat" shape to
// toggle into or out of any more. One tier is just a 1-row list; the ₹0
// décor bug (00140) came directly from the old editor being able to save a
// flat, un-nested array here that calculate_quote then read as if it were
// nested.
function DecorEditor({ config, onSave, saving }) {
  var cats = config.categories || DEFAULT_CATS
  var venues = config.venues || []

  // Per-leaf: parents-without-subs are leaves, sub_venues are leaves
  var DECOR_SECTIONS = []
  venues.forEach(function (p) {
    var hasSubs = Array.isArray(p.sub_venues) && p.sub_venues.length > 0
    if (hasSubs) {
      p.sub_venues.forEach(function (s) { DECOR_SECTIONS.push({ key: s.id, label: p.name + ' › ' + s.name, status: s.status }) })
    } else {
      DECOR_SECTIONS.push({ key: p.id, label: p.name, status: p.status })
    }
  })

  var [subTab, setSubTab] = useState(0)
  var sec = DECOR_SECTIONS[subTab] || DECOR_SECTIONS[0] || { key: '', label: '', status: 'placeholder' }
  var raw = (config.decor || {})[sec.key] || { labels: [], nw_offset: -0.5, q: [], t: [], f: [] }
  var [draft, setDraft] = useState(clone(raw))

  useEffect(function () {
    if (subTab >= DECOR_SECTIONS.length && DECOR_SECTIONS.length > 0) setSubTab(0)
  }, [DECOR_SECTIONS.length])

  useEffect(function () {
    var s = DECOR_SECTIONS[subTab] || DECOR_SECTIONS[0]
    if (!s || !s.key) return
    var d = clone((config.decor || {})[s.key] || { labels: [], nw_offset: -0.5, q: [], t: [], f: [] })
    if (!Array.isArray(d.labels)) d.labels = []
    var clean = {}
    TIERS.forEach(function (tier) { clean[tier] = [] })
    d.labels.forEach(function (_, tierIdx) {
      TIERS.forEach(function (tier) {
        var existing = Array.isArray(d[tier][tierIdx]) ? d[tier][tierIdx] : []
        while (existing.length < cats.length) existing.push(0)
        clean[tier].push(existing)
      })
    })
    TIERS.forEach(function (tier) { d[tier] = clean[tier] })
    setDraft(d)
  }, [subTab, config])

  function updateOffset(val) { var d = clone(draft); d.nw_offset = val; setDraft(d) }
  function updateLabel(idx, val) { var d = clone(draft); d.labels[idx] = val; setDraft(d) }
  function updateTiered(tier, tierIdx, catIdx, val) { var d = clone(draft); d[tier][tierIdx][catIdx] = val; setDraft(d) }

  function addTier() {
    var d = clone(draft)
    if (!d.labels) d.labels = []
    d.labels.push('New Tier')
    TIERS.forEach(function (tier) {
      var row = []
      for (var c = 0; c < cats.length; c++) row.push(0)
      d[tier].push(row)
    })
    setDraft(d)
  }

  function rmTier(idx) {
    var d = clone(draft)
    d.labels.splice(idx, 1)
    TIERS.forEach(function (tier) { d[tier].splice(idx, 1) })
    setDraft(d)
  }

  function saveDecor() {
    if (!sec.key) return
    var merged = Object.assign({}, config.decor || {})
    var existing = merged[sec.key] || {}
    var out = Object.assign({}, draft)
    if (existing.lunch_override) out.lunch_override = existing.lunch_override
    merged[sec.key] = out
    onSave('decor', merged)
  }
  var tierLabels = draft.labels || []

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
      <div className="px-4 sm:px-5 py-4 border-b border-slate-100">
        <h3 className="text-[18px] font-extrabold text-slate-900 leading-tight">Décor Rates</h3>
        <p className="mt-0.5 text-[12.5px] font-medium text-slate-500">All amounts in ₹ lakh · one price list per venue / sub-venue</p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {DECOR_SECTIONS.map(function (s, idx) {
            var on = subTab === idx
            var isPh = s.status === 'placeholder'
            var parts = s.label.split(' › ')
            return (
              <button key={idx} type="button" onClick={function () { setSubTab(idx) }}
                className={'h-8 px-3 rounded-lg border text-[13px] font-bold transition-colors ' +
                  (on ? 'bg-indigo-600 border-indigo-600 text-white shadow-sm'
                    : isPh ? 'bg-slate-50 border-slate-200 text-slate-400 hover:text-slate-600'
                      : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300 hover:text-slate-900')}>
                {parts.length > 1 && <span className={on ? 'text-indigo-200 font-semibold' : 'text-slate-400 font-semibold'}>{parts[0]} › </span>}
                {parts[parts.length - 1]}
                {isPh && <span className="ml-1 text-[11px] font-semibold">· placeholder</span>}
              </button>
            )
          })}
        </div>
      </div>

      <div className="p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-100 bg-gradient-to-r from-indigo-50 to-white px-4 py-3">
          <div>
            <div className="text-[13.5px] font-bold text-slate-900">Non-wedding offset</div>
            <div className="text-[12px] font-medium text-slate-500">Added to every décor rate below for non-wedding events (use minus for a discount)</div>
          </div>
          <div className="w-36 flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-white pl-3 pr-1 py-1 [&_input]:!bg-white [&_input]:!border-transparent">
            <span className="text-[13px] font-bold text-indigo-500">₹L</span>
            <Num value={draft.nw_offset} onChange={updateOffset} />
          </div>
        </div>

        {tierLabels.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-200 py-8 text-center text-[13px] font-medium text-slate-500">
            No décor tiers for {sec.label} yet — add one below.
          </div>
        ) : (
          <div className="grid gap-4 grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3">
            {tierLabels.map(function (tierLabel, tierIdx) {
              return (
                <div key={tierIdx} data-row className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                  <div className="px-3 py-2.5 flex items-center gap-2 bg-slate-50/70 border-b border-slate-100">
                    <span className="w-7 h-7 shrink-0 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center" aria-hidden="true">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2l2.4 4.9 5.4.8-3.9 3.8.9 5.4L12 14.4l-4.8 2.5.9-5.4-3.9-3.8 5.4-.8z" /><path d="M12 14.4V22" /></svg>
                    </span>
                    <input value={tierLabel || ''} onChange={function (e) { updateLabel(tierIdx, e.target.value) }} placeholder="Tier name" aria-label="Décor tier name"
                      className="flex-1 min-w-0 h-9 px-2.5 rounded-lg border border-slate-200 bg-white text-[16px] sm:text-[14px] font-bold text-slate-900 placeholder:text-slate-400 hover:border-slate-300 focus:outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10" />
                    {tierLabels.length > 1 && <RemoveBtn onClick={function () { rmTier(tierIdx) }} label="Remove décor tier" />}
                  </div>
                  <div className="p-3" style={{ display: 'grid', gridTemplateColumns: '112px repeat(3, minmax(0,1fr))', gap: 6, alignItems: 'center' }}>
                    <span />
                    {TIER_LABELS.map(function (l, i) {
                      return <span key={i} className="text-center text-[11.5px] font-bold" style={{ color: TIER_COLORS[i] }}>{l}</span>
                    })}
                    {cats.map(function (cat, catIdx) {
                      return (
                        <React.Fragment key={catIdx}>
                          <span className="flex items-center gap-1.5 min-w-0">
                            <span className="w-2 h-2 shrink-0 rounded-full" style={{ background: cat.color || C.muted }} />
                            <span className="text-[12.5px] font-bold text-slate-700 truncate" title={cat.label}>{cat.label}</span>
                          </span>
                          {TIERS.map(function (tier) {
                            return <Num key={tier} value={(draft[tier][tierIdx] || [])[catIdx] || 0} onChange={function (v) { updateTiered(tier, tierIdx, catIdx, v) }} />
                          })}
                        </React.Fragment>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        <button type="button" onClick={function (e) { addTier(); focusNewRow(e.currentTarget) }}
          className="mt-4 w-full h-11 rounded-xl border-2 border-dashed border-indigo-200 bg-indigo-50/30 text-indigo-600 text-[13.5px] font-bold hover:bg-indigo-50 hover:border-indigo-300 transition-colors flex items-center justify-center gap-1.5">
          <span className="text-[18px] leading-none">+</span> Add décor tier
        </button>
      </div>

      <div className="px-4 sm:px-5 py-3 bg-slate-50/70 border-t border-slate-200">
        <Btn label={saving ? 'Saving...' : 'Save ' + sec.label + ' décor'} variant="primary" onClick={saveDecor} disabled={saving} style={{ width: '100%' }} />
      </div>
    </div>
  )
}

// ══════════════════════════════════════
//  LUNCH RATES EDITOR
// ══════════════════════════════════════

// Same "a tier is always a real named row" shape as DecorEditor above — a
// lunch override with one unnamed tier was exactly the stored shape behind
// the original ₹0 décor bug.
function LunchRatesEditor({ config, onSave, saving }) {
  var cats = config.categories || DEFAULT_CATS
  var venues = config.venues || []

  // Same leaf sections as Decor; lunch_override lives nested inside decor[leaf].lunch_override
  var LUNCH_SECTIONS = []
  venues.forEach(function (p) {
    var hasSubs = Array.isArray(p.sub_venues) && p.sub_venues.length > 0
    if (hasSubs) {
      p.sub_venues.forEach(function (s) { LUNCH_SECTIONS.push({ key: s.id, label: p.name + ' › ' + s.name, status: s.status }) })
    } else {
      LUNCH_SECTIONS.push({ key: p.id, label: p.name, status: p.status })
    }
  })

  var [subTab, setSubTab] = useState(0)
  var sec = LUNCH_SECTIONS[subTab] || LUNCH_SECTIONS[0] || { key: '', label: '', status: 'placeholder' }
  var raw = (((config.decor || {})[sec.key] || {}).lunch_override) || { labels: [], nw_offset: 0, q: [], t: [], f: [] }
  var [draft, setDraft] = useState(clone(raw))

  useEffect(function () {
    if (subTab >= LUNCH_SECTIONS.length && LUNCH_SECTIONS.length > 0) setSubTab(0)
  }, [LUNCH_SECTIONS.length])

  useEffect(function () {
    var s = LUNCH_SECTIONS[subTab] || LUNCH_SECTIONS[0]
    if (!s || !s.key) return
    var d = clone((((config.decor || {})[s.key] || {}).lunch_override) || { labels: [], nw_offset: 0, q: [], t: [], f: [] })
    if (!Array.isArray(d.labels)) d.labels = []
    var clean = {}
    TIERS.forEach(function (tier) { clean[tier] = [] })
    d.labels.forEach(function (_, tierIdx) {
      TIERS.forEach(function (tier) {
        var existing = Array.isArray(d[tier][tierIdx]) ? d[tier][tierIdx] : []
        while (existing.length < cats.length) existing.push(0)
        clean[tier].push(existing)
      })
    })
    TIERS.forEach(function (tier) { d[tier] = clean[tier] })
    setDraft(d)
  }, [subTab, config])

  function updateOffset(val) { var d = clone(draft); d.nw_offset = val; setDraft(d) }
  function updateLabel(idx, val) { var d = clone(draft); d.labels[idx] = val; setDraft(d) }
  function updateTiered(tier, tierIdx, catIdx, val) { var d = clone(draft); d[tier][tierIdx][catIdx] = val; setDraft(d) }

  function addTier() {
    var d = clone(draft)
    if (!d.labels) d.labels = []
    d.labels.push('New Tier')
    TIERS.forEach(function (tier) {
      var row = []
      for (var c = 0; c < cats.length; c++) row.push(0)
      d[tier].push(row)
    })
    setDraft(d)
  }

  function rmTier(idx) {
    var d = clone(draft)
    d.labels.splice(idx, 1)
    TIERS.forEach(function (tier) { d[tier].splice(idx, 1) })
    setDraft(d)
  }

  function saveLunch() {
    if (!sec.key) return
    var merged = Object.assign({}, config.decor || {})
    var existing = merged[sec.key] || {}
    merged[sec.key] = Object.assign({}, existing, { lunch_override: draft })
    onSave('decor', merged)
  }
  var tierLabels = draft.labels || []
  var hasOverride = tierLabels.length > 0

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
      <div className="px-4 sm:px-5 py-4 border-b border-slate-100">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-[18px] font-extrabold text-slate-900 leading-tight">Lunch Décor Rates</h3>
            <p className="mt-0.5 text-[12.5px] font-medium text-slate-500">All amounts in ₹ lakh · used instead of standard décor when the Lunch slot is picked</p>
          </div>
          <span className={'inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full text-[12px] font-bold border ' +
            (hasOverride ? 'bg-amber-50 border-amber-200 text-amber-700' : 'bg-slate-50 border-slate-200 text-slate-500')}>
            <span className={'w-1.5 h-1.5 rounded-full ' + (hasOverride ? 'bg-amber-500' : 'bg-slate-400')} />
            {hasOverride ? 'Lunch override on' : 'Using standard décor'}
          </span>
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {LUNCH_SECTIONS.map(function (s, idx) {
            var on = subTab === idx
            var isPh = s.status === 'placeholder'
            var parts = s.label.split(' › ')
            return (
              <button key={idx} type="button" onClick={function () { setSubTab(idx) }}
                className={'h-8 px-3 rounded-lg border text-[13px] font-bold transition-colors ' +
                  (on ? 'bg-indigo-600 border-indigo-600 text-white shadow-sm'
                    : isPh ? 'bg-slate-50 border-slate-200 text-slate-400 hover:text-slate-600'
                      : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300 hover:text-slate-900')}>
                {parts.length > 1 && <span className={on ? 'text-indigo-200 font-semibold' : 'text-slate-400 font-semibold'}>{parts[0]} › </span>}
                {parts[parts.length - 1]}
                {isPh && <span className="ml-1 text-[11px] font-semibold">· placeholder</span>}
              </button>
            )
          })}
        </div>
      </div>

      <div className="p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-100 bg-gradient-to-r from-indigo-50 to-white px-4 py-3">
          <div>
            <div className="text-[13.5px] font-bold text-slate-900">Non-wedding offset</div>
            <div className="text-[12px] font-medium text-slate-500">Added to every lunch décor rate below for non-wedding events (use minus for a discount)</div>
          </div>
          <div className="w-36 flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-white pl-3 pr-1 py-1 [&_input]:!bg-white [&_input]:!border-transparent">
            <span className="text-[13px] font-bold text-indigo-500">₹L</span>
            <Num value={draft.nw_offset} onChange={updateOffset} />
          </div>
        </div>

        {!hasOverride ? (
          <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/50 px-4 py-8 text-center">
            <div className="text-[14px] font-bold text-slate-700">No lunch override for {sec.label}</div>
            <div className="mt-1 text-[12.5px] font-medium text-slate-500">Lunch bookings use the standard décor rates. Add a tier below to set separate lunch prices.</div>
          </div>
        ) : (
          <div className="grid gap-4 grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3">
            {tierLabels.map(function (tierLabel, tierIdx) {
              return (
                <div key={tierIdx} data-row className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                  <div className="px-3 py-2.5 flex items-center gap-2 bg-slate-50/70 border-b border-slate-100">
                    <span className="w-7 h-7 shrink-0 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center" aria-hidden="true">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></svg>
                    </span>
                    <input value={tierLabel || ''} onChange={function (e) { updateLabel(tierIdx, e.target.value) }} placeholder="Tier name" aria-label="Lunch tier name"
                      className="flex-1 min-w-0 h-9 px-2.5 rounded-lg border border-slate-200 bg-white text-[16px] sm:text-[14px] font-bold text-slate-900 placeholder:text-slate-400 hover:border-slate-300 focus:outline-none focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10" />
                    {tierLabels.length > 1 && <RemoveBtn onClick={function () { rmTier(tierIdx) }} label="Remove lunch tier" />}
                  </div>
                  <div className="p-3" style={{ display: 'grid', gridTemplateColumns: '112px repeat(3, minmax(0,1fr))', gap: 6, alignItems: 'center' }}>
                    <span />
                    {TIER_LABELS.map(function (l, i) {
                      return <span key={i} className="text-center text-[11.5px] font-bold" style={{ color: TIER_COLORS[i] }}>{l}</span>
                    })}
                    {cats.map(function (cat, catIdx) {
                      return (
                        <React.Fragment key={catIdx}>
                          <span className="flex items-center gap-1.5 min-w-0">
                            <span className="w-2 h-2 shrink-0 rounded-full" style={{ background: cat.color || C.muted }} />
                            <span className="text-[12.5px] font-bold text-slate-700 truncate" title={cat.label}>{cat.label}</span>
                          </span>
                          {TIERS.map(function (tier) {
                            return <Num key={tier} value={(draft[tier][tierIdx] || [])[catIdx] || 0} onChange={function (v) { updateTiered(tier, tierIdx, catIdx, v) }} />
                          })}
                        </React.Fragment>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        <button type="button" onClick={function (e) { addTier(); focusNewRow(e.currentTarget) }}
          className="mt-4 w-full h-11 rounded-xl border-2 border-dashed border-indigo-200 bg-indigo-50/30 text-indigo-600 text-[13.5px] font-bold hover:bg-indigo-50 hover:border-indigo-300 transition-colors flex items-center justify-center gap-1.5">
          <span className="text-[18px] leading-none">+</span> Add lunch tier
        </button>
      </div>

      <div className="px-4 sm:px-5 py-3 bg-slate-50/70 border-t border-slate-200">
        <Btn label={saving ? 'Saving...' : 'Save ' + sec.label + ' lunch'} variant="primary" onClick={saveLunch} disabled={saving} style={{ width: '100%' }} />
      </div>
    </div>
  )
}

// ══════════════════════════════════════
//  SEASON DATE CALENDAR
// ══════════════════════════════════════

var MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
// Display/grid order for the FY calendar below (Apr..Mar) -- MONTH_NAMES itself
// stays calendar-order since it's indexed by real JS month everywhere else.
var FY_MONTH_ORDER = [3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 1, 2]
var DAY_HEADERS = ['Su','Mo','Tu','We','Th','Fr','Sa']

function pad2(n) { return n < 10 ? '0' + n : '' + n }

function cellFromEvent(e) {
  var el = e.target && e.target.closest ? e.target.closest('[data-m]') : null
  if (!el) return null
  return { m: +el.getAttribute('data-m'), d: +el.getAttribute('data-d') }
}

var DayCell = React.memo(function DayCell({ monthIdx, day, cat, bg, fg }) {
  return (
    <div data-m={monthIdx} data-d={day} style={{
      aspectRatio: '1', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
      borderRadius: 6, cursor: 'pointer', fontSize: 11, fontWeight: 600,
      background: bg, color: fg,
      border: '1px solid ' + (cat >= 0 ? fg + '33' : 'transparent'),
      userSelect: 'none', touchAction: 'none',
    }}>
      {day}
      {cat >= 0 && <div style={{ width: 4, height: 4, borderRadius: 2, background: fg, marginTop: 1 }} />}
    </div>
  )
})

function SeasonCalendar({ config, onSave, saving, canExport }) {
  var cats = config.categories || DEFAULT_CATS
  var raw = config.season_dates || {}
  var [draft, setDraft] = useState(clone(raw))
  var [brush, setBrush] = useState(0)
  // viewYear is the FY's starting calendar year (FY2026 = Apr 2026 - Mar 2027),
  // not a plain calendar year -- the grid runs Apr..Mar, so Jan/Feb/Mar fall in
  // viewYear+1 and every date key below goes through fyYear(mm), never viewYear raw.
  var [viewYear, setViewYear] = useState(function () {
    var now = new Date()
    return now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1
  })
  var pointerRef = useRef(false)
  var lastPainted = useRef(null)
  var draftRef = useRef(draft)
  var rafRef = useRef(null)
  var paintMode = useRef('paint')
  var csvRef = useRef(null)

  useEffect(function () { draftRef.current = draft }, [draft])
  useEffect(function () { var d = clone(config.season_dates || {}); setDraft(d); draftRef.current = d }, [config.season_dates])

  function flushDraft() {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(function () {
      rafRef.current = null
      setDraft(Object.assign({}, draftRef.current))
    })
  }

  // season_dates used to be keyed purely by "MM-DD" with no year at all —
  // the year-nav arrows implied each year was independently paintable, but
  // every year actually read and wrote the exact same key, so repainting a
  // date in 2027 silently repainted it in 2026 (and every other year) too.
  // Now a cell is written as a full "YYYY-MM-DD" key, scoped to the year
  // being viewed — but a bare legacy "MM-DD" key, if present, is still read
  // as the fallback for any year that hasn't been explicitly repainted, so
  // existing data keeps applying everywhere until someone overrides a
  // specific year.
  // FY runs Apr(viewYear)..Mar(viewYear+1) -- every date key below must go
  // through this, never viewYear directly, or Jan/Feb/Mar file a year early.
  function fyYear(mm) { return mm >= 3 ? viewYear : viewYear + 1 }

  function effectiveCat(mm, dd) {
    var full = fyYear(mm) + '-' + pad2(mm + 1) + '-' + pad2(dd)
    if (draftRef.current[full] != null) return draftRef.current[full]
    var legacy = pad2(mm + 1) + '-' + pad2(dd)
    if (draftRef.current[legacy] != null) return draftRef.current[legacy]
    return -1
  }

  function toggleDate(mm, dd) {
    var full = fyYear(mm) + '-' + pad2(mm + 1) + '-' + pad2(dd)
    if (effectiveCat(mm, dd) === brush) { delete draftRef.current[full] } else { draftRef.current[full] = brush }
    flushDraft()
  }

  function fillRange(fromMonth, fromDay, toMonth, toDay) {
    var start = new Date(fyYear(fromMonth), fromMonth, fromDay)
    var end = new Date(fyYear(toMonth), toMonth, toDay)
    if (end < start) { var tmp = start; start = end; end = tmp }
    var cur = new Date(start)
    while (cur <= end) {
      var mm = cur.getMonth(), dd = cur.getDate()
      var full = fyYear(mm) + '-' + pad2(mm + 1) + '-' + pad2(dd)
      if (paintMode.current === 'erase') { delete draftRef.current[full] } else { draftRef.current[full] = brush }
      cur.setDate(cur.getDate() + 1)
    }
    flushDraft()
  }

  function handleImport(e) {
    var file = e.target.files && e.target.files[0]
    if (!file) return
    e.target.value = ''
    var reader = new FileReader()
    reader.onload = function (evt) {
      var text = evt.target.result
      var lines = text.split(/\r?\n/).filter(function (l) { return l.trim() })
      var catMap = {}
      cats.forEach(function (c, i) { catMap[c.label.toLowerCase()] = i })
      var imported = Object.assign({}, draftRef.current)
      var count = 0
      var skipped = 0
      for (var i = 0; i < lines.length; i++) {
        var parts = lines[i].split(',').map(function (s) { return s.trim().replace(/^"|"$/g, '') })
        if (parts.length < 2) continue
        var dateStr = parts[0]
        var catName = parts[1]
        if (!dateStr || !catName) continue
        if (dateStr.toLowerCase() === 'date') continue
        var mmdd = ''
        var parsedYear = null
        if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
          parsedYear = parseInt(dateStr.substring(0, 4))
          mmdd = dateStr.substring(5)
        } else if (/^\d{2}-\d{2}$/.test(dateStr)) {
          mmdd = dateStr
        } else if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(dateStr)) {
          var slashParts = dateStr.split('/')
          parsedYear = parseInt(slashParts[2])
          mmdd = pad2(parseInt(slashParts[1])) + '-' + pad2(parseInt(slashParts[0]))
        } else if (/^\d{1,2}\/\d{1,2}$/.test(dateStr)) {
          var shortParts = dateStr.split('/')
          mmdd = pad2(parseInt(shortParts[1])) + '-' + pad2(parseInt(shortParts[0]))
        } else { skipped++; continue }
        var mm = parseInt(mmdd.substring(0, 2))
        var dd = parseInt(mmdd.substring(3))
        if (mm < 1 || mm > 12 || dd < 1 || dd > 31) { skipped++; continue }
        // An explicit year in the row must match this FY's year for that
        // month (Jan/Feb/Mar fall in viewYear+1); a bare MM-DD/MM-DD-less row
        // has no year to check and is always filed under this FY's year.
        if (parsedYear != null && parsedYear !== fyYear(mm - 1)) continue
        var catIdx = catMap[catName.toLowerCase()]
        if (catIdx == null) { skipped++; continue }
        imported[fyYear(mm - 1) + '-' + mmdd] = catIdx
        count++
      }
      draftRef.current = imported
      setDraft(Object.assign({}, imported))
      var msg = 'Imported ' + count + ' dates'
      if (skipped > 0) msg += ' (' + skipped + ' skipped)'
      alert(msg)
    }
    reader.readAsText(file)
  }

  function handleExport() {
    // Exports what this FY actually shows (explicit overrides merged with
    // any legacy fallback), as real dates — not just the raw keys on file,
    // which may be year-less legacy entries or another FY's overrides.
    var lines = ['date,category']
    FY_MONTH_ORDER.forEach(function (mi) {
      var y = fyYear(mi)
      var daysInM = new Date(y, mi + 1, 0).getDate()
      for (var di = 1; di <= daysInM; di++) {
        var c = effectiveCat(mi, di)
        var cat = cats[c]
        if (cat) lines.push(y + '-' + pad2(mi + 1) + '-' + pad2(di) + ',' + cat.label)
      }
    })
    var blob = new Blob([lines.join('\n')], { type: 'text/csv' })
    var url = URL.createObjectURL(blob)
    var a = document.createElement('a')
    a.href = url; a.download = 'season_dates_FY' + viewYear + '-' + (viewYear + 1) + '.csv'
    document.body.appendChild(a); a.click(); document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }

  function getCat(mm, dd) {
    return effectiveCat(mm, dd)
  }

  function onGridDown(e) {
    var c = cellFromEvent(e); if (!c) return
    e.preventDefault()
    paintMode.current = effectiveCat(c.m, c.d) === brush ? 'erase' : 'paint'
    pointerRef.current = true; lastPainted.current = { m: c.m, d: c.d }
    toggleDate(c.m, c.d)
  }

  function onGridOver(e) {
    if (!pointerRef.current) return
    var c = cellFromEvent(e); if (!c) return
    var lp = lastPainted.current
    if (lp && lp.m === c.m && lp.d === c.d) return
    if (lp) fillRange(lp.m, lp.d, c.m, c.d)
    lastPainted.current = { m: c.m, d: c.d }
  }

  function renderDay(monthIdx, day) {
    var cat = getCat(monthIdx, day)
    var catObj = cats[cat] || null
    var bg = catObj ? catObj.color + '18' : '#fff'
    var fg = catObj ? catObj.color : C.muted
    return <DayCell key={day} monthIdx={monthIdx} day={day} cat={cat} bg={bg} fg={fg} />
  }

  function renderMonth(monthIdx) {
    var y = fyYear(monthIdx)
    var firstDay = new Date(y, monthIdx, 1).getDay()
    var daysInMonth = new Date(y, monthIdx + 1, 0).getDate()
    var cells = []
    for (var blank = 0; blank < firstDay; blank++) cells.push(<div key={'b' + blank} />)
    for (var day = 1; day <= daysInMonth; day++) cells.push(renderDay(monthIdx, day))
    return cells
  }

  // Stats per category — the effective day-by-day picture for the viewed
  // year (explicit overrides merged with any legacy fallback), not a raw
  // key count, since keys may now span other years or be year-less legacy
  // entries that don't apply to every day of this one.
  var counts = {}
  cats.forEach(function (c, i) { counts[i] = 0 })
  // Summed per FY month rather than a flat leap-year formula on viewYear --
  // Feb (the only variable month) falls in viewYear+1 here, not viewYear.
  var totalDays = 0
  FY_MONTH_ORDER.forEach(function (cmi) {
    var cDays = new Date(fyYear(cmi), cmi + 1, 0).getDate()
    totalDays += cDays
    for (var cdi = 1; cdi <= cDays; cdi++) {
      var cc = effectiveCat(cmi, cdi)
      if (counts[cc] != null) counts[cc]++
    }
  })

  var taggedDays = 0
  cats.forEach(function (c, i) { taggedDays += counts[i] || 0 })
  var untagged = totalDays - taggedDays
  var lastCat = cats[cats.length - 1]
  var SM_BTN = 'h-9 px-3 rounded-lg border border-slate-200 bg-white text-[13px] font-bold text-slate-700 hover:border-slate-300 hover:bg-slate-50 transition-colors inline-flex items-center gap-1.5'

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_3px_rgba(15,23,42,0.06)] overflow-hidden">
      <div className="px-4 sm:px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-[18px] font-extrabold text-slate-900 leading-tight">Season Dates</h3>
          <p className="mt-0.5 text-[12.5px] font-medium text-slate-500">Pick a category, then click or drag on dates to paint them · click a painted date again to clear it</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white overflow-hidden">
            <button type="button" onClick={function () { setViewYear(viewYear - 1) }} aria-label="Previous FY"
              className="w-9 h-9 flex items-center justify-center text-slate-500 hover:bg-slate-50 hover:text-slate-900">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
            </button>
            <span className="px-2 text-[15px] font-extrabold text-slate-900 tabular-nums">FY {viewYear}-{String(viewYear + 1).slice(-2)}</span>
            <button type="button" onClick={function () { setViewYear(viewYear + 1) }} aria-label="Next FY"
              className="w-9 h-9 flex items-center justify-center text-slate-500 hover:bg-slate-50 hover:text-slate-900">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6" /></svg>
            </button>
          </div>
          <input ref={csvRef} type="file" accept=".csv" style={{ display: 'none' }} onChange={handleImport} />
          <button type="button" onClick={function () { csvRef.current && csvRef.current.click() }} className={SM_BTN}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="M17 8l-5-5-5 5" /><path d="M12 3v12" /></svg>
            Import CSV
          </button>
          {canExport && (
            <button type="button" onClick={handleExport} className={SM_BTN}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="M7 10l5 5 5-5" /><path d="M12 15V3" /></svg>
              Export CSV
            </button>
          )}
        </div>
      </div>

      <div className="p-4 sm:p-5">
        {/* Brush selector */}
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <span className="text-[12px] font-bold uppercase tracking-wide text-slate-400 mr-1">Paint with</span>
          {cats.map(function (c, idx) {
            var on = brush === idx
            return (
              <button key={idx} type="button" onClick={function () { setBrush(idx) }} aria-pressed={on}
                className={'h-10 pl-2.5 pr-3 rounded-xl border-2 inline-flex items-center gap-2 text-[13.5px] font-bold transition-colors ' + (on ? '' : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300')}
                style={on ? { borderColor: c.color, background: c.color + '14', color: c.color } : undefined}>
                <span className="w-4 h-4 rounded-md flex items-center justify-center" style={{ background: c.color }}>
                  {on && <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>}
                </span>
                {c.label}
                <span className={'min-w-[28px] h-5 px-1.5 rounded-full text-[11.5px] font-bold tabular-nums flex items-center justify-center ' + (on ? 'bg-white/80' : 'bg-slate-100 text-slate-500')}>{counts[idx] || 0}</span>
              </button>
            )
          })}
          <span className="ml-auto text-[12.5px] font-medium text-slate-500">
            <span className="font-bold text-slate-700 tabular-nums">{untagged}</span> dates not set{lastCat ? <> · counted as <span className="font-bold" style={{ color: lastCat.color }}>{lastCat.label}</span></> : null}
          </span>
        </div>

        {/* Month grids — responsive */}
        <div onPointerDown={onGridDown} onPointerOver={onGridOver}
          onPointerUp={function () { pointerRef.current = false; setDraft(Object.assign({}, draftRef.current)) }} onPointerLeave={function () { pointerRef.current = false; setDraft(Object.assign({}, draftRef.current)) }}
          className="select-none"
          style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 12 }}>
          {FY_MONTH_ORDER.map(function (mIdx) {
            var y = fyYear(mIdx)
            return (
              <div key={mIdx} className="rounded-xl border border-slate-200 bg-white p-3">
                <div className="mb-2 text-[13px] font-extrabold text-slate-800">{MONTH_NAMES[mIdx]} {y}</div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 2 }}>
                  {DAY_HEADERS.map(function (dh) {
                    return <div key={dh} className="text-center text-[10px] font-bold text-slate-400 pb-1">{dh}</div>
                  })}
                  {renderMonth(mIdx)}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      <div className="px-4 sm:px-5 py-3 bg-slate-50/70 border-t border-slate-200">
        <Btn label={saving ? 'Saving...' : 'Save season dates'} variant="primary" onClick={function () { onSave('season_dates', draftRef.current) }} disabled={saving} style={{ width: '100%' }} />
      </div>
    </div>
  )
}

// ══════════════════════════════════════
//  MAIN COMPONENT
// ══════════════════════════════════════

var TABS = [
  { key: 'masters', label: 'Masters' },
  { key: 'config', label: 'Config' },
  { key: 'venues', label: 'Venues' },
  { key: 'rentals', label: 'Rentals' },
  { key: 'dj', label: 'DJ' },
  { key: 'ttd', label: 'TTD' },
  { key: 'menu', label: 'Menu' },
  { key: 'decor', label: 'Décor' },
  { key: 'lunch', label: 'Lunch' },
  { key: 'season', label: 'Season' },
]

function RateCardEditor({ profile }) {
  var canEdit = profile.role === 'admin' || hasPerm(profile.permsNew, 'events.ratecard')
  if (!canEdit) return (
    <div style={{ padding: 40, textAlign: 'center', color: C.muted, fontSize: 14 }}>Rate card edit access required</div>
  )
  return <RateCardEditorBody canExportCalendar={hasPerm(profile.permsNew, 'exports.rate_card_calendar')} />
}

// the editor itself, so its hooks never sit after the access check's return
function RateCardEditorBody({ canExportCalendar }) {
  var [tab, setTab] = useState('venues')
  var [config, setConfig] = useState({})
  var [loading, setLoading] = useState(true)
  var [saving, setSaving] = useState(false)
  var [saveMsg, setSaveMsg] = useState('')

  useEffect(function () {
    loadRateCardConfig().then(function (cfg) {
      setConfig(cfg)
      setLoading(false)
    })
  }, [])

  // Rate cards live in the quote_* tables now (Phase 3) — each tab still
  // calls this with the exact same key/value shape it always has
  // ('venues', 'decor', 'rentals', ...); saveRateCardKey is what changed
  // underneath, translating that into writes against the real tables
  // instead of one quote_config blob. config itself is the snapshot
  // saveRateCardKey diffs against for the handful of keys (categories,
  // slots, venues) whose rows are referenced by position elsewhere.
  async function saveKey(key, value) {
    setSaving(true); setSaveMsg('')
    var { error } = await saveRateCardKey(key, value, config)
    if (error) {
      setSaveMsg('Error: ' + error.message)
    } else {
      setSaveMsg('Saved: ' + key)
      var fresh = await loadRateCardConfig()
      setConfig(fresh)
    }
    setSaving(false)
    setTimeout(function () { setSaveMsg('') }, 3000)
  }

  if (loading) return <div style={{ padding: 40, textAlign: 'center', color: C.muted }}>Loading config...</div>


  return (
    <div style={{ color: '#0F172A', overflow: 'hidden' }}>
      {/* Tab bar: one scrollable row of pills instead of three wrapped rows */}
      <div className="mb-4 -mx-1 px-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className="inline-flex min-w-full gap-1 p-1 rounded-xl bg-white border border-slate-200 shadow-[0_1px_2px_rgba(15,23,42,0.05)]">
          {TABS.map(function (t) {
            var on = tab === t.key
            return (
              <button key={t.key} type="button" onClick={function () { setTab(t.key) }}
                className={'flex-1 shrink-0 h-9 px-3.5 rounded-lg text-[13px] font-bold whitespace-nowrap transition-colors ' +
                  (on ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-500 hover:bg-slate-50 hover:text-slate-900')}>
                {t.label}
              </button>
            )
          })}
        </div>
      </div>

      {/* Save feedback */}
      <SaveToast message={saveMsg} />

      {tab === 'masters' && (
        <div className="grid gap-4 grid-cols-1 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] items-start">
          <EventTypesEditor config={config} onSave={saveKey} saving={saving} />
          <InquiryModesEditor config={config} onSave={saveKey} saving={saving} />
        </div>
      )}
      {tab === 'config' && <CategoriesEditor config={config} onSave={saveKey} saving={saving} />}
      {tab === 'venues' && <VenuesEditor config={config} onSave={saveKey} saving={saving} />}
      {tab === 'rentals' && <RentalsEditor config={config} onSave={saveKey} saving={saving} />}
      {tab === 'dj' && <DJEditor config={config} onSave={saveKey} saving={saving} />}
      {tab === 'ttd' && <TTDEditor config={config} onSave={saveKey} saving={saving} />}
      {tab === 'menu' && <MenuEditor config={config} onSave={saveKey} saving={saving} />}
      {tab === 'decor' && <DecorEditor config={config} onSave={saveKey} saving={saving} />}
      {tab === 'lunch' && <LunchRatesEditor config={config} onSave={saveKey} saving={saving} />}
      {tab === 'season' && <SeasonCalendar config={config} onSave={saveKey} saving={saving} canExport={canExportCalendar} />}
    </div>
  )
}

export default RateCardEditor
