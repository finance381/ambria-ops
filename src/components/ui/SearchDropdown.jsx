import { useState, useRef, useEffect, useId } from 'react'
import Icon from './Icon'
import { useVoice } from '../../hooks/useVoice'

// inlineVoice: the microphone sits inside the field at its right edge instead
// of in a box of its own beside it — for a form that wants one box per field.
function SearchDropdown({ items, value, onChange, onAdd, onInputChange, placeholder, allowAdd, label, labelIcon, required, error, voiceLang, noVoice, inlineVoice, id }) {
  // Tie the label to the input so tapping the label focuses the field, and so a
  // screen reader announces which field it is reading. Nothing was associated
  // before, which on a phone is a daily miss -- the label is a big, obvious
  // target that simply did nothing.
  var autoId = useId()
  var inputId = id || autoId
  var [query, setQuery] = useState('')
  var [open, setOpen] = useState(false)
  var [hlIdx, setHlIdx] = useState(-1)
  var voice = useVoice(voiceLang)
  var transcriptRef = useRef('')
  var containerRef = useRef(null)
  var inputRef = useRef(null)
  var listRef = useRef(null)

  var isFocused = useRef(false)
  // isDirty is a stronger signal than isFocused: it stays true while the user's typed
  // query hasn't yet matched a valid item, and self-clears when it does. This survives
  // the parent recreating the `items` array on every render (which was clobbering user typing).
  var isDirty = useRef(false)
  // Last label resolved for each value, so a dependent `items` list that
  // narrows out from under an already-selected value (e.g. a casual role
  // list re-scoped by a department/sub-department picked elsewhere on the
  // same row) still shows the name it already had instead of falling back
  // to the raw id -- the one time there's truly never been a label for a
  // value, there's nothing cached yet and the old raw-value fallback below
  // still applies.
  var labelCacheRef = useRef({})

  // Sync display text when value changes externally.
  useEffect(function () {
    var expected = ''
    if (value) {
      var match = items.find(function (i) { return i.value === value })
      if (match) {
        labelCacheRef.current[value] = match.label
        expected = match.label
      } else {
        expected = labelCacheRef.current[value] != null ? labelCacheRef.current[value] : value
      }
    }
    setQuery(function (prev) {
      if (prev === expected) {
        // Query already reflects external state — clear dirty flag (they've aligned)
        isDirty.current = false
        return prev
      }
      if (isDirty.current) return prev  // user is mid-typing — don't overwrite
      return expected
    })
  }, [value, items])

  // Close on outside click
  useEffect(function () {
    function handleClick(e) {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        isFocused.current = false
        isDirty.current = false  // Blur = end of typing session; allow sync to snap back to committed value
        setOpen(false)
      }
    }
    document.addEventListener('click', handleClick)
    return function () { document.removeEventListener('click', handleClick) }
  }, [])

  // Whitespace-insensitive: "S K Genset" is typed as "sk" as often as "s k",
  // and a plain substring match only ever caught the second one.
  var norm = function (s) { return String(s || '').toLowerCase().replace(/\s+/g, '') }
  var filtered = query
    ? items.filter(function (i) { return norm(i.label).includes(norm(query)) })
    : items

  var showAddOption = allowAdd && query.trim() &&
    !items.some(function (i) { return i.label.toLowerCase() === query.toLowerCase() })

  function handleSelect(item) {
    isFocused.current = false
    setQuery(item.label)
    onChange(item.value)
    setOpen(false)
    setHlIdx(-1)
  }

  async function handleAdd() {
    if (!onAdd || !query.trim()) return
    var result = onAdd(query.trim())
    // Async onAdd (e.g. DB insert): wait then close so parent-driven value sync fires
    if (result && typeof result.then === 'function') {
      try { await result } catch (_) {}
      isFocused.current = false
      setOpen(false)
    }
  }

  function handleInputChange(e) {
    var val = e.target.value
    isDirty.current = true
    setQuery(val)
    if (value) onChange('')
    setOpen(true)
    setHlIdx(-1)
    if (onInputChange) onInputChange(val)
  }

  function handleFocus() {
    isFocused.current = true
    setOpen(true)
  }

  function handleClear() {
    isFocused.current = false
    setQuery('')
    if (value) onChange('')
    setOpen(false)
    inputRef.current?.focus()
  }

  function handleKeyDown(e) {
    if (!open) return
    var totalItems = filtered.length + (showAddOption ? 1 : 0)

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHlIdx(function (prev) { return Math.min(prev + 1, totalItems - 1) })
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHlIdx(function (prev) { return Math.max(prev - 1, 0) })
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (hlIdx >= 0 && hlIdx < filtered.length) {
        handleSelect(filtered[hlIdx])
      } else if (showAddOption && hlIdx === filtered.length) {
        handleAdd()
      }
    } else if (e.key === 'Escape') {
      setOpen(false)
    }
  }

  function startVoice() {
    if (voice.listening) { voice.stop(); return }
    transcriptRef.current = ''
    voice.start(function (text) {
      transcriptRef.current = transcriptRef.current ? transcriptRef.current + ' ' + text : text
      setQuery(transcriptRef.current)
      if (value) onChange('')
      setOpen(true)
    })
  }

  // Scroll highlighted item into view
  useEffect(function () {
    if (listRef.current && hlIdx >= 0) {
      var el = listRef.current.children[hlIdx]
      if (el) el.scrollIntoView({ block: 'nearest' })
    }
  }, [hlIdx])

  // The list is absolutely-positioned, so opening it doesn't push a
  // scrollable ancestor's scrollbar the way normal content would — if it
  // opens near the bottom of a scrollable modal/drawer, the modal just
  // clips it with no indication there's more below. Nudge any scrollable
  // ancestor to bring the freshly-opened list fully into view.
  useEffect(function () {
    if (!open || !listRef.current) return
    var id = requestAnimationFrame(function () {
      if (listRef.current) listRef.current.scrollIntoView({ block: 'nearest' })
    })
    return function () { cancelAnimationFrame(id) }
  }, [open])

  return (
    <div>
      {label && (
        <label htmlFor={inputId} className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-600 mb-1">
          {labelIcon && <span className="shrink-0 w-5 h-5 rounded-md bg-slate-100 text-slate-500 inline-flex items-center justify-center"><Icon name={labelIcon} size={11} /></span>}
          {label}{required && <span className="text-red-500 ml-0.5">*</span>}
        </label>
      )}
      <div ref={containerRef} className="relative">
        <div className="flex gap-1">
          <div className="relative flex-1">
            <input
              ref={inputRef}
              id={inputId}
              type="text"
              value={query}
              onChange={handleInputChange}
              onFocus={handleFocus}
              onKeyDown={handleKeyDown}
              placeholder={placeholder || 'Search or select...'}
              className={
                "w-full pl-3 py-2.5 bg-white border rounded-xl text-[13px] text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 transition-shadow " +
                (inlineVoice && !noVoice ? (query ? "pr-16 " : "pr-10 ") : "pr-9 ") +
                (error ? "border-red-400 focus:border-red-500 focus:ring-red-500/20"
                       : "border-slate-300 focus:border-indigo-500 focus:ring-indigo-500/20")
              }
              /* 16px, like every other input in the app and like both sibling
                 dropdowns. This one was left at 13px, so it rendered ~4px
                 shorter than any plain field beside it — and on iOS it was the
                 only control on a form that zooms the page when you focus it,
                 which is the whole reason the 16px rule exists. */
              style={{ fontSize: '16px' }}
            />
            {query && (
              <button
                type="button"
                onClick={handleClear}
                aria-label="Clear"
                className={"absolute top-1/2 -translate-y-1/2 w-5 h-5 flex items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors " +
                  (inlineVoice && !noVoice ? "right-10" : "right-2.5")}
              >
                <Icon name="close" size={12} />
              </button>
            )}
            {inlineVoice && !noVoice && (
              <button
                type="button"
                onClick={startVoice}
                className={"absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 flex items-center justify-center rounded-lg transition-colors " +
                  (voice.listening ? "bg-red-500 text-white animate-pulse" : "text-slate-400 hover:bg-slate-100 hover:text-indigo-600")}
                aria-label={voice.listening ? 'Stop voice input' : 'Voice input'}
                title="Voice input"
              >
                <Icon name="mic" size={16} />
              </button>
            )}
          </div>
          {/* Dictation earns its button where someone is filling a form with
              their hands full. On a row of filters it is four more buttons
              than there are filters, so a screen can turn it off. */}
          {!noVoice && !inlineVoice && (
            <button
              type="button"
              onClick={startVoice}
              className={
                "w-11 shrink-0 rounded-xl border flex items-center justify-center transition-colors " +
                (voice.listening
                  ? "bg-red-500 border-red-500 text-white animate-pulse"
                  : "bg-white border-slate-300 text-slate-500 hover:border-indigo-400 hover:text-indigo-600")
              }
              aria-label={voice.listening ? 'Stop voice input' : 'Voice input'}
              title="Voice input"
            >
              <Icon name="mic" className="w-[18px] h-[18px]" />
            </button>
          )}
        </div>

        {open && (filtered.length > 0 || showAddOption) && (
          <div
            ref={listRef}
            // Above the global update-available toast (z-[9999], fixed bottom)
            // — an open dropdown is an active interaction and must win
            // against a passive, dismissible notification, not sit under it.
            className="absolute z-[10000] mt-1.5 w-full bg-white border border-slate-200 rounded-xl shadow-[0_8px_24px_rgba(15,23,42,0.12)] max-h-72 overflow-y-auto py-1"
          >
            {filtered.map(function (item, idx) {
              return (
                <div
                  key={item.value}
                  onClick={function () { handleSelect(item) }}
                  className={
                    "px-3 py-2 text-[13px] cursor-pointer transition-colors " +
                    (item.title ? "border-b border-slate-100 last:border-b-0 " : "") +
                    (idx === hlIdx ? "bg-indigo-50 text-indigo-700 font-medium" : "text-slate-700 hover:bg-slate-50")
                  }
                >
                  {/* Optional two-line layout. A long one-line label (guest ·
                      venue · lawn · session · date) made every option the same
                      grey block; a bold name with the rest beneath it gives the
                      eye something to land on. label is still what is searched
                      and what fills the input. */}
                  {item.title ? (
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {item.tag && <span className="shrink-0 px-1.5 py-0.5 rounded bg-indigo-50 text-[10px] font-bold uppercase tracking-wide text-indigo-700">{item.tag}</span>}
                        <span className="min-w-0 truncate font-bold text-slate-900">{item.title}</span>
                        {item.meta && <span data-notranslate className="ml-auto shrink-0 text-[11px] font-semibold text-slate-500 tabular-nums">{item.meta}</span>}
                      </div>
                      {item.sub && <div className="mt-0.5 text-[12px] leading-snug text-slate-500">{item.sub}</div>}
                    </div>
                  ) : item.label}
                  {item.pending && (
                    <span className="ml-2 text-xs bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded-full font-medium">
                      PENDING
                    </span>
                  )}
                </div>
              )
            })}
            {filtered.length === 0 && !showAddOption && (
              <div className="px-3 py-2 text-[13px] text-slate-500">No results</div>
            )}
            {showAddOption && (
              <div
                onClick={handleAdd}
                className={
                  "px-3 py-2 text-[13px] cursor-pointer font-semibold transition-colors " +
                  (hlIdx === filtered.length ? "bg-emerald-50 text-emerald-700" : "text-emerald-600 hover:bg-emerald-50")
                }
              >
                + Add "{query.trim()}"
              </div>
            )}
          </div>
        )}
      </div>
      {error && <p className="text-xs text-red-500 mt-1">{error}</p>}
    </div>
  )
}

export default SearchDropdown