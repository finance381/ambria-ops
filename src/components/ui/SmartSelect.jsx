import React, { useState, useRef, useEffect, useLayoutEffect } from 'react'
import { createPortal } from 'react-dom'

// A drop-in replacement for <select> that adds type-to-search once the list is
// long. Same API as a native select: `value`, `onChange(e)` with
// `e.target.value`, `disabled`, `className`, `style`, and <option> children
// (mapped arrays included).
//
// Short lists (under SEARCH_MIN options) and anything unusual (<optgroup>,
// `multiple`) render the plain native <select> with every prop untouched, so
// those behave exactly as before. Only long lists get the searchable popup.
var SEARCH_MIN = 8

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.props) return textOf(node.props.children)
  return ''
}

function readOptions(children) {
  var out = []
  var unsupported = false
  React.Children.toArray(children).forEach(function (child) {
    if (!child || !child.type) return
    if (child.type === 'optgroup') { unsupported = true; return }
    if (child.type === React.Fragment) {
      var inner = readOptions(child.props.children)
      if (inner.unsupported) unsupported = true
      out = out.concat(inner.options)
      return
    }
    if (child.type !== 'option') return
    var label = textOf(child.props.children)
    var v = child.props.value !== undefined ? child.props.value : label
    out.push({ value: String(v), label: label, disabled: !!child.props.disabled })
  })
  return { options: out, unsupported: unsupported }
}

function norm(s) { return (s || '').toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, ' ').trim() }

// Every typed word must appear somewhere in the label (any order); spaces are
// optional ("ktm" finds "K T M", "sk" finds "S K Genset"). Ranked: label starts
// with the query, then a word starts with it, then anywhere.
function rankOptions(options, query) {
  var q = norm(query)
  if (!q) return options.map(function (o) { return { o: o, score: 0 } })
  var tokens = q.split(' ')
  var qTight = q.replace(/ /g, '')
  var res = []
  options.forEach(function (o, i) {
    var n = norm(o.label)
    var tight = n.replace(/ /g, '')
    var all = tokens.every(function (t) { return n.indexOf(t) !== -1 || tight.indexOf(t) !== -1 })
    if (!all && tight.indexOf(qTight) === -1) return
    var score = 3
    if (n.indexOf(q) === 0 || tight.indexOf(qTight) === 0) score = 0
    else if ((' ' + n).indexOf(' ' + tokens[0]) !== -1) score = 1
    else if (n.indexOf(q) !== -1) score = 2
    res.push({ o: o, score: score * 10000 + i })
  })
  res.sort(function (a, b) { return a.score - b.score })
  return res
}

// Bold the parts of the label that match a typed word.
function highlight(label, query) {
  var tokens = norm(query).split(' ').filter(Boolean)
  if (!tokens.length) return label
  var lower = label.toLowerCase()
  var marks = new Array(label.length).fill(false)
  tokens.forEach(function (t) {
    var from = 0, at
    while ((at = lower.indexOf(t, from)) !== -1) {
      for (var k = at; k < at + t.length; k++) marks[k] = true
      from = at + t.length
    }
  })
  var parts = [], buf = '', cur = marks[0]
  for (var i = 0; i < label.length; i++) {
    if (marks[i] !== cur) { parts.push({ t: buf, m: cur }); buf = ''; cur = marks[i] }
    buf += label[i]
  }
  parts.push({ t: buf, m: cur })
  return parts.map(function (p, i) { return p.m ? <mark key={i} className="bg-transparent text-indigo-700 font-bold">{p.t}</mark> : <span key={i}>{p.t}</span> })
}

function SmartSelect(props) {
  var parsed = readOptions(props.children)
  if (parsed.unsupported || props.multiple || parsed.options.length < SEARCH_MIN) {
    return <select {...props} />
  }
  return <SearchableSelect {...props} options={parsed.options} />
}

function SearchableSelect(props) {
  var options = props.options
  var value = props.value == null ? '' : String(props.value)
  var [open, setOpen] = useState(false)
  var [query, setQuery] = useState('')
  var [hl, setHl] = useState(0)
  var [pos, setPos] = useState(null)
  var btnRef = useRef(null)
  var popRef = useRef(null)
  var listRef = useRef(null)
  var searchRef = useRef(null)

  var selected = options.find(function (o) { return o.value === value })
  var ranked = rankOptions(options, query)

  function place() {
    var el = btnRef.current
    if (!el) return
    var r = el.getBoundingClientRect()
    var vh = window.innerHeight
    var below = vh - r.bottom
    var maxH = 320
    var up = below < 260 && r.top > below
    setPos({
      left: Math.max(8, Math.min(r.left, window.innerWidth - Math.max(r.width, 240) - 8)),
      width: Math.max(r.width, 240),
      top: up ? undefined : r.bottom + 4,
      bottom: up ? vh - r.top + 4 : undefined,
      maxH: Math.max(160, Math.min(maxH, (up ? r.top : below) - 16)),
    })
  }

  useLayoutEffect(function () { if (open) place() }, [open])

  useEffect(function () {
    if (!open) return
    function onDoc(e) {
      if (popRef.current && popRef.current.contains(e.target)) return
      if (btnRef.current && btnRef.current.contains(e.target)) return
      setOpen(false)
    }
    function onMove(e) {
      if (popRef.current && e && e.target && popRef.current.contains(e.target)) return
      place()
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('touchstart', onDoc)
    window.addEventListener('resize', onMove)
    window.addEventListener('scroll', onMove, true)
    var t = setTimeout(function () { if (searchRef.current) searchRef.current.focus({ preventScroll: true }) }, 10)
    return function () {
      clearTimeout(t)
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('touchstart', onDoc)
      window.removeEventListener('resize', onMove)
      window.removeEventListener('scroll', onMove, true)
    }
  }, [open])

  // Keep the highlighted row in view while arrowing through the list.
  useEffect(function () {
    if (!open || !listRef.current) return
    var row = listRef.current.querySelector('[data-hl="1"]')
    if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' })
  }, [hl, open])

  function openList() {
    if (props.disabled) return
    setQuery('')
    var idx = options.findIndex(function (o) { return o.value === value })
    setHl(idx < 0 ? 0 : idx)
    setOpen(true)
  }

  function choose(o) {
    if (!o || o.disabled) return
    setOpen(false)
    if (btnRef.current) btnRef.current.focus({ preventScroll: true })
    if (o.value === value) return
    if (props.onChange) {
      var target = { value: o.value, name: props.name, id: props.id }
      props.onChange({ target: target, currentTarget: target, preventDefault: function () {}, stopPropagation: function () {} })
    }
  }

  function onSearchKey(e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setHl(function (h) { return Math.min(h + 1, ranked.length - 1) }) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHl(function (h) { return Math.max(h - 1, 0) }) }
    else if (e.key === 'Enter') { e.preventDefault(); var r = ranked[hl]; if (r) choose(r.o) }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); if (btnRef.current) btnRef.current.focus({ preventScroll: true }) }
    else if (e.key === 'Tab') { setOpen(false) }
  }

  function onBtnKey(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openList() }
    else if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Typing on the closed field starts a search with that letter.
      e.preventDefault(); openList(); setQuery(e.key)
    }
  }

  // The caller's select classes style the trigger; a custom chevron is drawn
  // unless the caller already hides the native one and draws its own.
  var cls = props.className || ''
  var ownChevron = cls.indexOf('appearance-none') === -1

  return (
    <>
      <button type="button" ref={btnRef} id={props.id} disabled={props.disabled} title={props.title}
        aria-label={props['aria-label']} aria-haspopup="listbox" aria-expanded={open}
        onClick={function () { open ? setOpen(false) : openList() }} onKeyDown={onBtnKey}
        onFocus={props.onFocus} onBlur={props.onBlur}
        className={cls + ' inline-flex items-center gap-2 text-left cursor-pointer disabled:cursor-not-allowed' + (ownChevron ? ' pr-8 relative' : '')}
        style={props.style}>
        <span className={'flex-1 min-w-0 truncate' + (selected && selected.value !== '' ? '' : ' text-slate-500')}>{selected ? selected.label : (options[0] ? options[0].label : '')}</span>
        {ownChevron && (
          <svg className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        )}
      </button>
      {open && pos && createPortal(
        <div ref={popRef} role="dialog" aria-label="Search options"
          className="fixed z-[10000] rounded-xl border border-slate-200 bg-white shadow-xl shadow-slate-900/15 overflow-hidden flex flex-col"
          style={{ left: pos.left, width: pos.width, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxH }}>
          <div className="p-2 border-b border-slate-100 shrink-0">
            <div className="relative">
              <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
              <input ref={searchRef} type="text" value={query} autoComplete="off" spellCheck="false"
                onChange={function (e) { setQuery(e.target.value); setHl(0) }} onKeyDown={onSearchKey}
                placeholder={'Search ' + options.length + ' options...'} aria-label="Search options"
                className="w-full h-9 pl-8 pr-2 rounded-lg border border-slate-200 bg-slate-50 text-[16px] sm:text-[13.5px] text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10" />
            </div>
          </div>
          <ul ref={listRef} role="listbox" className="flex-1 overflow-y-auto overscroll-contain py-1">
            {ranked.length === 0 && (
              <li className="px-3 py-6 text-center text-[13px] text-slate-500">No match for "{query.trim()}"</li>
            )}
            {ranked.map(function (r, i) {
              var o = r.o
              var isSel = o.value === value
              var isHl = i === hl
              return (
                <li key={o.value + '_' + i} role="option" aria-selected={isSel} data-hl={isHl ? '1' : '0'}
                  onMouseEnter={function () { setHl(i) }}
                  onMouseDown={function (e) { e.preventDefault() }}
                  onClick={function () { choose(o) }}
                  className={'mx-1 px-2.5 py-2 rounded-lg flex items-center gap-2 text-[13.5px] cursor-pointer ' +
                    (o.disabled ? 'text-slate-300 cursor-not-allowed ' : isSel ? 'text-indigo-700 font-semibold ' : 'text-slate-700 ') +
                    (isHl && !o.disabled ? 'bg-indigo-50' : '')}>
                  <span className="flex-1 min-w-0 truncate">{highlight(o.label, query)}</span>
                  {isSel && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-indigo-600" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>}
                </li>
              )
            })}
          </ul>
        </div>,
        document.body
      )}
    </>
  )
}

export default SmartSelect
