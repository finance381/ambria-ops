import { useState, useRef, useEffect } from 'react'
import Icon from './Icon'

// summary (optional): a plural noun such as "venues". With it the box stays
// one line high however many are picked -- one pick shows as its chip, more
// show as a single "4 venues" chip -- for a box in a tight row, where a pile
// of chips would grow it and shove its neighbours about. The ticked rows in
// the list still say which ones.
// scrollChips (optional): every pick keeps its whole chip, all on one line
// that runs on sideways -- no wrap, no scrollbar; a mouse wheel scrolls it.
function MultiSearchDropdown({ items, values, onChange, placeholder, summary, scrollChips }) {
  var [query, setQuery] = useState('')
  var [open, setOpen] = useState(false)
  var [hlIdx, setHlIdx] = useState(-1)
  var containerRef = useRef(null)
  var inputRef = useRef(null)
  var chipRowRef = useRef(null)

  var selected = values || []

  // The chip line hides its scrollbar (on Windows it drew a fat grey bar
  // under the chips), so a mouse wheel scrolls it sideways instead. The
  // listener is non-passive so the page stays put meanwhile.
  useEffect(function () {
    var el = chipRowRef.current
    if (!el) return
    function onWheel(e) {
      if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return
      e.preventDefault()
      el.scrollLeft += e.deltaY
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return function () { el.removeEventListener('wheel', onWheel) }
  }, [scrollChips])

  // A new pick lands at the end of the line; bring it into view.
  useEffect(function () {
    var el = chipRowRef.current
    if (el) el.scrollLeft = el.scrollWidth
  }, [selected.length])

  useEffect(function () {
    function handleClick(e) {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false); setQuery(''); setHlIdx(-1)
      }
    }
    document.addEventListener('click', handleClick)
    return function () { document.removeEventListener('click', handleClick) }
  }, [])

  // Picked items stay in the list, ticked, instead of vanishing from it: the
  // tick boxes are what says more than one can be chosen, and a second click
  // on a row takes it back off.
  var filtered = (items || []).filter(function (i) {
    if (!query) return true
    return i.label.toLowerCase().indexOf(query.toLowerCase()) !== -1
  })

  function toggle(val) {
    var next
    if (selected.indexOf(val) === -1) next = selected.concat([val])
    else next = selected.filter(function (v) { return v !== val })
    onChange(next)
    setQuery('')
    setHlIdx(-1)
    if (inputRef.current) inputRef.current.focus()
  }

  function removeChip(val, ev) {
    ev.stopPropagation()
    onChange(selected.filter(function (v) { return v !== val }))
  }

  function clearAll(ev) {
    ev.stopPropagation()
    onChange([])
    setQuery('')
  }

  function handleKeyDown(e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setHlIdx(function (p) { return Math.min(p + 1, filtered.length - 1) }); setOpen(true) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHlIdx(function (p) { return Math.max(p - 1, 0) }) }
    else if (e.key === 'Enter' && hlIdx >= 0 && filtered[hlIdx]) { e.preventDefault(); toggle(filtered[hlIdx].value) }
    else if (e.key === 'Backspace' && !query && selected.length > 0) { onChange(selected.slice(0, -1)) }
    else if (e.key === 'Escape') { setOpen(false); setQuery('') }
  }

  function labelFor(val) {
    var m = (items || []).find(function (i) { return i.value === val })
    return m ? m.label : val
  }

  return (
    <div ref={containerRef} className="relative">
      <div onClick={function () { setOpen(true); if (inputRef.current) inputRef.current.focus() }}
        className={"flex " + (summary || scrollChips ? "flex-nowrap" : "flex-wrap") + " items-center gap-1 px-2.5 py-1.5 border rounded-xl bg-white cursor-text min-h-[40px] transition-colors " +
          (open ? "border-indigo-500 ring-2 ring-indigo-500/20"
            : selected.length > 0 ? "border-indigo-300" : "border-slate-300 hover:border-slate-400")}>
        {summary && selected.length > 1 && (
          <span className="shrink-0 inline-flex items-center h-6 px-2 rounded-md bg-indigo-50 border border-indigo-200 text-indigo-700 text-[11.5px] font-bold whitespace-nowrap"
            title={selected.map(labelFor).join(', ')}>
            {selected.length} {summary}
          </span>
        )}
        <div ref={scrollChips ? chipRowRef : undefined}
          className={scrollChips ? "flex flex-nowrap items-center gap-1 min-w-0 overflow-x-auto no-scrollbar" + (selected.length > 0 && !query ? " flex-1" : "") : "contents"}>
        {(summary && selected.length > 1 ? [] : selected).map(function (v) {
          return (
            <span key={v} className={"inline-flex items-center gap-1 h-6 pl-2 pr-1 rounded-md bg-indigo-50 border border-indigo-200 text-indigo-700 text-[11.5px] font-bold" + (summary ? " min-w-0" : "") + (scrollChips ? " shrink-0 whitespace-nowrap" : "")}>
              <span className={summary ? "min-w-0 truncate" : ""} title={summary ? labelFor(v) : undefined}>{labelFor(v)}</span>
              {/* A glyph with a box around it, rather than a × sitting in the
                  text — at this size the character was a two-pixel target. */}
              <button type="button" onClick={function (e) { removeChip(v, e) }}
                aria-label={'Remove ' + labelFor(v)}
                className="shrink-0 w-4 h-4 inline-flex items-center justify-center rounded text-indigo-400 hover:text-indigo-800 hover:bg-indigo-100 transition-colors">
                <Icon name="close" size={10} strokeWidth={3} />
              </button>
            </span>
          )
        })}
        </div>
        <input ref={inputRef} type="text" value={query}
          onChange={function (e) { setQuery(e.target.value); setOpen(true); setHlIdx(-1) }}
          onFocus={function () { setOpen(true) }}
          onKeyDown={handleKeyDown}
          placeholder={selected.length === 0 ? (placeholder || 'Search...') : ''}
          style={{ fontSize: '16px' }}
          className={"flex-1 " + (summary ? "min-w-[40px] w-0" : scrollChips ? (selected.length > 0 && !query ? "flex-none w-1.5 min-w-0" : "min-w-[90px] w-0") : "min-w-[80px]") + " border-none outline-none text-[13px] bg-transparent placeholder:text-slate-400"} />
        {selected.length > 0 && (
          <button type="button" onClick={clearAll} aria-label="Clear this filter"
            className="shrink-0 ml-auto w-5 h-5 inline-flex items-center justify-center rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors">
            <Icon name="close" size={12} strokeWidth={2.6} />
          </button>
        )}
      </div>
      {open && filtered.length > 0 && (
        <div className="absolute z-[10000] left-0 right-0 mt-1.5 max-h-60 overflow-y-auto bg-white border border-slate-200 rounded-xl shadow-[0_8px_24px_rgba(15,23,42,0.12)] py-1">
          {filtered.slice(0, 100).map(function (i, idx) {
            var isHl = idx === hlIdx
            var isOn = selected.indexOf(i.value) !== -1
            return (
              <div key={i.value} role="option" aria-selected={isOn}
                onClick={function () { toggle(i.value) }}
                onMouseEnter={function () { setHlIdx(idx) }}
                className={"mx-1 px-2.5 py-2 flex items-center gap-2.5 text-[13px] rounded-lg cursor-pointer transition-colors " +
                  (isHl ? "bg-indigo-50 text-indigo-700" : "text-slate-700 hover:bg-slate-50") + (isOn ? " font-semibold" : "")}>
                <span aria-hidden="true" className={"shrink-0 w-4 h-4 rounded border inline-flex items-center justify-center transition-colors " +
                  (isOn ? "bg-indigo-600 border-indigo-600 text-white" : "bg-white border-slate-300")}>
                  {isOn && <Icon name="check" size={11} strokeWidth={3.2} />}
                </span>
                <span className="min-w-0 truncate">{i.label}</span>
              </div>
            )
          })}
          {filtered.length > 100 && (
            <div className="mt-1 px-3 py-1.5 text-[10.5px] font-bold text-slate-400 bg-slate-50 border-t border-slate-100">
              Showing first 100. Keep typing to narrow.
            </div>
          )}
        </div>
      )}
      {open && filtered.length === 0 && query && (
        <div className="absolute z-[10000] left-0 right-0 mt-1.5 bg-white border border-slate-200 rounded-xl shadow-[0_8px_24px_rgba(15,23,42,0.12)] px-3 py-2.5 text-[13px] font-medium text-slate-400">
          No matches
        </div>
      )}
    </div>
  )
}

export default MultiSearchDropdown