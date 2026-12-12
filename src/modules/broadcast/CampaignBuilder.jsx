import SmartSelect from '../../components/ui/SmartSelect'
import { useState, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { supabase, edgeFnErrorMessage } from '../../lib/supabase'
import Icon from '../../components/ui/Icon'
import EventDatePicker from '../../components/ui/EventDatePicker'
import { CTRL, BTN_GHOST, BTN_PRIMARY, BTN_SEND, CARD, Labeled, Notice, TagsInput, useTagSuggestions } from './ui'
import { useBackButtonClose } from '../../lib/useBackButtonClose'

// Contact fields fn_wa_resolve_mapping (migration 00029) actually supports —
// keep this list in sync with that function's CASE branches.
var MAPPABLE_FIELDS = [
  { value: 'contact.first_name', label: 'First name' },
  { value: 'contact.name', label: 'Full name' },
  { value: 'contact.phone_e164', label: 'Phone' },
  { value: 'contact.venue_affinity_name', label: 'Venue name' },
]
var SOURCE_OPTIONS = ['', 'lms', 'contract', 'csv', 'manual', 'inbound']

// scheduled_at round-trips through this component as a datetime-local-shaped
// string (YYYY-MM-DDTHH:mm) that new Date() parses as LOCAL time on save
// (`new Date(scheduledAt).toISOString()`). Loading an existing campaign back
// has to reverse that exact conversion -- naively substring-ing the stored
// UTC string reuses its UTC digits as if they were already local, and if
// that gets saved again, the real scheduled_at silently shifts earlier by a
// full timezone offset (5.5h for IST) every edit-and-resave cycle.
function toLocalDatetimeValue(isoString) {
  var d = new Date(isoString)
  var local = new Date(d.getTime() - d.getTimezoneOffset() * 60000)
  return local.toISOString().slice(0, 16)
}

// The steps are numbered because they are genuinely ordered — the audience
// cannot be previewed before a template is chosen, and the variable step only
// exists for some templates. The badge is what makes that order visible; the
// old bare grey caps line did not.
function StepCard({ n, title, hint, icon, children }) {
  return (
    <div className={CARD + ' p-4'}>
      <div className="flex items-start gap-2.5 mb-3">
        <span aria-hidden="true" data-notranslate
          className="shrink-0 inline-flex items-center justify-center w-6 h-6 rounded-lg bg-indigo-600 text-white text-[11px] font-bold tabular-nums">
          {n}
        </span>
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-[14px] font-bold text-slate-900 leading-tight">
            {icon && <span className="text-slate-900"><Icon name={icon} size={14} /></span>}
            {title}
          </p>
          {hint && <p className="text-[11.5px] text-slate-500 leading-snug mt-0.5">{hint}</p>}
        </div>
      </div>
      <div className="space-y-3">{children}</div>
    </div>
  )
}

// A send loop outlives the component — it's a plain async function, not
// tied to CampaignBuilder's lifecycle, and going Back (Campaigns.jsx just
// swaps this out for the list, no page reload) doesn't stop it. Reopening
// the same still-sending campaign would otherwise show Resume Sending again
// and let a second loop start alongside the first, each pulling 'queued'
// rows from wa-send with no row claiming between them — a real chance of
// double-sending a few messages. Module-level (survives the unmount that
// stops a fresh instance from knowing about it any other way), keyed by
// campaign id so sending two different campaigns at once is unaffected.
var activeSendLoops = {}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

// Sending has four real gates in this file — saveDraft needs a name and a
// template, refreshPreview needs a saved id, and openSendConfirm needs a
// preview. They used to surface only as errors after you pressed the wrong
// button ("Save the draft first"), so the order had to be learnt by failing.
function CheckRow({ done, label, hint }) {
  return (
    <div className="flex items-start gap-2">
      <span aria-hidden="true" className={'shrink-0 mt-px inline-flex items-center justify-center w-4 h-4 rounded-full border ' +
        (done ? 'bg-emerald-500 border-emerald-500 text-white' : 'bg-white border-slate-300 text-transparent')}>
        <Icon name="check" size={9} strokeWidth={3} />
      </span>
      <span className="min-w-0">
        <span className={'block text-[12px] ' + (done ? 'text-slate-400 line-through' : 'font-semibold text-slate-800')}>{label}</span>
        {!done && hint && <span className="block text-[11px] text-slate-400 leading-snug">{hint}</span>}
      </span>
    </div>
  )
}

function CampaignBuilder({ campaignId, onClose, onSaved, hideBack }) {
  var [templates, setTemplates] = useState([])
  var [venues, setVenues] = useState([])
  var [lists, setLists] = useState([])
  var [name, setName] = useState('')
  var [templateId, setTemplateId] = useState('')
  var [listId, setListId] = useState('')
  var [tags, setTags] = useState([])
  var [excludeTags, setExcludeTags] = useState([])
  var tagSuggestions = useTagSuggestions()
  var [venueIds, setVenueIds] = useState([])
  var [source, setSource] = useState('')
  var [minLastSentDays, setMinLastSentDays] = useState('')
  var [scheduledAt, setScheduledAt] = useState('')
  // "Leave blank to send immediately" was a rule you had to read and
  // remember; two choices state it outright, and the common case no longer
  // shows an empty mm/dd/yyyy --:-- control at all.
  var [scheduleLater, setScheduleLater] = useState(false)
  var [mapping, setMapping] = useState({})
  var [currentId, setCurrentId] = useState(campaignId || null)
  // A send interrupted partway (tab closed, network drop) leaves the
  // campaign's own status at 'sending' with some wa_messages rows still
  // 'queued' — rpc_wa_campaign_send refuses to queue a second time for
  // anything but 'draft'/'scheduled', so reopening the campaign has to offer
  // Resume instead of Send, driven off this.
  var [campaignStatus, setCampaignStatus] = useState(null)
  var [saving, setSaving] = useState(false)
  var [error, setError] = useState('')
  var [notice, setNotice] = useState('')

  var [preview, setPreview] = useState(null)
  var [previewLoading, setPreviewLoading] = useState(false)

  var [confirmOpen, setConfirmOpen] = useState(false)
  useBackButtonClose(confirmOpen, function () { setConfirmOpen(false) })
  var [confirmToken, setConfirmToken] = useState('')
  var [sending, setSending] = useState(false)
  var [sendProgress, setSendProgress] = useState(null)
  // rpc_wa_campaign_send reads confirmation_threshold_recipients from
  // wa_settings and rejects a token-less send above it. This was hardcoded to
  // 20 here, so lowering the setting made the dialog skip the token field and
  // the send fail at the database with an opaque error. 20 is only the
  // fallback until the row loads — it is the column default (migration 00026).
  var [confirmThreshold, setConfirmThreshold] = useState(20)

  var selectedTemplate = templates.find(function (t) { return String(t.id) === String(templateId) })

  useEffect(function () {
    supabase.from('wa_templates').select('*').eq('meta_status', 'approved').then(function (res) { setTemplates(res.data || []) })
    supabase.from('venues').select('id, code, name').then(function (res) { setVenues(res.data || []) })
    supabase.from('wa_contact_lists').select('id, name, type').order('name').then(function (res) { setLists(res.data || []) })
    supabase.from('wa_settings').select('confirmation_threshold_recipients').eq('id', 1).maybeSingle()
      .then(function (res) {
        if (res.data && res.data.confirmation_threshold_recipients != null) {
          setConfirmThreshold(res.data.confirmation_threshold_recipients)
        }
      })
    if (campaignId) {
      supabase.from('wa_campaigns').select('*').eq('id', campaignId).maybeSingle().then(function (res) {
        if (!res.data) return
        var c = res.data
        setName(c.name); setTemplateId(String(c.template_id))
        setListId(c.list_id ? String(c.list_id) : '')
        setCampaignStatus(c.status)
        var f = c.audience_filter_json || {}
        setTags(f.tags || [])
        setExcludeTags(f.exclude_tags || [])
        setVenueIds((f.venue_ids || []).map(String))
        setSource(f.source || '')
        setMinLastSentDays(f.min_last_sent_days != null ? String(f.min_last_sent_days) : '')
        setScheduledAt(c.scheduled_at ? toLocalDatetimeValue(c.scheduled_at) : '')
        setScheduleLater(!!c.scheduled_at)
        setMapping(c.variable_mapping_json || {})
      })
    }
  }, [campaignId])

  function toggleVenue(id) {
    var idStr = String(id)
    setVenueIds(function (prev) {
      var next = prev.slice()
      var i = next.indexOf(idStr)
      if (i === -1) next.push(idStr); else next.splice(i, 1)
      return next
    })
  }

  // scheduledAt stays the stored shape (YYYY-MM-DDTHH:mm, which saveDraft
  // hands to new Date()), so the two controls edit halves of that one string
  // rather than keeping separate state that could disagree with it.
  var schedDate = scheduledAt ? scheduledAt.substring(0, 10) : ''
  var schedTime = scheduledAt.length >= 16 ? scheduledAt.substring(11, 16) : ''
  function setSchedParts(d, t) {
    // A date with no time is not a valid datetime-local value, so a picked
    // date defaults to 09:00 rather than saving something half-formed.
    if (!d) { setScheduledAt(''); return }
    setScheduledAt(d + 'T' + (t || '09:00'))
  }
  function chooseScheduleLater(later) {
    setScheduleLater(later)
    if (!later) setScheduledAt('')
  }

  function buildAudienceFilter() {
    var f = {}
    if (tags.length > 0) f.tags = tags
    if (excludeTags.length > 0) f.exclude_tags = excludeTags
    if (venueIds.length > 0) f.venue_ids = venueIds.map(Number)
    if (source) f.source = source
    if (minLastSentDays) f.min_last_sent_days = Number(minLastSentDays)
    return f
  }

  async function saveDraft() {
    if (saving || !name || !templateId) return
    setSaving(true); setError(''); setNotice('')

    var payload = {
      name: name, template_id: Number(templateId),
      list_id: listId ? Number(listId) : null,
      // fn_wa_resolve_audience (migration 00028) ignores audience_filter_json
      // whenever list_id is set — cleared here too so a leftover ad-hoc
      // filter from before a list was picked doesn't linger in the row.
      audience_filter_json: listId ? null : buildAudienceFilter(),
      variable_mapping_json: mapping,
      scheduled_at: scheduledAt ? new Date(scheduledAt).toISOString() : null,
    }
    // fn_wa_queue_due_campaigns (migration 00093) is what actually fires a
    // scheduled send unattended — it only looks at rows already in
    // 'draft'/'scheduled', so this has to flip status itself. Only while the
    // campaign hasn't started sending yet — editing a campaign's name after
    // it's already sent/partial/etc. must never reset its status back.
    if (!campaignStatus || campaignStatus === 'draft' || campaignStatus === 'scheduled') {
      payload.status = scheduledAt ? 'scheduled' : 'draft'
    }

    var res
    if (currentId) {
      res = await supabase.from('wa_campaigns').update(payload).eq('id', currentId).select().single()
    } else {
      res = await supabase.from('wa_campaigns').insert(payload).select().single()
    }
    setSaving(false)
    if (res.error) { setError(res.error.message); return }
    setCurrentId(res.data.id)
    setCampaignStatus(res.data.status)
    setNotice('Draft saved.')
  }

  async function refreshPreview() {
    if (!currentId) { setError('Save the draft first'); return }
    setPreviewLoading(true); setError('')
    var res = await supabase.rpc('rpc_wa_campaign_preview', { p_campaign_id: currentId })
    setPreviewLoading(false)
    if (res.error) { setError(res.error.message); return }
    setPreview(res.data)
  }

  function openSendConfirm() {
    if (!currentId) { setError('Save the draft first'); return }
    if (!preview) { setError('Refresh the preview first'); return }
    setConfirmToken('')
    setConfirmOpen(true)
  }

  // wa-send only ever does one bounded batch per call (see its own header
  // comment — a single call covering a few-thousand-recipient campaign blew
  // past Supabase's ~150s Edge Function limit and the whole send died with
  // nothing sent past that point). This keeps calling it until it reports
  // nothing left queued, surfacing a running total instead of one opaque
  // "Sending…" the whole time.
  async function runSendLoop(targetTotal) {
    if (activeSendLoops[currentId]) {
      setError('This campaign is already sending — it was started from this tab (possibly from before you navigated Back). Wait for it to finish rather than starting a second one.')
      return
    }
    activeSendLoops[currentId] = true
    setSending(true); setError('')
    // Nothing rendered here at all until the first batch's wa-send call
    // resolved — which, at up to ~1s/message through fn_wa_can_send + the
    // Meta call + the 100ms throttle, could be the better part of a minute
    // of looking at a page that appears to have done nothing. This shows
    // "Sending… 0 / total" the instant the loop starts instead of waiting
    // on real numbers, and a smaller batch size below means the real first
    // update isn't far behind it either.
    setSendProgress({ sent: 0, failed: 0, remaining: targetTotal || 1, total: targetTotal })
    var sessionRes = await supabase.auth.getSession()
    var token = sessionRes.data && sessionRes.data.session ? sessionRes.data.session.access_token : null
    var authHeaders = token ? { Authorization: 'Bearer ' + token } : {}

    var remaining = 1 // just needs to be truthy to enter the loop once
    var lastData = null
    while (remaining > 0) {
      var invokeRes = await supabase.functions.invoke('wa-send', {
        body: { campaign_id: currentId, batch_size: 40 }, headers: authHeaders,
      })
      if (invokeRes.error) {
        delete activeSendLoops[currentId]
        setSending(false)
        setError('Send stopped partway — ' + await edgeFnErrorMessage(invokeRes.error) + '. Reopen this campaign to resume where it left off.')
        return
      }
      lastData = invokeRes.data
      remaining = lastData.remaining
      setSendProgress({ sent: lastData.sent, failed: lastData.failed, remaining: remaining, total: targetTotal })
      // claimed: false means fn_wa_cron_tick (migration 00093) currently
      // holds this campaign's batch — it polls every minute independently of
      // this tab, so there's no point retrying immediately; a short pause
      // avoids hammering wa-send in a tight empty loop until it's free again.
      if (lastData.claimed === false && remaining > 0) await sleep(5000)
    }

    delete activeSendLoops[currentId]
    setCampaignStatus(lastData.failed > 0 ? 'partial' : 'sent')
    setSending(false)
    if (onSaved) onSaved()
  }

  async function confirmSend() {
    if (sending) return
    setError('')
    var needsToken = preview && preview.recipient_count > confirmThreshold
    var sendRes = await supabase.rpc('rpc_wa_campaign_send', {
      p_campaign_id: currentId,
      p_confirm_token: needsToken ? confirmToken : null,
    })
    if (sendRes.error) { setError(sendRes.error.message); return }
    setCampaignStatus('sending')
    setConfirmOpen(false)
    await runSendLoop(preview.recipient_count)
  }

  // For a campaign that's already mid-send (status 'sending' from a prior,
  // interrupted run) — the messages are already queued, so this skips
  // straight to the batch loop rather than re-running rpc_wa_campaign_send,
  // which would reject it outright (only 'draft'/'scheduled' may queue).
  async function resumeSend() {
    if (sending) return
    await runSendLoop((preview && preview.recipient_count) || null)
  }

  var varCount = selectedTemplate ? (selectedTemplate.variable_count || 0) : 0
  var scheduleStep = varCount > 0 ? 5 : 4

  return (
    // An in-page view, not a fixed overlay. The overlay was full-viewport but
    // the admin sidebar painted over its left edge and ate the Back button:
    // the shell wraps this page in `relative isolate`, which makes a stacking
    // context, so the whole subtree competes with the sidebar at one level and
    // no z-index inside it can win. Sitting in the flow removes the fight
    // entirely, and the sidebar stays usable while a campaign is open.
    <div className="flex flex-col lg:h-full lg:min-h-0">
      {/* Back and Save Draft frame the title, matching the header every other
          page in this module uses. Save Draft is here rather than at the foot
          of a long form because every later step (preview, send) is gated on a
          saved draft, so it has to be reachable from anywhere in the form. */}
      <div className="shrink-0 flex items-start justify-between gap-3 flex-wrap mb-3">
        <div className="flex items-center gap-2.5 min-w-0">
          {!hideBack && (
            <button onClick={onClose} title="Back to Campaigns" aria-label="Back to Campaigns"
              className={BTN_GHOST + ' shrink-0 w-9 px-0'}>
              <Icon name="arrowLeft" size={16} />
            </button>
          )}
          <div className="min-w-0">
            <h2 className="font-display text-[17px] font-extrabold text-slate-900 leading-tight tracking-[-0.015em] truncate">{currentId ? 'Edit Campaign' : 'New Campaign'}</h2>
            <p className="text-[11.5px] text-slate-500 leading-snug mt-0.5">
              {currentId ? 'Changes are saved to the draft, not sent' : 'Nothing sends until you preview and confirm'}
            </p>
          </div>
        </div>
        <button onClick={saveDraft} disabled={saving || !name || !templateId}
          title={!name || !templateId ? 'Give the campaign a name and pick a template first' : 'Save this draft'}
          className={BTN_PRIMARY + ' shrink-0'}>
          <Icon name="save" size={14} />
          {saving ? 'Saving…' : 'Save Draft'}
        </button>
      </div>

      {/* min-h-0 is what lets this shrink below its content so it, and not
          the page, is the thing that scrolls. Below lg the hub scrolls
          normally and this stays in the flow. */}
      <div className="lg:flex-1 lg:min-h-0 lg:overflow-y-auto ambria-thin-scroll lg:pr-1">
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_320px] gap-4 items-start pb-1">
          <div className="space-y-3">
            {error && <Notice tone="error">{error}</Notice>}
            {notice && <Notice tone="ok">{notice}</Notice>}

            <StepCard n={1} title="Name" icon="typography"
              hint="Internal only — recipients never see it.">
              <input type="text" value={name} onChange={function (ev) { setName(ev.target.value) }}
                placeholder="Diwali offer — Delhi venues" className={CTRL} />
            </StepCard>

            <StepCard n={2} title="Template" icon="fileText"
              hint="Only templates Meta has approved can be sent.">
              <SmartSelect value={templateId} onChange={function (ev) { setTemplateId(ev.target.value); setMapping({}) }}
                aria-label="Template" className={CTRL}>
                <option value="">Select an approved template…</option>
                {templates.map(function (t) { return <option key={t.id} value={String(t.id)}>{t.name} ({t.category})</option> })}
              </SmartSelect>
              {templates.length === 0 && (
                <Notice tone="warn">
                  No approved templates yet. Submit one from the Templates tab and wait for Meta to approve it.
                </Notice>
              )}
              {selectedTemplate && (
                <p className="text-[12.5px] text-slate-600 whitespace-pre-wrap leading-snug bg-slate-50 border border-slate-200 rounded-xl px-3 py-2">
                  {selectedTemplate.body_text}
                </p>
              )}
            </StepCard>

            <StepCard n={3} title="Audience" icon="users"
              hint="Leave a filter blank to ignore it. Opted-out contacts are always excluded.">
              {lists.length > 0 && (
                <Labeled label="Saved list" hint="Pick one to target it directly — Custom filter below is ignored while a list is selected">
                  <SmartSelect value={listId} onChange={function (ev) { setListId(ev.target.value) }} className={CTRL}>
                    <option value="">— Custom filter instead —</option>
                    {lists.map(function (l) { return <option key={l.id} value={String(l.id)}>{l.name} ({l.type})</option> })}
                  </SmartSelect>
                </Labeled>
              )}
              {!listId && (
                <>
                  <Labeled label="Tags" hint="A contact matching any of them is included">
                    <TagsInput value={tags} onChange={setTags} suggestions={tagSuggestions}
                      placeholder="delhi, wedding" />
                  </Labeled>
                  <Labeled label="Exclude tags" hint="A contact matching any of them is left out, even if it also matched Tags above">
                    <TagsInput value={excludeTags} onChange={setExcludeTags} suggestions={tagSuggestions}
                      placeholder="opted_out_promo, vip" />
                  </Labeled>
                  <div>
                    <label className="block text-[12px] font-semibold text-slate-900 mb-1">Venues</label>
                    {venues.length === 0 ? (
                      <p className="text-[11px] text-slate-400">No venues loaded.</p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {venues.map(function (v) {
                          var active = venueIds.indexOf(String(v.id)) !== -1
                          return (
                            <button key={v.id} type="button" onClick={function () { toggleVenue(v.id) }}
                              aria-pressed={active}
                              className={'inline-flex items-center gap-1 h-8 px-2.5 text-[12px] font-semibold rounded-xl border transition-colors ' +
                                (active
                                  ? 'bg-indigo-600 border-indigo-600 text-white'
                                  : 'bg-white border-slate-300 text-slate-600 hover:border-slate-400')}>
                              {active && <Icon name="check" size={12} strokeWidth={2.6} />}
                              {v.code || v.name}
                            </button>
                          )
                        })}
                      </div>
                    )}
                    <p className="text-[11px] text-slate-400 mt-1 leading-snug">None selected means every venue.</p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Labeled label="Source" hint="Where the contact came from">
                      <SmartSelect value={source} onChange={function (ev) { setSource(ev.target.value) }}
                        aria-label="Source" className={CTRL + ' capitalize'}>
                        {SOURCE_OPTIONS.map(function (s) { return <option key={s} value={s}>{s || 'Any'}</option> })}
                      </SmartSelect>
                    </Labeled>
                    <Labeled label="Min days since last sent" hint="Skips anyone messaged more recently than this">
                      <input type="number" min="0" value={minLastSentDays}
                        onChange={function (ev) { setMinLastSentDays(ev.target.value) }}
                        placeholder="e.g. 30" className={CTRL} />
                    </Labeled>
                  </div>
                </>
              )}
            </StepCard>

            {varCount > 0 && (
              <StepCard n={4} title="Variable mapping" icon="braces"
                hint="Each placeholder in the template is filled from a contact field at send time.">
                {Array.from({ length: varCount }).map(function (_, i) {
                  var idx = String(i + 1)
                  var varLabel = (selectedTemplate.variable_labels || [])[i] || ('Variable ' + idx)
                  return (
                    <div key={idx} className="flex items-stretch gap-2">
                      <span data-notranslate
                        className="shrink-0 inline-flex items-center justify-center w-[62px] rounded-xl border border-slate-200 bg-slate-50 font-mono text-[12px] text-slate-600">
                        {'{{' + idx + '}}'}
                      </span>
                      <div className="min-w-0 flex-1">
                        <SmartSelect value={mapping[idx] || ''}
                          onChange={function (ev) { setMapping(Object.assign({}, mapping, { [idx]: ev.target.value })) }}
                          aria-label={'Field for variable ' + idx} className={CTRL}>
                          <option value="">Select a contact field…</option>
                          {MAPPABLE_FIELDS.map(function (f) { return <option key={f.value} value={f.value}>{f.label}</option> })}
                        </SmartSelect>
                        <p className="text-[11px] text-slate-400 mt-1 truncate">{varLabel}</p>
                      </div>
                    </div>
                  )
                })}
              </StepCard>
            )}

            <StepCard n={scheduleStep} title="Schedule" icon="clock"
              hint="When the messages should leave.">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {[
                  { later: false, label: 'Send immediately', hint: 'Goes out when you press Send Campaign' },
                  { later: true, label: 'Schedule for later', hint: 'Queued until the date and time below' },
                ].map(function (opt) {
                  var on = scheduleLater === opt.later
                  return (
                    <button key={String(opt.later)} type="button"
                      onClick={function () { chooseScheduleLater(opt.later) }}
                      aria-pressed={on}
                      className={'text-left rounded-xl border px-3 py-2.5 transition-colors ' +
                        (on ? 'bg-indigo-50 border-indigo-300' : 'bg-white border-slate-200 hover:border-slate-300')}>
                      <span className={'flex items-center gap-1.5 text-[12.5px] font-semibold ' + (on ? 'text-indigo-900' : 'text-slate-700')}>
                        <span className={'inline-flex items-center justify-center w-3.5 h-3.5 rounded-full border ' +
                          (on ? 'bg-indigo-600 border-indigo-600 text-white' : 'bg-white border-slate-300 text-transparent')}>
                          <Icon name="check" size={8} strokeWidth={3.2} />
                        </span>
                        {opt.label}
                      </span>
                      <span className="block text-[11px] text-slate-500 leading-snug mt-0.5">{opt.hint}</span>
                    </button>
                  )
                })}
              </div>

              {scheduleLater && (
                <div className="grid grid-cols-1 sm:grid-cols-[1fr_140px] gap-2">
                  {/* The app's own picker rather than the date half of
                      <input type="datetime-local">: the native control prints
                      mm/dd/yyyy or dd/mm/yyyy at the browser's whim, in its
                      own typeface, and no CSS changes either. Time stays
                      native — there is no in-app time picker, and a bare
                      HH:mm field is not the same eyesore. */}
                  <Labeled label="Date">
                    <EventDatePicker value={schedDate}
                      onChange={function (d) { setSchedParts(d, schedTime) }}
                      collapsible plain />
                  </Labeled>
                  <Labeled label="Time">
                    <input type="time" value={schedTime}
                      onChange={function (ev) { setSchedParts(schedDate || new Date().toISOString().substring(0, 10), ev.target.value) }}
                      aria-label="Scheduled time" className={CTRL + ' tabular-nums'} />
                  </Labeled>
                </div>
              )}
            </StepCard>
          </div>

          {/* sticky works here: the nearest scrolling ancestor is the pane
              above, and the column is an items-start grid child so it has
              room to travel. */}
          <div className="space-y-3 lg:sticky lg:top-0">
            {/* Disappears once all four gates are met — a checklist of ticks
                is just noise, and the Send button below becomes the subject */}
            {!(name && templateId && currentId && preview) && (
              <div className={CARD + ' p-3.5'}>
                <p className="text-[12px] font-bold text-slate-900 mb-2">Before you can send</p>
                <div className="space-y-1.5">
                  <CheckRow done={!!name} label="Name the campaign" hint="Step 1" />
                  <CheckRow done={!!templateId} label="Pick an approved template" hint="Step 2" />
                  <CheckRow done={!!currentId} label="Save the draft" hint="Save Draft, top right" />
                  <CheckRow done={!!preview} label="Preview the audience" hint="Refresh, below" />
                </div>
              </div>
            )}
            {/* A send that didn't finish (tab closed, connection dropped
                mid-loop) leaves the campaign at 'sending' with some
                recipients still queued — rpc_wa_campaign_send won't queue a
                second time for anything but draft/scheduled, so this is the
                only way back in. !sendProgress keeps it from flashing once
                the loop below has already picked back up and is reporting
                live progress of its own. */}
            {campaignStatus === 'sending' && !sending && !sendProgress && activeSendLoops[currentId] && (
              <div className={CARD + ' p-3.5 border-indigo-200 bg-indigo-50/60'}>
                <p className="text-[12.5px] font-bold text-slate-900 mb-1">Still sending</p>
                <p className="text-[11.5px] text-slate-600 leading-snug">
                  This campaign is still sending in the background from earlier in this tab — no need to resume it here, it'll keep going even on this screen.
                </p>
              </div>
            )}
            {campaignStatus === 'sending' && !sending && !sendProgress && !activeSendLoops[currentId] && (
              <div className={CARD + ' p-3.5 border-amber-200 bg-amber-50/60'}>
                <p className="text-[12.5px] font-bold text-slate-900 mb-1">Send was interrupted</p>
                <p className="text-[11.5px] text-slate-600 leading-snug mb-2">
                  This campaign started sending but didn't finish — some recipients may still be queued.
                </p>
                <button onClick={resumeSend} className={BTN_SEND + ' w-full'}>
                  <Icon name="refresh" size={14} />
                  Resume Sending
                </button>
              </div>
            )}
            <div className={CARD + ' overflow-hidden'}>
              <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 bg-indigo-50/70 border-b border-indigo-100">
                <p className="flex items-center gap-2 text-[13px] font-bold text-slate-900">
                  <span className="text-slate-900"><Icon name="chart" size={15} /></span>
                  Live Summary
                </p>
                <button onClick={refreshPreview} disabled={previewLoading || !currentId}
                  title={currentId ? 'Recount the audience' : 'Save the draft first'}
                  className="inline-flex items-center gap-1 h-7 px-2 rounded-lg text-[11.5px] font-bold text-indigo-700 hover:bg-white disabled:opacity-40 disabled:hover:bg-transparent transition-colors">
                  <Icon name="refresh" size={12} />
                  {previewLoading ? 'Loading…' : 'Refresh'}
                </button>
              </div>

              <div className="p-3.5">
                {preview ? (
                  <div className="space-y-3">
                    <div>
                      <p className="text-[30px] font-bold text-slate-900 leading-none tabular-nums" data-notranslate>{preview.recipient_count}</p>
                      <p className="text-[11.5px] text-slate-500 mt-1">reachable recipients</p>
                    </div>

                    {Object.keys(preview.breakdown_by_reason || {}).length > 0 && (
                      <div className="border-t border-slate-100 pt-2.5">
                        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wide mb-1">Excluded</p>
                        <div className="space-y-0.5">
                          {Object.keys(preview.breakdown_by_reason).map(function (reason) {
                            return (
                              <div key={reason} className="flex items-baseline justify-between gap-2 text-[12px]">
                                <span className="text-slate-600 capitalize truncate">{reason.replace(/_/g, ' ')}</span>
                                <span className="shrink-0 font-semibold text-slate-900 tabular-nums" data-notranslate>{preview.breakdown_by_reason[reason]}</span>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {(preview.sample_renders || []).length > 0 && (
                      <div className="border-t border-slate-100 pt-2.5 space-y-1.5">
                        <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wide">Sample renders</p>
                        {preview.sample_renders.map(function (s, i) {
                          return (
                            <p key={i} className="text-[12px] text-slate-700 leading-snug bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-2">
                              {s.rendered_body}
                            </p>
                          )
                        })}
                      </div>
                    )}

                    {(!campaignStatus || campaignStatus === 'draft' || campaignStatus === 'scheduled') && (
                      <button onClick={openSendConfirm} className={BTN_SEND + ' w-full'}>
                        <Icon name="send" size={14} />
                        Send Campaign
                      </button>
                    )}
                  </div>
                ) : (
                  <p className="text-[12px] text-slate-500 leading-snug">
                    Save the draft, then Refresh to count who this campaign would actually reach.
                  </p>
                )}
              </div>
            </div>

            {sendProgress && (
              <div className={CARD + ' px-3.5 py-3'}>
                <p className="flex items-center gap-2 text-[12.5px] font-semibold text-slate-800">
                  <span className={sendProgress.remaining > 0 ? 'text-indigo-600' : 'text-emerald-600'}>
                    <Icon name={sendProgress.remaining > 0 ? 'refresh' : 'checkCircle'} size={15} />
                  </span>
                  {sendProgress.remaining > 0
                    ? 'Sending… ' + (sendProgress.sent + sendProgress.failed) + (sendProgress.total ? ' / ' + sendProgress.total : '')
                    : 'Send complete — ' + sendProgress.sent + ' sent' + (sendProgress.failed > 0 ? ', ' + sendProgress.failed + ' failed' : '')}
                </p>
                {sendProgress.remaining > 0 && (
                  <p className="text-[11px] text-slate-400 mt-1 leading-snug">
                    Keep this tab open until this finishes — a few thousand recipients can take a while. If it's interrupted, reopen this campaign to resume.
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Portalled to <body>: this one does have to cover the whole window,
          and from inside the shell's stacking context no z-index can reach
          over the sidebar. EventDatePicker's panel does the same. */}
      {confirmOpen && preview && createPortal((
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-900/50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl max-w-sm w-full p-4 space-y-3">
            <div className="flex items-start gap-2.5">
              <span className="shrink-0 inline-flex items-center justify-center w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600">
                <Icon name="send" size={17} />
              </span>
              <div className="min-w-0">
                <p className="text-[15px] font-bold text-slate-900 leading-tight">
                  Send to {preview.recipient_count} recipient{preview.recipient_count === 1 ? '' : 's'}?
                </p>
                <p className="text-[11.5px] text-slate-500 leading-snug mt-0.5">
                  Template: {selectedTemplate ? selectedTemplate.name : '—'}
                </p>
              </div>
            </div>

            {/* Sending cannot be taken back once the messages leave, so the
                confirm step shows what will actually go out rather than only
                a count. */}
            {(preview.sample_renders || []).slice(0, 3).map(function (s, i) {
              return (
                <p key={i} className="text-[12px] text-slate-700 leading-snug bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-2">
                  {s.rendered_body}
                </p>
              )
            })}

            {preview.recipient_count > confirmThreshold && (
              <Labeled label={'Type SEND-' + currentId + ' to confirm'}
                hint="Typing it out is the guard on a large send — there is no undo.">
                <input type="text" value={confirmToken} onChange={function (ev) { setConfirmToken(ev.target.value) }}
                  placeholder={'SEND-' + currentId} className={CTRL + ' font-mono'} />
              </Labeled>
            )}

            <div className="flex gap-2 pt-1">
              <button onClick={function () { setConfirmOpen(false) }} className={BTN_GHOST + ' flex-1 h-10'}>
                Cancel
              </button>
              <button onClick={confirmSend}
                disabled={sending || (preview.recipient_count > confirmThreshold && confirmToken !== ('SEND-' + currentId))}
                className={BTN_SEND + ' flex-1'}>
                <Icon name="send" size={14} />
                {sending ? 'Sending…' : 'Confirm Send'}
              </button>
            </div>
          </div>
        </div>
      ), document.body)}
    </div>
  )
}

export default CampaignBuilder
