import SmartSelect from '../../components/ui/SmartSelect'
import { useState, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { supabase, edgeFnErrorMessage } from '../../lib/supabase'
import { hasPerm } from '../../lib/permissions'
import { formatDate } from '../../lib/format'
import Modal from '../../components/ui/Modal'
import Icon from '../../components/ui/Icon'
import SearchField from '../../components/ui/SearchField'
import { CTRL, TEXTAREA, BTN_GHOST, BTN_PRIMARY, BTN_DANGER, TH, TD, Chip, Labeled, Notice, EmptyState, CHIP_GOOD, CHIP_WARN, CHIP_BAD, CHIP_NEUTRAL, WaMessageBody, TagsInput, useTagSuggestions } from './ui'
import { appConfirm } from '../../components/ui/AppDialog'
import { useBackButtonClose } from '../../lib/useBackButtonClose'

// Deferred, flagged rather than built riskily: (1) "Merge duplicates" — no
// rpc_wa_contact_merge exists in Phase 1, and hand-rolling a merge here would
// touch wa_messages/wa_conversations (unique per contact)/wa_list_members
// without RLS write access from the client; needs its own RPC first.
// (2) Saved Lists (static/dynamic) CRUD — omitted for now; campaigns still
// work without them since rpc_wa_campaign_preview/send accept a raw
// audience_filter_json with no list_id.

var SOURCE_OPTIONS = ['lms', 'contract', 'csv', 'manual', 'inbound']
var OPT_STATUS_OPTIONS = ['opted_in', 'implied', 'opted_out', 'unknown']

// Opt status is the one column that decides whether a contact may legally be
// messaged at all, and every value used to print in the same grey. These are
// the four the column stores.
var OPT_STATUS_STYLES = {
  opted_in: CHIP_GOOD,
  implied: CHIP_WARN,
  opted_out: CHIP_BAD,
  unknown: CHIP_NEUTRAL,
}

function maskPhone(phone) {
  if (!phone) return '—'
  return phone.slice(0, 3) + '●●●●●●' + phone.slice(-2)
}

function sessionLabel(contact) {
  var closed = { text: 'Closed', cls: CHIP_NEUTRAL }
  if (!contact.session_expires_at) return closed
  var open = new Date(contact.session_expires_at) > new Date()
  return open ? { text: 'Open', cls: CHIP_GOOD } : closed
}

function AddContactModal({ open, onClose, onSaved }) {
  var [phone, setPhone] = useState('')
  var [name, setName] = useState('')
  var [tags, setTags] = useState([])
  var tagSuggestions = useTagSuggestions()
  var [saving, setSaving] = useState(false)
  var [error, setError] = useState('')

  async function save() {
    if (saving) return
    setSaving(true); setError('')
    var row = { phone: phone.trim(), name: name.trim() || null, source: 'manual', tags: tags }
    var res = await supabase.rpc('rpc_wa_contact_upsert_bulk', { p_rows: [row] })
    setSaving(false)
    if (res.error) { setError(res.error.message); return }
    var summary = res.data || {}
    if (summary.skipped_invalid_phone > 0) { setError('Invalid phone — must be E.164, e.g. +919876543210'); return }
    setPhone(''); setName(''); setTags([])
    onSaved()
    onClose()
  }

  return (
    <Modal open={open} onClose={onClose} title="Add Contact">
      <div className="space-y-3">
        {error && <Notice tone="error">{error}</Notice>}
        <Labeled label="Phone" hint="E.164 format — country code, no spaces or dashes">
          <input type="text" value={phone} onChange={function (ev) { setPhone(ev.target.value) }}
            placeholder="+919876543210" className={CTRL} />
        </Labeled>
        <Labeled label="Name" hint="Optional, but it is what shows in campaign previews">
          <input type="text" value={name} onChange={function (ev) { setName(ev.target.value) }}
            placeholder="Riya Sharma" className={CTRL} />
        </Labeled>
        <Labeled label="Tags" hint="Campaigns can target these">
          <TagsInput value={tags} onChange={setTags} suggestions={tagSuggestions}
            placeholder="delhi, wedding" />
        </Labeled>
        <button onClick={save} disabled={saving || !phone.trim()} className={BTN_PRIMARY + ' w-full h-10'}>
          <Icon name="check" size={14} strokeWidth={2.3} />
          {saving ? 'Saving…' : 'Save Contact'}
        </button>
      </div>
    </Modal>
  )
}

function CsvImportModal({ open, onClose, onSaved }) {
  var [rawText, setRawText] = useState('')
  var [phoneCol, setPhoneCol] = useState('phone')
  var [nameCol, setNameCol] = useState('name')
  var [saving, setSaving] = useState(false)
  var [error, setError] = useState('')
  var [result, setResult] = useState(null)

  // A plain split(',') breaks the moment any cell itself contains a comma --
  // "Sharma, Riya" as a guest name shifts every column after it, so a row that
  // reads fine visually still gets its phone/name cells swapped with whatever's
  // next to them (or goes invalid outright). Handles quoted cells properly
  // instead, same approach as AdminItems.jsx's own CSV import.
  function parseCsvLine(line) {
    var result = []; var current = ''; var inQuotes = false
    for (var i = 0; i < line.length; i++) {
      var ch = line[i]
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') { current += '"'; i++ }
        else if (ch === '"') { inQuotes = false }
        else { current += ch }
      } else {
        if (ch === '"') { inQuotes = true }
        else if (ch === ',') { result.push(current.trim()); current = '' }
        else { current += ch }
      }
    }
    result.push(current.trim())
    return result
  }

  function parseCsv(text) {
    var lines = text.split(/\r?\n/).filter(function (l) { return l.trim() })
    if (lines.length === 0) return { headers: [], rows: [] }
    var headers = parseCsvLine(lines[0])
    var rows = lines.slice(1).map(function (l) {
      var cells = parseCsvLine(l)
      var obj = {}
      headers.forEach(function (h, i) { obj[h] = (cells[i] || '').trim() })
      return obj
    })
    return { headers: headers, rows: rows }
  }

  // A header match has to ignore case/whitespace — "Phone" in the file vs.
  // the "phone" default in this field looked identical to the eye but a
  // literal r[phoneCol] lookup silently returned undefined for every row,
  // which read as "354 invalid phones" instead of the real "wrong column
  // name" problem.
  function findCol(headers, want) {
    var w = (want || '').trim().toLowerCase()
    // Strips a leading BOM too -- a file saved as "CSV UTF-8" from Excel prepends one
    // to the very first header, which would otherwise never match the "phone" default.
    return headers.find(function (h) { return h.replace(/^﻿/, '').trim().toLowerCase() === w })
  }

  // rpc_wa_contact_upsert_bulk requires strict E.164 with a leading + --
  // '^\+[1-9]\d{7,14}$' -- but a CSV exported from a phone's contacts or an
  // LMS system routinely drops the + entirely ("919818199782"), which that
  // check then rejects outright as "invalid phone" with nothing to say the
  // missing + was the whole problem. Adds it back when the digits already
  // look like a real E.164 number (country code + 8-15 digits total) rather
  // than guessing at a country code for a bare local number.
  function normalizePhone(raw) {
    var digits = String(raw || '').trim().replace(/[^\d+]/g, '')
    if (digits.charAt(0) === '+') return digits
    if (/^[1-9]\d{7,14}$/.test(digits)) return '+' + digits
    return digits
  }

  async function doImport() {
    if (saving) return
    setSaving(true); setError(''); setResult(null)
    var parsed = parseCsv(rawText)
    if (parsed.rows.length === 0) { setSaving(false); setError('No rows found — paste CSV content with a header row'); return }

    var phoneKey = findCol(parsed.headers, phoneCol)
    if (!phoneKey) {
      setSaving(false)
      setError('No column named "' + phoneCol + '" in this file. Headers found: ' + parsed.headers.join(', '))
      return
    }
    var nameKey = findCol(parsed.headers, nameCol)

    var rows = parsed.rows.map(function (r) {
      return { phone: normalizePhone(r[phoneKey]), name: (nameKey ? r[nameKey] : '') || null, source: 'csv' }
    })

    var res = await supabase.rpc('rpc_wa_contact_upsert_bulk', { p_rows: rows })
    setSaving(false)
    if (res.error) { setError(res.error.message); return }
    setResult(res.data)
    onSaved()
  }

  function handleClose() {
    setRawText(''); setResult(null); setError('')
    onClose()
  }

  async function handleFileChange(ev) {
    var file = ev.target.files && ev.target.files[0]
    ev.target.value = '' // lets the same file be picked again after fixing it and re-uploading
    if (!file) return
    setError('')
    try { setRawText(await file.text()) }
    catch (e) { setError('Could not read that file: ' + e.message) }
  }

  return (
    <Modal open={open} onClose={handleClose} title="Import Contacts from CSV" wide>
      <div className="space-y-3">
        {error && <Notice tone="error">{error}</Notice>}
        {result && (
          <Notice tone="ok">
            Inserted {result.inserted}, updated {result.updated}, skipped (invalid phone) {result.skipped_invalid_phone}.
          </Notice>
        )}
        <Labeled label="CSV file">
          <label className={BTN_GHOST + ' w-full h-10 cursor-pointer'}>
            <Icon name="download" size={14} strokeWidth={2.2} />
            Choose file…
            <input type="file" accept=".csv,text/csv" onChange={handleFileChange} className="hidden" />
          </label>
        </Labeled>
        <Labeled label="CSV content" hint="Loaded from the file above — the first row must be a header row with column names. You can also paste content directly here instead of choosing a file.">
          <textarea value={rawText} onChange={function (ev) { setRawText(ev.target.value) }} rows={8}
            placeholder={'phone,name\n+919876543210,Riya Sharma'}
            className={TEXTAREA + ' font-mono text-[16px] sm:text-[12px]'} />
        </Labeled>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Labeled label="Phone column">
            <input type="text" value={phoneCol} onChange={function (ev) { setPhoneCol(ev.target.value) }}
              className={CTRL + ' font-mono'} />
          </Labeled>
          <Labeled label="Name column">
            <input type="text" value={nameCol} onChange={function (ev) { setNameCol(ev.target.value) }}
              className={CTRL + ' font-mono'} />
          </Labeled>
        </div>
        <button onClick={doImport} disabled={saving || !rawText.trim()} className={BTN_PRIMARY + ' w-full h-10'}>
          <Icon name="download" size={14} strokeWidth={2.2} />
          {saving ? 'Importing…' : 'Import'}
        </button>
      </div>
    </Modal>
  )
}

function ContactDetailDrawer({ contact, onClose, onChanged }) {
  useBackButtonClose(true, onClose)
  var [phoneRevealed, setPhoneRevealed] = useState(false)
  var [name, setName] = useState(contact.name || '')
  var [tags, setTags] = useState(contact.tags || [])
  var tagSuggestions = useTagSuggestions()
  var [notes, setNotes] = useState(contact.notes || '')
  var [saving, setSaving] = useState(false)
  var [messages, setMessages] = useState([])
  var [loadingMsgs, setLoadingMsgs] = useState(true)

  useEffect(function () {
    setLoadingMsgs(true)
    supabase.from('wa_messages').select('id, direction, rendered_body, status, created_at, template_id, message_type, media_path, media_mime_type, media_caption, media_filename, location_lat, location_lng, location_name')
      .eq('contact_id', contact.id).order('created_at', { ascending: false }).limit(30)
      .then(function (res) { setMessages(res.data || []); setLoadingMsgs(false) })
  }, [contact.id])

  function revealPhone() {
    setPhoneRevealed(true)
    supabase.rpc('log_activity', { p_action: 'wa_contact_phone_view', p_details: 'contact_id=' + contact.id })
      .then(function (res) { if (res.error) console.warn('Log failed:', res.error.message) })
      .catch(function () {})
  }

  async function saveDetails() {
    if (saving) return
    setSaving(true)
    var res = await supabase.from('wa_contacts').update({ name: name.trim() || null, tags: tags, notes: notes || null }).eq('id', contact.id)
    setSaving(false)
    if (!res.error) onChanged()
  }

  async function optOut() {
    if (saving) return
    if (!(await appConfirm('Opt this contact out of all future messages?'))) return
    setSaving(true)
    var res = await supabase.rpc('rpc_wa_contact_opt_out', { p_phone: contact.phone_e164, p_reason: 'manual', p_source: 'manual' })
    setSaving(false)
    if (!res.error) { onChanged(); onClose() }
  }

  var sess = sessionLabel(contact)

  return createPortal((
    <div className="fixed inset-0 z-[9998] bg-white flex flex-col sm:inset-y-0 sm:right-0 sm:left-auto sm:w-[440px] sm:shadow-2xl sm:border-l sm:border-slate-200">
      <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-2.5 bg-slate-50 border-b border-slate-200">
        <button onClick={onClose}
          className="inline-flex items-center gap-1.5 h-8 px-2 -ml-1 rounded-lg text-[13px] font-semibold text-slate-600 hover:bg-white hover:text-slate-900 transition-colors">
          <Icon name="arrowLeft" size={15} />
          Back
        </button>
        <Chip>{contact.source}</Chip>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto ambria-thin-scroll px-4 py-4 space-y-4">
        <div>
          <p className="text-[17px] font-bold text-slate-900 leading-tight">{name.trim() || 'Unnamed contact'}</p>
          {/* A real button, not a <p onClick>: revealing a phone number is
              logged to the activity trail, so it has to be reachable from a
              keyboard and announce itself as an action. */}
          {phoneRevealed ? (
            <p className="text-[13px] text-slate-600 font-mono mt-1" data-notranslate>{contact.phone_e164}</p>
          ) : (
            <button onClick={revealPhone}
              className="inline-flex items-center gap-2 mt-1 text-[13px] text-slate-600 font-mono hover:text-slate-900 transition-colors">
              <span data-notranslate>{maskPhone(contact.phone_e164)}</span>
              <span className="inline-flex items-center gap-1 font-sans text-[10.5px] font-bold text-indigo-600 uppercase tracking-wide">
                <Icon name="eye" size={12} />
                Reveal
              </span>
            </button>
          )}
        </div>

        <div className="space-y-3 border-t border-slate-100 pt-3.5">
          <Labeled label="Name" hint="Imported blank, or wrong? Fix it here — a CSV re-import or the contact messaging in will never overwrite a name that's already set.">
            <input type="text" value={name} onChange={function (ev) { setName(ev.target.value) }}
              placeholder="Unnamed contact" className={CTRL} />
          </Labeled>
          <Labeled label="Tags">
            <TagsInput value={tags} onChange={setTags} suggestions={tagSuggestions}
              placeholder="delhi, wedding" />
          </Labeled>
          <Labeled label="Notes">
            <textarea value={notes} onChange={function (ev) { setNotes(ev.target.value) }} rows={2}
              placeholder="Anything the next person should know" className={TEXTAREA} />
          </Labeled>
          <button onClick={saveDetails} disabled={saving} className={BTN_GHOST}>
            <Icon name="save" size={14} />
            {saving ? 'Saving…' : 'Save details'}
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2 border-t border-slate-100 pt-3.5">
          <div className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
            <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wide">Opt status</p>
            <p className="mt-1"><Chip tone={OPT_STATUS_STYLES[contact.opt_status]}>{contact.opt_status}</Chip></p>
          </div>
          <div className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
            <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wide">Session</p>
            <p className="mt-1"><Chip tone={sess.cls}>{sess.text}</Chip></p>
          </div>
          <div className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
            <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wide">Last sent</p>
            <p className="text-[12.5px] text-slate-900 mt-0.5">{contact.last_sent_at ? formatDate(contact.last_sent_at) : '—'}</p>
          </div>
          <div className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
            <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wide">Last received</p>
            <p className="text-[12.5px] text-slate-900 mt-0.5">{contact.last_received_at ? formatDate(contact.last_received_at) : '—'}</p>
          </div>
        </div>

        {contact.external_ids && Object.keys(contact.external_ids).length > 0 && (
          <div className="border-t border-slate-100 pt-3.5">
            <p className="text-[12px] font-semibold text-slate-900 mb-1">External IDs</p>
            <p className="text-[11px] text-slate-500 font-mono break-all bg-slate-50 border border-slate-200 rounded-xl px-3 py-2" data-notranslate>
              {JSON.stringify(contact.external_ids)}
            </p>
          </div>
        )}

        <div className="border-t border-slate-100 pt-3.5">
          <p className="flex items-center gap-1.5 text-[12px] font-semibold text-slate-900 mb-2">
            <span className="text-slate-900"><Icon name="inbox" size={13} /></span>
            Message History
          </p>
          {loadingMsgs ? <p className="text-[12px] text-slate-400">Loading…</p>
            : messages.length === 0 ? <p className="text-[12px] text-slate-400">No messages yet</p>
            : (
              <div className="space-y-1.5">
                {messages.map(function (m) {
                  var out = m.direction === 'out'
                  return (
                    <div key={m.id}
                      className={'text-[12px] px-2.5 py-2 rounded-xl border ' +
                        (out ? 'bg-indigo-50 border-indigo-100 text-slate-800' : 'bg-slate-50 border-slate-200 text-slate-700')}>
                      <WaMessageBody m={m} out={out} mutedCls="text-slate-400" />
                      <p className="flex items-center gap-1 text-[10px] text-slate-400 mt-1">
                        <Icon name={out ? 'arrowRight' : 'arrowLeft'} size={10} />
                        <span className="capitalize">{m.status}</span>
                        <span>·</span>
                        <span>{formatDate(m.created_at)}</span>
                      </p>
                    </div>
                  )
                })}
              </div>
            )}
        </div>

        {contact.opt_status !== 'opted_out' && (
          <div className="border-t border-slate-100 pt-3.5">
            <button onClick={optOut} disabled={saving} className={BTN_DANGER}>
              <Icon name="close" size={14} strokeWidth={2.2} />
              Opt out this contact
            </button>
            <p className="text-[11px] text-slate-400 mt-1.5 leading-snug">
              Stops every future campaign message to this number. It cannot be undone from here.
            </p>
          </div>
        )}
      </div>
    </div>
  ), document.body)
}

// Bulk-tagging one contact at a time (ContactDetailDrawer) is how a static
// list would otherwise have to be built member by member. This is the
// group-building shortcut: select rows here, then add them all to a list —
// existing (upsert, so re-adding is harmless) or a new one typed inline.
function AddToListModal({ open, contactIds, onClose, onDone }) {
  var [lists, setLists] = useState([])
  var [selectedListId, setSelectedListId] = useState('')
  var [newListName, setNewListName] = useState('')
  var [saving, setSaving] = useState(false)
  var [error, setError] = useState('')

  useEffect(function () {
    if (!open) return
    setSelectedListId(''); setNewListName(''); setError('')
    supabase.from('wa_contact_lists').select('id, name').eq('type', 'static').order('name')
      .then(function (res) { setLists(res.data || []) })
  }, [open])

  async function save() {
    if (saving) return
    var listId = selectedListId
    setSaving(true); setError('')
    if (!listId) {
      if (!newListName.trim()) { setSaving(false); setError('Pick a list or name a new one'); return }
      var createRes = await supabase.from('wa_contact_lists').insert({ name: newListName.trim(), type: 'static' }).select().single()
      if (createRes.error) { setSaving(false); setError(createRes.error.message); return }
      listId = createRes.data.id
    }
    var rows = contactIds.map(function (id) { return { list_id: listId, contact_id: id } })
    var res = await supabase.from('wa_list_members').upsert(rows, { onConflict: 'list_id,contact_id' })
    setSaving(false)
    if (res.error) { setError(res.error.message); return }
    onDone()
  }

  return (
    <Modal open={open} onClose={onClose} title={'Add ' + contactIds.length + ' to a list'}>
      <div className="space-y-3">
        {error && <Notice tone="error">{error}</Notice>}
        {lists.length > 0 && (
          <Labeled label="Existing list">
            <SmartSelect value={selectedListId} onChange={function (ev) { setSelectedListId(ev.target.value); if (ev.target.value) setNewListName('') }} className={CTRL}>
              <option value="">— Choose —</option>
              {lists.map(function (l) { return <option key={l.id} value={String(l.id)}>{l.name}</option> })}
            </SmartSelect>
          </Labeled>
        )}
        <Labeled label={lists.length > 0 ? 'Or create a new list' : 'New list name'}>
          <input type="text" value={newListName}
            onChange={function (ev) { setNewListName(ev.target.value); if (ev.target.value) setSelectedListId('') }}
            placeholder="Diwali Regulars" className={CTRL} />
        </Labeled>
        <button onClick={save} disabled={saving || (!selectedListId && !newListName.trim())} className={BTN_PRIMARY + ' w-full h-10'}>
          <Icon name="check" size={14} strokeWidth={2.3} />
          {saving ? 'Adding…' : 'Add'}
        </button>
      </div>
    </Modal>
  )
}

function Contacts({ profile }) {
  var permsNew = (profile && profile.permsNew) || []
  var canEdit = hasPerm(permsNew, 'broadcast.contacts.edit')
  var canImport = hasPerm(permsNew, 'broadcast.contacts.import')

  var [contacts, setContacts] = useState([])
  var [loading, setLoading] = useState(true)
  var [search, setSearch] = useState('')
  var [sourceFilter, setSourceFilter] = useState('')
  var [optStatusFilter, setOptStatusFilter] = useState('')
  var [venues, setVenues] = useState([])
  var [venueFilter, setVenueFilter] = useState('')
  var [addOpen, setAddOpen] = useState(false)
  var [csvOpen, setCsvOpen] = useState(false)
  var [pulling, setPulling] = useState(false)
  var [pullMsg, setPullMsg] = useState('')
  var [pullFailed, setPullFailed] = useState(false)
  var [detail, setDetail] = useState(null)
  var [selectedIds, setSelectedIds] = useState([])
  var [addToListOpen, setAddToListOpen] = useState(false)

  // 4000+ contacts and growing — a flat limit(500) with client-side
  // filtering silently never showed, or searched, anything past the first
  // 500. Search/filters now run server-side, with a real page size and
  // total count, so they actually cover every contact.
  var PAGE_SIZE = 50
  var [searchDebounced, setSearchDebounced] = useState('')
  var [totalCount, setTotalCount] = useState(0)
  var [hasMore, setHasMore] = useState(false)
  var [loadingMore, setLoadingMore] = useState(false)

  useEffect(function () {
    var t = setTimeout(function () { setSearchDebounced(search) }, 400)
    return function () { clearTimeout(t) }
  }, [search])

  function loadContacts(append) {
    if (append) setLoadingMore(true); else setLoading(true)
    var offset = append ? contacts.length : 0
    var q = supabase.from('wa_contacts').select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(offset, offset + PAGE_SIZE - 1)
    if (sourceFilter) q = q.eq('source', sourceFilter)
    if (optStatusFilter) q = q.eq('opt_status', optStatusFilter)
    if (venueFilter) q = q.eq('venue_affinity', Number(venueFilter))
    if (searchDebounced) {
      var esc = searchDebounced.trim().replace(/[%_,]/g, '')
      q = q.or('name.ilike.%' + esc + '%,phone_e164.ilike.%' + esc + '%')
    }
    q.then(function (res) {
      var rows = res.data || []
      if (append) setContacts(function (prev) { return prev.concat(rows) })
      else setContacts(rows)
      setTotalCount(res.count || 0)
      setHasMore(offset + rows.length < (res.count || 0))
      setLoading(false); setLoadingMore(false)
    })
  }

  // Any filter change starts over from page one — stale rows from the
  // previous filter would otherwise sit at the top of a "loaded so far" list.
  useEffect(function () { loadContacts(false) }, [sourceFilter, optStatusFilter, venueFilter, searchDebounced])

  useEffect(function () {
    supabase.from('venues').select('id, code, name').then(function (res) { setVenues(res.data || []) })
  }, [])

  var filtered = contacts
  var filtersOn = !!(search || sourceFilter || optStatusFilter || venueFilter)

  function toggleSelected(id) {
    setSelectedIds(function (prev) {
      var i = prev.indexOf(id)
      if (i === -1) return prev.concat([id])
      return prev.filter(function (x) { return x !== id })
    })
  }
  var visibleIds = filtered.map(function (c) { return c.id })
  var allVisibleSelected = visibleIds.length > 0 && visibleIds.every(function (id) { return selectedIds.indexOf(id) !== -1 })
  function toggleSelectAllVisible() {
    setSelectedIds(function (prev) {
      if (allVisibleSelected) return prev.filter(function (id) { return visibleIds.indexOf(id) === -1 })
      var next = prev.slice()
      visibleIds.forEach(function (id) { if (next.indexOf(id) === -1) next.push(id) })
      return next
    })
  }

  async function runPull(fnName, label) {
    if (pulling) return
    setPulling(true); setPullMsg(''); setPullFailed(false)
    var sessionRes = await supabase.auth.getSession()
    var token = sessionRes.data && sessionRes.data.session ? sessionRes.data.session.access_token : null
    var res = await supabase.functions.invoke(fnName, {
      body: {}, headers: token ? { Authorization: 'Bearer ' + token } : {},
    })
    setPulling(false)
    if (res.error) { setPullFailed(true); setPullMsg('Pull failed: ' + await edgeFnErrorMessage(res.error)); return }
    var d = res.data || {}
    var msg = 'Pulled ' + d.total_candidates + ' ' + label + ' — ' + d.inserted + ' new, ' + d.updated + ' updated, ' + d.skipped_invalid_phone + ' invalid phone.'
    if (d.errors && d.errors.length > 0) msg += ' (' + d.errors.length + ' department error(s) — see console)'
    if (d.errors && d.errors.length > 0) console.warn(fnName + ' errors:', d.errors)
    setPullMsg(msg)
    loadContacts()
  }

  function pullFromContracts() { runPull('lms-contacts-pull', 'contract contacts') }
  // "Current leads (not dead or waste)" — pulls straight from the LMS's own
  // lead endpoints (see LMS_Lead_Fetch_Guide.md); the only documented
  // disposition filter there is cancel_remarks, so "current" excludes
  // cancelled leads. No local "dead"/"waste" status exists to filter on.
  function pullFromLeads() { runPull('lms-leads-pull', 'lead contacts') }

  // "0 of 0" said nothing when nothing was filtered. Say the plain count, and
  // only mention a subset when the filters are actually narrowing the list.
  var countLine = loading ? 'Loading…'
    : filtersOn ? 'Showing ' + contacts.length + ' of ' + totalCount + ' matching'
    : totalCount + (totalCount === 1 ? ' contact' : ' contacts') + (contacts.length < totalCount ? ' (' + contacts.length + ' loaded)' : '')

  return (
    <div className="space-y-3">
      <div className="flex items-end justify-between flex-wrap gap-3">
        <div className="min-w-0">
          <h2 className="font-display text-[17px] font-extrabold text-slate-900 leading-tight tracking-[-0.015em]">Contacts</h2>
          <p className="text-[11.5px] text-slate-500 mt-0.5">{countLine}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canImport && (
            <button onClick={pullFromContracts} disabled={pulling} className={BTN_GHOST}>
              <Icon name={pulling ? 'refresh' : 'download'} size={14} />
              {pulling ? 'Pulling…' : 'Pull from Contracts'}
            </button>
          )}
          {canImport && (
            <button onClick={pullFromLeads} disabled={pulling} className={BTN_GHOST} title="Current leads, straight from the LMS — excludes cancelled">
              <Icon name={pulling ? 'refresh' : 'download'} size={14} />
              {pulling ? 'Pulling…' : 'Pull from Leads'}
            </button>
          )}
          {canImport && (
            <button onClick={function () { setCsvOpen(true) }} className={BTN_GHOST}>
              <Icon name="fileText" size={14} />
              Import CSV
            </button>
          )}
          {canEdit && (
            <button onClick={function () { setAddOpen(true) }} className={BTN_PRIMARY}>
              <Icon name="plus" size={14} strokeWidth={2.4} />
              Add Contact
            </button>
          )}
        </div>
      </div>

      {pullMsg && <Notice tone={pullFailed ? 'error' : 'ok'}>{pullMsg}</Notice>}

      {canEdit && selectedIds.length > 0 && (
        <div className="flex items-center justify-between gap-3 bg-indigo-50 border border-indigo-200 rounded-2xl px-3.5 py-2">
          <p className="text-[12.5px] font-semibold text-indigo-800">{selectedIds.length} selected</p>
          <div className="flex items-center gap-2">
            <button onClick={function () { setAddToListOpen(true) }} className={BTN_PRIMARY}>
              <Icon name="list" size={13} />
              Add to list
            </button>
            <button onClick={function () { setSelectedIds([]) }} className={BTN_GHOST}>Clear</button>
          </div>
        </div>
      )}

      {/* Filters in their own card. Loose on the page they read as four
          unrelated controls floating above the table. */}
      <div className="bg-white border border-slate-200 rounded-2xl p-3 shadow-[0_1px_2px_rgba(15,23,42,0.05)]">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
          <SearchField value={search} onChange={setSearch} placeholder="Search name or phone..." />
          <SmartSelect value={sourceFilter} onChange={function (ev) { setSourceFilter(ev.target.value) }}
            aria-label="Filter by source" className={CTRL + ' capitalize'}>
            <option value="">All sources</option>
            {SOURCE_OPTIONS.map(function (s) { return <option key={s} value={s}>{s}</option> })}
          </SmartSelect>
          <SmartSelect value={optStatusFilter} onChange={function (ev) { setOptStatusFilter(ev.target.value) }}
            aria-label="Filter by opt status" className={CTRL}>
            <option value="">All opt statuses</option>
            {OPT_STATUS_OPTIONS.map(function (s) { return <option key={s} value={s}>{s.replace(/_/g, ' ')}</option> })}
          </SmartSelect>
          <SmartSelect value={venueFilter} onChange={function (ev) { setVenueFilter(ev.target.value) }}
            aria-label="Filter by venue" className={CTRL}>
            <option value="">All venues</option>
            {venues.map(function (v) { return <option key={v.id} value={String(v.id)}>{v.code ? v.code + ' — ' + v.name : v.name}</option> })}
          </SmartSelect>
        </div>
      </div>

      {/* overflow-hidden rounds the card, overflow-x-auto scrolls the table.
          Both on one element makes the other axis compute to auto too, which
          is where the stray vertical scrollbar arrows came from. */}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-[0_1px_2px_rgba(15,23,42,0.05)]">
        <div className="overflow-x-auto ambria-thin-scroll">
          <table className="w-full border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200">
                {canEdit && (
                  <th className={TH + ' w-8'}>
                    <input type="checkbox" checked={allVisibleSelected} onChange={toggleSelectAllVisible}
                      aria-label="Select all visible" className="w-3.5 h-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
                  </th>
                )}
                <th className={TH}>Name</th>
                <th className={TH}>Phone</th>
                <th className={TH}>Source</th>
                <th className={TH}>Tags</th>
                <th className={TH}>Opt Status</th>
                <th className={TH}>Last Sent</th>
                <th className={TH}>Session</th>
                <th className={TH + ' w-8'}><span className="sr-only">Open</span></th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={canEdit ? 9 : 8} className="text-center text-[12px] text-slate-400 py-8">Loading…</td></tr>
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={canEdit ? 9 : 8}>
                    <EmptyState icon="users"
                      title={contacts.length === 0 ? 'No contacts yet' : 'No matches'}
                      hint={contacts.length === 0
                        ? 'Pull them from contracts, import a CSV, or add one by hand'
                        : 'Nothing matches these filters'} />
                  </td>
                </tr>
              ) : filtered.map(function (c) {
                var sess = sessionLabel(c)
                var tags = c.tags || []
                return (
                  <tr key={c.id} onClick={function () { setDetail(c) }}
                    className="group border-b border-slate-100 last:border-b-0 cursor-pointer hover:bg-slate-50 transition-colors">
                    {canEdit && (
                      <td className={TD} onClick={function (ev) { ev.stopPropagation() }}>
                        <input type="checkbox" checked={selectedIds.indexOf(c.id) !== -1} onChange={function () { toggleSelected(c.id) }}
                          aria-label={'Select ' + (c.name || c.phone_e164)} className="w-3.5 h-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
                      </td>
                    )}
                    <td className={TD + ' font-semibold text-slate-900 whitespace-nowrap'}>{c.name || <span className="font-normal text-slate-300">—</span>}</td>
                    <td className={TD + ' font-mono text-slate-500 whitespace-nowrap'} data-notranslate>{maskPhone(c.phone_e164)}</td>
                    <td className={TD}><Chip>{c.source}</Chip></td>
                    <td className={TD}>
                      {tags.length === 0 ? <span className="text-slate-300">—</span> : (
                        <span className="flex flex-wrap items-center gap-1">
                          {tags.slice(0, 2).map(function (t) {
                            return (
                              <span key={t} className="inline-flex items-center h-[19px] px-1.5 rounded-md bg-indigo-50 border border-indigo-100 text-[10.5px] font-semibold text-indigo-700 whitespace-nowrap">
                                {t}
                              </span>
                            )
                          })}
                          {tags.length > 2 && <span className="text-[10.5px] font-semibold text-slate-400">+{tags.length - 2}</span>}
                        </span>
                      )}
                    </td>
                    <td className={TD}><Chip tone={OPT_STATUS_STYLES[c.opt_status]}>{(c.opt_status || '').replace(/_/g, ' ')}</Chip></td>
                    <td className={TD + ' text-slate-500 whitespace-nowrap'}>{c.last_sent_at ? formatDate(c.last_sent_at) : <span className="text-slate-300">—</span>}</td>
                    <td className={TD}><Chip tone={sess.cls}>{sess.text}</Chip></td>
                    {/* The row opens a drawer; without this the only hint was
                        the cursor, which a touch screen does not have. */}
                    <td className={TD + ' text-slate-300 group-hover:text-slate-500 transition-colors'}>
                      <Icon name="chevronRight" size={14} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      {!loading && hasMore && (
        <button onClick={function () { loadContacts(true) }} disabled={loadingMore}
          className="w-full py-2.5 text-[13px] font-bold text-indigo-600 bg-indigo-50 border border-indigo-200 rounded-xl hover:bg-indigo-100 disabled:opacity-50 transition-colors">
          {loadingMore ? 'Loading…' : 'Load ' + Math.min(PAGE_SIZE, totalCount - contacts.length) + ' more'}
        </button>
      )}

      <AddToListModal open={addToListOpen} contactIds={selectedIds}
        onClose={function () { setAddToListOpen(false) }}
        onDone={function () { setAddToListOpen(false); setSelectedIds([]) }} />
      <AddContactModal open={addOpen} onClose={function () { setAddOpen(false) }} onSaved={loadContacts} />
      <CsvImportModal open={csvOpen} onClose={function () { setCsvOpen(false) }} onSaved={loadContacts} />
      {detail && (
        <ContactDetailDrawer contact={detail} onClose={function () { setDetail(null) }}
          onChanged={function () { loadContacts(); setDetail(null) }} />
      )}
    </div>
  )
}

export default Contacts
