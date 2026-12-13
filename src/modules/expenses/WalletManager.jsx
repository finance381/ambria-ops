import SmartSelect from '../../components/ui/SmartSelect'
import { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { supabase, edgeFnErrorMessage } from '../../lib/supabase'
import { fetchPickableDepartments } from '../../lib/departments'
import { stopAllVoice } from '../../lib/voiceRegistry'
import { formatDate, formatPaise, formatPoints, formatPointsPlain } from '../../lib/format'
import { logActivity } from '../../lib/logger'
import { prepUpload, isVoiceNotePath, getReceiptUrl } from '../../lib/uploadHelper'
import SearchDropdown from '../../components/ui/SearchDropdown'
import DescriptionNote from '../../components/ui/DescriptionNote'
import BottomSheet from '../../components/ui/BottomSheet'
import EventDatePicker from '../../components/ui/EventDatePicker'
import { scrollToTopOf } from '../../lib/scrollToTop'
import { useVoice } from '../../hooks/useVoice'
import { useAudioRecorder } from '../../hooks/useAudioRecorder'
import { generateCollectionReceiptPdf } from '../../lib/pdfReceipt'
import { loadFunctionPickerPool, buildDeptContractBuckets, loadFullContractPool, resolveContractPool } from '../../lib/functionPicker'
import { isLmsRowCancelled, fetchConsolidatedContractBalance, rememberLmsCollected } from '../../lib/contractBalance'
// Imported rather than read out of public/, for the same reasons PageBackdrop
// gives: the base path is handled for us, and the content hash means a new
// backdrop is never served from a stale cache. It was a 1.05MB PNG; as WebP at
// quality 92 the same artwork is 23KB, which is why it used to be visibly
// absent for a moment every time the wallet opened.
import walletBg from '../../assets/wallet-bg.webp'
import { registerPdfFont } from '../../lib/pdfFont'
import { openOrSharePdf } from '../../lib/pdfOutput'
import { plainParticularsLines, plainDateLines, makeStatementCellHooks } from '../../lib/pdfStatementTable'
import ExpenseDetail from './ExpenseDetail'
import GVForm from './GVForm'
import Icon, { glyphForLabel } from '../../components/ui/Icon'

// A colour per person, hashed from the name rather than taken from the row
// index — the same face has to be the same colour after a sort, a filter and
// a reload, or the colour is noise instead of a landmark.
// A <SmartSelect> takes its width from the longest option it holds, not from the
// one selected — so "Name" sat in a box sized for "Balance high → low", with
// the arrow stranded at the far right. The visible part is drawn from this
// map instead, and the real select rides invisibly on top of it.
var SORT_LABELS = {
  name: 'Name',
  balance_desc: 'Balance high → low',
  balance_asc: 'Balance low → high',
  pending: 'Most pending',
  activity: 'Recent activity',
}

// The artwork every wallet screen sits on. It was inline in the list view,
// so opening a wallet dropped you onto flat grey — the same screen, minus
// its ground.
//
// fixed, so it holds still while the rows scroll. -z-10 works because the
// phone shell root is relative + isolate; without that stacking context it
// falls behind the body and disappears.
//
// 100% auto, not cover: cover sizes against both axes, and a fixed element
// on a phone changes height every time the URL bar hides — which rescaled
// the image mid-scroll and read as a zoom. Width cannot change while
// scrolling, so sizing to it makes that impossible. The colour finishes the
// bottom of a tall screen, where a width-sized image no longer reaches.
// A proof photo, and what to show when there is not one after all.
//
// A storage object that 404s — deleted, or never uploaded because the
// attach step failed — renders as the browser's broken-image glyph: a torn
// page icon that reads as a broken PAGE, not a missing file. onError swaps
// it for a placeholder that says which it is.
//
// alt was empty, so even the text fallback said nothing. It names the side
// of the transfer now, which is the one thing the thumbnail is there to
// tell you apart.
function ProofThumb({ url, label, tone, onOpen }) {
  var [failed, setFailed] = useState(false)
  // A transfer proof can be a voice note instead of a photo, and then it has
  // to play rather than be handed to <img> — which is the broken thumbnail
  // this component exists to stop.
  //
  // isVoiceNotePath is the one rule for that in this codebase; a second,
  // hand-rolled check here would be a place for the two to drift apart.
  var isVoice = isVoiceNotePath(url)
  if (isVoice) {
    return (
      /* w-full is what gives this a width at all. Without it the span is
         shrink-to-fit, so it takes its width from the audio inside it while the
         audio takes its width from the span — and the pair settle on nothing.
         The player vanished and left only the badge, which is absolute and so
         did not need a box to sit in.
         min-w-0 is still needed alongside it: a native audio player has an
         intrinsic minimum width of its own, and max-width cannot take it below
         that, so on a narrow phone the control pushed the row past the screen
         and the page could be swiped sideways into white space.
         No height, so the browser draws the whole control rather than a strip
         of one with the timeline dropped. */
      <span className="relative block w-full min-w-0 max-w-[260px]">
        <audio src={url} controls className="w-full min-w-0" />
        <span className={"absolute -top-1 -left-1 px-1 rounded text-[10px] font-bold text-white " + tone}>{label}</span>
      </span>
    )
  }
  return (
    <span className="relative inline-block shrink-0">
      {failed ? (
        <span title="Image unavailable"
          className="w-10 h-10 rounded-lg border border-slate-200 bg-slate-50 inline-flex items-center justify-center text-slate-300">
          <Icon name="gallery" size={16} />
        </span>
      ) : (
        <button type="button" onClick={onOpen} className="block" aria-label={label + ' proof, tap to enlarge'}>
          <img src={url} alt={label + ' proof'} loading="lazy"
            onError={function () { setFailed(true) }}
            className="w-10 h-10 rounded-lg border border-slate-200 bg-slate-50 object-cover" />
        </button>
      )}
      <span className={"absolute -top-1 -left-1 px-1 rounded text-[10px] font-bold text-white " + tone}>{label}</span>
    </span>
  )
}

// The artwork's own bottom edge, read off the file: a dark sliver at one side,
// a wash of #ecf0fd–#f4f6fe across the middle, and the leaf at the other. Laid
// out left to right it continues the picture downwards, so the artwork can stop
// where it stops and the screen still ends in the colours it was ending in.
var WALLET_BG_FOOT = 'linear-gradient(to right, ' + [
  '#a7b6ce 0%', '#edf0fd 4%', '#f4f6fe 25%', '#eef2fd 42%',
  '#ecf0fd 60%', '#ecf0fe 90%', '#a2bbaf 95%', '#8baa9c 100%',
].join(', ') + ')'

// EventDatePicker draws its own bordered box. Inside the shared pill that is a
// border within a border, so the trigger is flattened to just its contents —
// inline, because these have to beat the classes the component sets itself.
var DATE_TRIGGER = {
  border: 0, background: 'transparent', borderRadius: 0,
  padding: '12px 10px 12px 12px',
}

function WalletBackdrop({ inAdmin }) {
  // Nothing on the desktop. The wallet is one tab of Finance and the others
  // are plain, so a ground here made this one screen look like it belonged to
  // a different section.
  if (inAdmin) return null
  return (
    // Two pieces stacked, the foot taking whatever the artwork leaves. As
    // background layers the foot was painted across the whole element and the
    // artwork over the top of it, so until the artwork arrived — and it is a
    // megabyte — the edge colours it continues were the entire screen: a dark
    // stripe down one side and a green one down the other. It can only ever be
    // the part below the artwork, so it is laid out as that part.
    //
    // Nothing here is measured against height. The artwork is as wide as the
    // element and as tall as its own proportions make it, so the element
    // growing taller when the address bar retracts cannot resize it — that
    // rescaling, over and over as the bar slid in and out, was the background
    // appearing to zoom while the page scrolled. aspect-ratio means the box is
    // the right size before the file is there rather than after, which is what
    // keeps the foot at the foot while it loads.
    <div aria-hidden="true" className="pointer-events-none fixed inset-0 -z-10 flex flex-col overflow-hidden"
      style={{ backgroundColor: '#ecf0fd' }}>
      <img src={walletBg} alt="" fetchpriority="high" decoding="async"
        className="w-full shrink-0" style={{ aspectRatio: '977 / 1609' }} />
      <div className="flex-1" style={{ backgroundImage: WALLET_BG_FOOT }} />
    </div>
  )
}

import VoiceInput from '../../components/ui/VoiceInput'
import { DeptChip } from '../../components/ui/Badge'
import SearchField from '../../components/ui/SearchField'
import { pushBack, goBack } from '../../lib/backNav'
import PaymentProofThumbs from '../../components/ledger/PaymentProofThumbs'
import LedgerSourceMedia from '../../components/ledger/LedgerSourceMedia'
import CheckedStamp from '../../components/ui/CheckedStamp'
import EnteredMark from '../../components/ui/EnteredMark'
import { hasPerm } from '../../lib/permissions'
import { useBackButtonClose } from '../../lib/useBackButtonClose'
import { useReferenceData } from '../../lib/referenceData.jsx'
import { avatarTint } from '../../lib/avatarTint'
import CameraCapture from '../../components/ui/CameraCapture'
import { appConfirm } from '../../components/ui/AppDialog'

// Local (not UTC) y-m-d, same as the expense date picker — a straight
// toISOString() would roll a late-night transfer back to the wrong day
// for anyone west of Greenwich.
function toYMD(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') }

// One expense can have several wallet_transactions rows behind it — the
// original debit, an "Expense edited: +/-N" diff row if it was amended
// later, even a flag→refund→reinstate cycle. Each row is individually
// correct for the running balance (CSV/PDF exports and the balance math
// still want every row), but shown separately on screen they scatter one
// expense across N cards, each carrying only its own partial amount —
// which never matches the allocation breakdown attached to it, since that
// breakdown always reflects the expense's current, fully-settled total.
// This folds every row sharing one expense into a single card: the net
// amount across the whole group always reconciles with the current total
// by construction (every one of those RPCs exists specifically to keep the
// wallet in sync with the expense), and the balance snapshot comes from
// whichever row in the group happened most recently.
var TXN_PAGE_SIZES = [25, 50, 100]
var WALLET_PAGE_SIZES = [30, 60, 120]

function mergeExpenseWalletRows(txns) {
  var groups = {}
  var out = []
  // Every sub-row beyond a group's first (an edit, typically) -- its own real
  // money-effect happened at its own real timestamp, which can fall between
  // two OTHER, unrelated displayed rows once the merged card is anchored to
  // its original transaction instead. The gap check uses this to recognize
  // "the balance here is exactly what this known edit, not anything missing,
  // accounts for" instead of flagging it as unexplained.
  var trailingEdits = []
  txns.forEach(function (t) {
    var isExpRow = (t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id
    if (!isExpRow) { out.push(t); return }
    if (!groups[t.reference_id]) groups[t.reference_id] = []
    groups[t.reference_id].push(t)
  })
  Object.keys(groups).forEach(function (key) {
    var rows = groups[key].slice().sort(function (a, b) { return new Date(a.created_at) - new Date(b.created_at) })
    if (rows.length === 1) { out.push(rows[0]); return }
    var first = rows[0]
    var last = rows[rows.length - 1]
    // A debit followed by its one exact-matching refund (nothing since --
    // a delete, or a flag that hasn't been resubmitted yet) used to be
    // folded into one net-zero card with a "+refund" annotation -- but the
    // refund is its own real event, not an adjustment to the original
    // spend, and a single "0 pts" card (however annotated) read as one
    // occurrence where there were actually two. Left unmerged, both of
    // their own untouched rows show on screen, and a newest-first sort
    // naturally places the refund credit above the debit it reverses.
    // Scoped tight (exactly the debit + its one matching expense_refund
    // credit, nothing else in the group) so a longer cycle -- flag then
    // resubmit then delete, a deduct, an edit-down -- that happens to net
    // to zero isn't forced through this same reading, which wouldn't
    // actually be true for it (those don't refund the exact same amount
    // back in one single credit, or they're a group of more than two rows).
    var isPlainDeleteRefund = rows.length === 2 &&
      first.type !== 'credit' && last.type === 'credit' && last.reference_type === 'expense_refund' &&
      (last.amount_paise || 0) === (first.amount_paise || 0) && (first.amount_paise || 0) > 0
    if (isPlainDeleteRefund) { out.push(first); out.push(last); return }
    rows.slice(1).forEach(function (r) { trailingEdits.push(r) })
    var net = rows.reduce(function (s, r) { return s + (r.type === 'credit' ? -(r.amount_paise || 0) : (r.amount_paise || 0)) }, 0)
    // The balance right before this GROUP started (i.e. before its original,
    // first transaction) -- the one stable anchor, since later edits can
    // land after other unrelated transactions and latest.balance_after_paise
    // would then belong to a different point in time than where this merged
    // row now sits.
    var impliedBeforeFirst = first.type === 'credit'
      ? (first.balance_after_paise - (first.amount_paise || 0))
      : (first.balance_after_paise + (first.amount_paise || 0))
    out.push(Object.assign({}, first, {
      amount_paise: Math.abs(net),
      type: net < 0 ? 'credit' : 'debit',
      // Always null here now -- the one case that ever set this (a plain
      // delete + its matching refund) returns above before reaching this
      // merge. Left in place, rather than removed along with its two
      // render-site readers, since a net-zero merge of some other kind
      // (a longer flag/reinstate/edit cycle) is exactly the case this was
      // never meant to cover, and still correctly falls back to "0 pts".
      _zeroNetRefundPaise: null,
      // The balance as if this row's full (merged) effect happened in one
      // atomic step right here -- what actually reconciles against whatever
      // sits above/below it in the list, not the literal post-edit balance,
      // which can reflect other transactions that happened in between.
      balance_after_paise: net < 0 ? (impliedBeforeFirst + Math.abs(net)) : (impliedBeforeFirst - Math.abs(net)),
      // Anchored to the ORIGINAL transaction, not the latest edit -- editing
      // an old expense shouldn't walk it past newer, unrelated entries that
      // happened in between. Kept sorting by the edit's own time before;
      // that's exactly what made an edited expense jump above whatever had
      // happened since, which read as the ledger reordering itself.
      _sortAt: first.created_at,
      // A residual gap can still show up against whichever row ends up
      // positioned directly ABOVE this one (an edit that crossed another,
      // unrelated transaction's position never fully reconciles against
      // that one specific neighbor) -- the gap check (renderTxnRow) skips
      // that pairing rather than flag a false alarm nothing is wrong about.
      _isMerged: true,
    }))
  })
  // Stashed on the array itself (not a second return value) so every
  // existing call site -- several of which immediately .sort() this result,
  // which mutates and returns the same array -- keeps seeing it with no
  // changes needed there.
  out._trailingEdits = trailingEdits
  return out
}

var REF_TYPE_LABELS = {
  expense: 'Expense',
  expense_refund: 'Refund',
  transfer: 'Transfer',
  issued: 'Issued',
  deducted: 'Deducted',
  collection: 'Collection',
  collection_cancel: 'Cancel',
  other_income: 'Other Income',
  other_income_cancel: 'Cancel',
  restro_collection: 'Restro Collection',
  restro_collection_cancel: 'Cancel',
  transfer_cancel: 'Transfer Cancel',
  opening: 'Opening',
  vendor_payment: 'Vendor Payment',
  vendor_deduction: 'Vendor Deduction',
  salary_payment: 'Salary Payment',
  salary_adjustment: 'Salary Adjustment',
  po_return: 'PO Return',
  ledger_reversal: 'Reversal',
  salary_payout_cancel: 'Salary Payout Cancel',
}

// The shape is shared and the tone is the kind's own — written once each,
// rather than a full class string per entry repeating the same seven words.
var CHIP = 'text-[10px] font-bold uppercase px-1.5 py-0.5 rounded border bg-white '
var CHIP_NEUTRAL = 'text-slate-700 border-slate-300'

// The hues these chips have always had — only the fill is gone.
var REF_TYPE_TONES = {
  expense: 'text-red-700 border-red-300',
  expense_refund: 'text-green-700 border-green-300',
  transfer: 'text-blue-700 border-blue-300',
  issued: 'text-purple-700 border-purple-300',
  deducted: 'text-orange-700 border-orange-300',
  collection: 'text-emerald-700 border-emerald-300',
  collection_cancel: 'text-rose-700 border-rose-300',
  other_income: 'text-emerald-700 border-emerald-300',
  other_income_cancel: 'text-rose-700 border-rose-300',
  restro_collection: 'text-teal-700 border-teal-300',
  restro_collection_cancel: 'text-rose-700 border-rose-300',
  transfer_cancel: 'text-rose-700 border-rose-300',
  opening: 'text-gray-700 border-gray-300',
  vendor_payment: 'text-red-700 border-red-300',
  vendor_deduction: 'text-amber-700 border-amber-300',
  salary_payment: 'text-red-700 border-red-300',
  salary_adjustment: 'text-amber-700 border-amber-300',
}

// The glyph and tint for a row's leading square. Same families as the chip
// above, so a row says the same thing twice in two ways — which is the point on
// a long ledger: the tile is what you scan, the chip is what you read.
var REF_TYPE_MARKS = {
  expense:           { icon: 'receipt',    tone: 'bg-red-50 text-red-600' },
  expense_refund:    { icon: 'undo',       tone: 'bg-green-50 text-green-600' },
  transfer:          { icon: 'transfer',   tone: 'bg-blue-50 text-blue-600' },
  issued:            { icon: 'plus',       tone: 'bg-purple-50 text-purple-600' },
  deducted:          { icon: 'minus',      tone: 'bg-orange-50 text-orange-600' },
  collection:        { icon: 'banknote',   tone: 'bg-emerald-50 text-emerald-600' },
  collection_cancel: { icon: 'close',      tone: 'bg-rose-50 text-rose-600' },
  other_income:      { icon: 'banknote',   tone: 'bg-emerald-50 text-emerald-600' },
  other_income_cancel: { icon: 'close',    tone: 'bg-rose-50 text-rose-600' },
  restro_collection: { icon: 'banknote',   tone: 'bg-teal-50 text-teal-600' },
  restro_collection_cancel: { icon: 'close', tone: 'bg-rose-50 text-rose-600' },
  transfer_cancel:   { icon: 'close',      tone: 'bg-rose-50 text-rose-600' },
  opening:           { icon: 'wallet',     tone: 'bg-slate-100 text-slate-500' },
  vendor_payment:    { icon: 'creditCard', tone: 'bg-red-50 text-red-600' },
  vendor_deduction:  { icon: 'creditCard', tone: 'bg-amber-50 text-amber-600' },
  salary_payment:    { icon: 'bank',       tone: 'bg-red-50 text-red-600' },
  salary_adjustment: { icon: 'bank',       tone: 'bg-amber-50 text-amber-600' },
}


// A reading of the period. The four of them are the same shape on purpose —
// they are four answers to one question, and giving each its own size or its
// own filled panel made them look like four unrelated facts.
// A figure. Not a control — these report, and reporting is all they do.
//
// Translucent, so the ruled ground shows through rather than being covered by
// an opaque panel. No backdrop blur: there can be a hundred of these surfaces
// on one page and blurring each one is a GPU layer apiece, where plain alpha is
// free.
function StatTile({ icon, tone, label, value, valueClass }) {
  return (
    <div className="flex items-center gap-3 px-3.5 py-3 bg-white/75 border border-slate-200 rounded-xl">
      <span className={'shrink-0 w-9 h-9 rounded-lg inline-flex items-center justify-center ' + tone}>
        <Icon name={icon} size={17} />
      </span>
      <div className="min-w-0">
        <p className="text-[11px] font-semibold text-slate-500 leading-none">{label}</p>
        <p className={'mt-1.5 text-[16px] font-bold tabular-nums leading-none ' + valueClass} data-notranslate>{value}</p>
      </div>
    </div>
  )
}

var TXN_SORTS = {
  latest: 'Latest',
  oldest: 'Oldest',
  amount: 'Highest amount',
}

// wallet_transactions rows created by pay_vendor/pay_employee — reference_id points at
// the ledger_entries row for that specific payment (proof images, deduction reason, etc.)
var PAYMENT_REF_TYPES = ['vendor_payment', 'vendor_deduction', 'salary_payment', 'salary_adjustment']

// A bank collection's specific receiving channel — distinct from the
// cash/bank split, which is already its own field.
var BANK_PAYMENT_TYPES = ['UPI', 'NEFT', 'HDFC Credit Card Machine', 'Paytm Credit Card Machine', 'Cheque']

// expenses.status — mirrors Ledgers.jsx's drill-view badges so an expense's
// acknowledgment state is visible here too, not just after drilling into the ledger.
var EXP_STATUS_LABELS = { recorded: 'Recorded', flagged: 'Resubmit', acknowledged: 'Acknowledged', deducted: 'Deducted' }
var EXP_STATUS_COLORS = {
  recorded: 'bg-amber-100 text-amber-700',
  flagged: 'bg-orange-100 text-orange-700',
  acknowledged: 'bg-green-100 text-green-700',
  deducted: 'bg-indigo-100 text-indigo-700',
}

function WalletManager({ profile, isAdmin, isAuditor, myWallet, walletBalance, onClose, onBalanceChange, onOpenExpense, onNavigateToExpenses, inAdmin, deepLinkTransferId }) {
  var permsNew = (profile && profile.permsNew) || []
  var canCreateTentativeEvent = hasPerm(permsNew, 'events.list.create_tentative')
  var canMarkChecked = hasPerm(permsNew, 'finance.wallet.mark_checked')
  // A second, independent checked-mark — Transfer and Vendor Payment rows
  // only — for a separate reviewer from whoever does the first check.
  var canMarkChecked2 = hasPerm(permsNew, 'finance.wallet.mark_checked2')
  var canMarkEntered = hasPerm(permsNew, 'finance.wallet.mark_entered')
  // Cancelling/rejecting a transfer used to be open to either party to it;
  // now admin/auditor or an explicit grant only — being the sender or
  // recipient no longer qualifies on its own.
  var canCancelTransfer = isAdmin || isAuditor || hasPerm(permsNew, 'finance.wallet.cancel_transfer')
  // Gates both the "Wallet Matched" button and the remove (×) control on a
  // marker it already added — the RPC itself additionally restricts delete
  // to the marker's own creator or admin/auditor, same rule as
  // fn_toggle_wallet_check2, so this client-side check only needs to decide
  // whether to show the control at all.
  var canMarkMatched = hasPerm(permsNew, 'finance.wallet.mark_matched')
  var canRestroCollection = isAdmin || isAuditor || hasPerm(permsNew, 'finance.wallet.restro_collection')
  var [checkingTxnId, setCheckingTxnId] = useState(null)
  var [checking2TxnId, setChecking2TxnId] = useState(null)
  var [checkingExpId, setCheckingExpId] = useState(null)
  var [enteringTxnId, setEnteringTxnId] = useState(null)
  var [enteringExpId, setEnteringExpId] = useState(null)
  // Which transaction rows have their allocation breakdown expanded —
  // expanded by default (it's usually what someone opened the row to see),
  // collapsed only once someone explicitly clicks to shrink it. The map
  // tracks the exception (collapsed), not the default.
  var [expandedTxnIds, setExpandedTxnIds] = useState({})
  function isTxnExpanded(id) { return expandAllTxns || expandedTxnIds[id] !== false }
  function toggleTxnExpanded(id, ev) {
    if (ev) ev.stopPropagation()
    setExpandedTxnIds(function (prev) { var next = Object.assign({}, prev); next[id] = !(prev[id] !== false); return next })
  }
  // Master override: when on, every row's allocation breakdown shows
  // regardless of its own entry in expandedTxnIds.
  var [expandAllTxns, setExpandAllTxns] = useState(false)
  // A transaction row for a deleted expense stays in the ledger for audit
  // (the debit already happened), but clutters the everyday view.
  // Defaults on: hiding a deleted expense also hides the refund that reverses
  // it (both share its reference_id, see getExportRows), and that pairing was
  // the exact thing that made an otherwise-correct balance look like broken
  // math (see the gap-note this screen now shows). Visible by default avoids
  // the false alarm; the checkbox still lets it be hidden for a quick read.
  var [showDeletedTxns, setShowDeletedTxns] = useState(true)
  var activeVenues = useReferenceData().venues.filter(function (v) { return v.active }).slice().sort(function (a, b) { return (a.code || '').localeCompare(b.code || '') })
  // events.venue_name is a plain LMS-synced text field with no venue_id —
  // matching it against this app's own venues master by name is the only way
  // to attach the venue's short code, and only works when the two actually
  // agree on the name.
  var venueCodeByName = {}
  useReferenceData().venues.forEach(function (v) { if (v.name && v.code) venueCodeByName[v.name.toLowerCase()] = v.code })
  function venueLabelWithCode(venueName) {
    if (!venueName) return venueName
    var code = venueCodeByName[venueName.toLowerCase()]
    return code ? code + ' — ' + venueName : venueName
  }
  var [walletView, setWalletView] = useState(null)
  var [allWallets, setAllWallets] = useState([])
  var [walletProfiles, setWalletProfiles] = useState({})
  var [selectedWallet, setSelectedWallet] = useState(null)
  // Wallet PIN locks (wallet_locks/wallet_unlock_sessions, migration 00296).
  // lockStatusMap is every currently-locked wallet (no balance, safe for
  // anyone to hold) -- myUnlocks is this viewer's own active unlock
  // sessions, the only thing that lets wallets_select/wt_select actually
  // return a locked wallet's real rows. walletView 'locked' is a 4th screen
  // alongside wallets/dashboard/transactions; lockedWalletId is which
  // wallet_id it's gating, since a locked wallet's real `selectedWallet`
  // row may not even be loadable yet.
  var [lockStatusMap, setLockStatusMap] = useState({})
  // True once the initial v_wallet_lock_status fetch has resolved at least
  // once -- the landing-view effect below waits on this before routing an
  // admin/auditor to 'wallets' or a narrow-viewport viewer to 'dashboard',
  // so a locked own-wallet is never shown a flash of either before the PIN
  // screen takes over.
  var [lockStatusLoaded, setLockStatusLoaded] = useState(false)
  var [myUnlocks, setMyUnlocks] = useState({})
  var [lockedWalletId, setLockedWalletId] = useState(null)
  var [pinInput, setPinInput] = useState('')
  var [pinError, setPinError] = useState('')
  var [pinBusy, setPinBusy] = useState(false)
  var [walletTxns, setWalletTxns] = useState([])
  // "Wallet Matched" checkpoints — a zero-amount separator in the same
  // transaction timeline, never a money movement. Fetched alongside
  // walletTxns (same user, same openWalletTxns lifecycle) but kept in its
  // own state so it never touches walletTxns itself — that keeps it out of
  // stats/CSV/PDF export, which all read walletTxns directly.
  var [walletMarkers, setWalletMarkers] = useState([])
  var [markerBusy, setMarkerBusy] = useState(false)
  var [txnFrom, setTxnFrom] = useState('')
  var [txnTo, setTxnTo] = useState('')
  var [txnRefType, setTxnRefType] = useState('')
  // Sorted here rather than in the query: the period is already capped at 500
  // rows and they are all in hand, so reordering them is free and does not cost
  // a round trip every time somebody changes their mind.
  var [txnSort, setTxnSort] = useState('latest')
  // Client-side search over the rows already loaded: expense type, description, amount.
  var [txnSearch, setTxnSearch] = useState('')

  // A busy wallet runs to five hundred rows, and each one of these carries
  // chips, thumbnails and an allocation block — so the browser was building
  // five hundred of them to show you the top twenty-five. Paging is done here
  // rather than in the query because the sort by amount, the deleted-expense
  // filter and the merge of an expense's several rows into one all need the
  // whole set in hand; a page fetched from the server would cut across them.
  var [txnPage, setTxnPage] = useState(0)
  var [txnPageSize, setTxnPageSize] = useState(25)
  var txnListRef = useRef(null)

  // Hold the page still while an overlay is open.
  //
  // These five are portalled straight to <body> rather than going through
  // BottomSheet, which is the only thing in this app that was locking the
  // page. So the page kept its scrollbar down the side of the overlay, and a
  // wheel over the dark ground scrolled the list behind it.
  //
  // The previous value is put back rather than cleared, because a sheet may be
  // holding its own lock underneath this one and clearing would let the page
  // go while that sheet is still up.
  var overlayOpen = !!(expenseDetailTarget || detailTarget || payDetailTarget || cancelTarget || enlargedWalletImg)
  useEffect(function () {
    if (!overlayOpen) return
    var previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return function () { document.body.style.overflow = previous }
  }, [overlayOpen])

  var [walletSearch, setWalletSearch] = useState('')
  var [walletRoleFilter, setWalletRoleFilter] = useState('')
  var [pdfBusy, setPdfBusy] = useState(false)
  var [walletBalanceState, setWalletBalanceState] = useState('all')
  var [walletPendingOnly, setWalletPendingOnly] = useState(false)
  var [walletSort, setWalletSort] = useState('name')
  var [walletPage, setWalletPage] = useState(0)
  var [walletPageSize, setWalletPageSize] = useState(30)
  var walletListRef = useRef(null)
  // Any of these changes the list, so page four of the old one is not a place
  // that exists any more.
  useEffect(function () { setWalletPage(0) },
    [walletSearch, walletRoleFilter, walletBalanceState, walletPendingOnly, walletSort])
  var [issueModal, setIssueModal] = useState(null)
  var [issueAmount, setIssueAmount] = useState('')
  var [issueDesc, setIssueDesc] = useState('')
  var [issueType, setIssueType] = useState('credit')
  var [issueSaving, setIssueSaving] = useState(false)
  var [bulkMode, setBulkMode] = useState(false)
  var [bulkSelected, setBulkSelected] = useState({})
  var [bulkAmount, setBulkAmount] = useState('')
  var [bulkDesc, setBulkDesc] = useState('')
  var [bulkSaving, setBulkSaving] = useState(false)
  var [bulkImage, setBulkImage] = useState(null)
  var [issueImage, setIssueImage] = useState(null)
  var [cameraFor, setCameraFor] = useState(null) // which photo slot the in-page camera is capturing for, or null
  var [receiveModal, setReceiveModal] = useState(null)
  var [receiveImage, setReceiveImage] = useState(null)
  var [receiveSaving, setReceiveSaving] = useState(false)
  var [enlargedWalletImg, setEnlargedWalletImg] = useState(null)
  useBackButtonClose(!!enlargedWalletImg, function () { setEnlargedWalletImg(null) })
  var [pendingIncoming, setPendingIncoming] = useState([])
  var [pendingOutgoing, setPendingOutgoing] = useState([])
  var [pendingIssues, setPendingIssues] = useState([])
  var [transferModal, setTransferModal] = useState(false)
  var [transferUsers, setTransferUsers] = useState([])
  var [transferTo, setTransferTo] = useState('')
  var [transferToBalance, setTransferToBalance] = useState(null)
  var [transferAmount, setTransferAmount] = useState('')
  var [transferDate, setTransferDate] = useState('')
  var [transferDesc, setTransferDesc] = useState('')
  var [transferImage, setTransferImage] = useState(null)
  var transferRec = useAudioRecorder()
  var [transferSaving, setTransferSaving] = useState(false)
  var [transferConfirmModal, setTransferConfirmModal] = useState(null)
  var [transferConfirmImage, setTransferConfirmImage] = useState(null)
  var transferConfirmRec = useAudioRecorder()
  var [transferConfirmSaving, setTransferConfirmSaving] = useState(false)
  var [transferParties, setTransferParties] = useState({})
  var [expenseRefs, setExpenseRefs] = useState({})
  // Resolved display labels for lookup-type sub-type extra fields, keyed 'source:id' → label.
  var [expLookupLabels, setExpLookupLabels] = useState({})
  // ledger_entries rows for PAYMENT_REF_TYPES txns, keyed by ledger_entries.id (== t.reference_id)
  // — carries .metadata (payment_images / deduction_image) for inline proof thumbnails.
  var [paymentRefs, setPaymentRefs] = useState({})
  // EPC back-links: wallet_tx_id → { epc, isCancel }. Populated by loadRecentTxns / openWalletTxns.
  var [epcRefs, setEpcRefs] = useState({})
  // events rows for 'collection' txns, keyed by t.reference_id (== events.id) —
  // carries guest name / session / date for the compact row, not just the detail modal.
  var [collectionEventRefs, setCollectionEventRefs] = useState({})
  var [cancelTarget, setCancelTarget] = useState(null)  // { txn, kind: 'collection' | 'epc' }
  useBackButtonClose(!!cancelTarget, function () { if (!cancelSaving) { setCancelTarget(null); setCancelReason('') } })
  var [cancelReason, setCancelReason] = useState('')
  var [cancelSaving, setCancelSaving] = useState(false)
  var [collectModal, setCollectModal] = useState(false)
  // Which kind of collection the sheet is logging — 'event' is the original
  // flow (pick a function, collect against its balance). 'other_income' is
  // money with no event behind it at all (interest, scrap sale, etc.).
  // 'restro' is the Restro outlets' own daily till reconciliation — see its
  // own state block below.
  var [collectKind, setCollectKind] = useState('event')
  var [incomeTypes, setIncomeTypes] = useState([])
  var [otherIncomeDate, setOtherIncomeDate] = useState(new Date().toISOString().split('T')[0])
  var [otherIncomeTypeId, setOtherIncomeTypeId] = useState('')
  var [otherIncomeAmount, setOtherIncomeAmount] = useState('')
  var [otherIncomeDesc, setOtherIncomeDesc] = useState('')
  var [otherIncomeMode, setOtherIncomeMode] = useState('')
  var [otherIncomeBankPaymentType, setOtherIncomeBankPaymentType] = useState('')
  var [otherIncomeImage, setOtherIncomeImage] = useState(null)
  var [otherIncomeSaving, setOtherIncomeSaving] = useState(false)
  var [otherIncomeMsg, setOtherIncomeMsg] = useState('')
  var [otherIncomeError, setOtherIncomeError] = useState('')
  // Department + Expense Type -- required for bank (posts a credit against
  // that expense type's own ledger, same mechanism a vendor-deduction
  // credit already uses), optional for cash.
  var [otherIncomeDeptId, setOtherIncomeDeptId] = useState('')
  var [otherIncomeExpTypeId, setOtherIncomeExpTypeId] = useState('')
  var [oiDepartments, setOiDepartments] = useState([])
  var [oiSubDepartments, setOiSubDepartments] = useState([])
  var [oiExpenseTypes, setOiExpenseTypes] = useState([])
  // Restro Collection — a Restro outlet's one daily till reconciliation
  // across every channel it actually takes money through. Only the Cash leg
  // ever touches the collector's wallet (same rule as every other collection
  // kind); Card/UPI/Zomato (Online+District)/Swiggy (Online+Dineout) post
  // straight to the location's own expense-type ledger via fn_wallet_collect_restro
  // (cost_transfers, same mechanism Other Income's bank mode already uses) —
  // no wallet step for those, there's nothing of the collector's to credit.
  var [restroLocation, setRestroLocation] = useState('')
  var [restroDate, setRestroDate] = useState(new Date().toISOString().split('T')[0])
  var [restroCash, setRestroCash] = useState('')
  var [restroCard, setRestroCard] = useState('')
  var [restroUpi, setRestroUpi] = useState('')
  var [restroZomatoOnline, setRestroZomatoOnline] = useState('')
  var [restroZomatoDistrict, setRestroZomatoDistrict] = useState('')
  var [restroSwiggyOnline, setRestroSwiggyOnline] = useState('')
  var [restroSwiggyDineout, setRestroSwiggyDineout] = useState('')
  var [restroDesc, setRestroDesc] = useState('')
  var [restroImage, setRestroImage] = useState(null)
  var [restroSaving, setRestroSaving] = useState(false)
  var [restroError, setRestroError] = useState('')
  var RESTRO_LOCATIONS = [
    { v: 'cafe_palam', label: 'Restro Cafe Palam' },
    { v: 'cafe_janakpuri', label: 'Cafe Janakpuri' },
  ]
  var [collectDate, setCollectDate] = useState('')
  var [collectEvents, setCollectEvents] = useState([])
  var [collectAllEventRows, setCollectAllEventRows] = useState([])
  var [collectFunctionsLoading, setCollectFunctionsLoading] = useState(false)
  var [collectEventId, setCollectEventId] = useState('')
  // Picking the event opens the balance and the rest of the form below the
  // fold of the sheet, so on a phone nothing appeared to happen. Run off the
  // id rather than from the picker's handler, because the block being
  // scrolled to does not exist until that state has committed — and it covers
  // the case where a date has exactly one event and selects it for you.
  var collectBalanceRef = useRef(null)
  useEffect(function () {
    if (collectEventId) scrollToTopOf(collectBalanceRef.current)
  }, [collectEventId])
  var [collectMode, setCollectMode] = useState('')
  var [collectBankPaymentType, setCollectBankPaymentType] = useState('')
  var [collectBalance, setCollectBalance] = useState(null)
  var [collectBalanceLoading, setCollectBalanceLoading] = useState(false)
  // What LMS itself has on record across every linked contract — a payment
  // entered straight into LMS by someone else, against ANY of them, is
  // otherwise invisible here. Fetched live (not synced/stored) since it's
  // only needed at the moment someone's about to collect against a specific
  // contract. Not read directly anywhere below — loadLmsPayments' own return
  // value (the local lmsRows) is what feeds collection history; this state
  // just mirrors it.
  var [lmsPayments, setLmsPayments] = useState(null)
  var [lmsPaymentsLoading, setLmsPaymentsLoading] = useState(false)
  var [lmsPaymentsError, setLmsPaymentsError] = useState('')
  // The combined LMS + Ambria Ops collection history for whichever
  // event_id(s) are in play (the whole linked-contract pool when one is
  // open, see resolveContractPool) — same idea as the Event Financials
  // screen's merged Transactions list, scaled down for this sheet.
  var [collectHistory, setCollectHistory] = useState(null)
  var [collectHistoryLoading, setCollectHistoryLoading] = useState(false)
  var [collectHistoryError, setCollectHistoryError] = useState('')
  var [collectHistoryOpen, setCollectHistoryOpen] = useState(false)
  var [showActualCash, setShowActualCash] = useState(false)
  var [collectAmount, setCollectAmount] = useState('')
  var [collectDesc, setCollectDesc] = useState('')
  // When the cash/bank actually changed hands — not when it's being
  // entered into the app, which could be days later. Defaults to today.
  var [collectTxnDate, setCollectTxnDate] = useState('')
  var [collectImage, setCollectImage] = useState(null)
  var [collectSaving, setCollectSaving] = useState(false)
  // Shown right after a successful collection, since the modal no longer
  // auto-closes (see submitCollection) — the pending balance below it is
  // the real confirmation, this is just "yes, that one went through."
  var [collectJustSaved, setCollectJustSaved] = useState(false)
  var collectVoice = useVoice()
  var [tentativeModal, setTentativeModal] = useState(false)
  var [tentativeGuestName, setTentativeGuestName] = useState('')
  var [tentativeVenue, setTentativeVenue] = useState('')
  var [tentativeVenueOther, setTentativeVenueOther] = useState('')
  var [tentativePax, setTentativePax] = useState('')
  var [tentativeFunctionType, setTentativeFunctionType] = useState('')
  var [tentativeSaving, setTentativeSaving] = useState(false)
  var [eventTypeOptions, setEventTypeOptions] = useState([])

  // ═══ one back control, not two ═══════════════════════════════════════════
  // The shell header already has an arrow, and it pops backNav. These views
  // are not routes — the same component swaps what it renders — so that arrow
  // used to leave the whole Wallet tab from any depth, and the page had to
  // carry its own button to step back one level. Two arrows, one above the
  // other, doing different things.
  //
  // Now going deeper registers a handler, so the shell arrow steps back the
  // way the page button did and the page button can go. Only on the phone:
  // the admin shell has a breadcrumb and no arrow, so there the page button
  // is still the only way out.
  var viewDepthRef = useRef('wallets')

  // Opening a wallet is a navigation, so the view switches on the click and
  // these fill it in behind. Two people opened in quick succession would
  // otherwise race — the slower first reply landing on top of the second — so
  // every open takes a ticket and only the current one is allowed to write.
  var txnReqRef = useRef(0)
  // Pending auto-relock timeouts, keyed by wallet_id. Scheduled off the real
  // unlocked_until from the DB (see scheduleRelock below) rather than only at
  // the moment of unlocking -- a timer set purely in submitUnlockPin is lost
  // the instant this component unmounts (navigating away from Wallet and
  // back, switching modules, etc.), since a stray setState from an orphaned
  // setTimeout on an unmounted component is just dropped. Re-scheduling off
  // the DB row every time loadLockState runs means the next mount always
  // re-arms the real remaining time, so the window actually ends without
  // needing a full page refresh to notice.
  var relockTimersRef = useRef({})
  var unmountedRef = useRef(false)
  useEffect(function () {
    return function () {
      unmountedRef.current = true
      Object.keys(relockTimersRef.current).forEach(function (wid) { clearTimeout(relockTimersRef.current[wid]) })
    }
  }, [])
  // Read inside the timeout below instead of closing over selectedWallet
  // directly -- scheduleRelock is a plain function re-created every render,
  // so a timer armed on one render would otherwise act on however
  // selectedWallet looked back then, not whatever it's since become.
  var selectedWalletRef = useRef(null)
  useEffect(function () { selectedWalletRef.current = selectedWallet }, [selectedWallet])
  function scheduleRelock(wid, untilIso) {
    if (relockTimersRef.current[wid]) clearTimeout(relockTimersRef.current[wid])
    var ms = Math.max(0, new Date(untilIso).getTime() - Date.now())
    relockTimersRef.current[wid] = setTimeout(function () {
      delete relockTimersRef.current[wid]
      setMyUnlocks(function (prev) {
        if (!(wid in prev)) return prev
        var n = Object.assign({}, prev); delete n[wid]; return n
      })
      // Only force the screen itself back to the PIN gate when this is the
      // wallet actually on screen -- a second wallet's own session expiring
      // in the background (e.g. an admin who unlocked two) must not yank the
      // viewer off whatever else they're currently looking at.
      if (selectedWalletRef.current && selectedWalletRef.current.id === wid) {
        setLockedWalletId(wid)
        setWalletView('locked')
      }
      // The admin "All Wallets" list is a one-time snapshot (loadAllWallets
      // only runs on mount) -- if it was fetched while this was still an
      // active unlock session, that row's real balance sits in allWallets
      // state untouched by RLS re-evaluating anything, since nothing ever
      // re-queries it. Refreshing here is what actually turns it back into
      // the Locked pill the instant the window lapses, instead of only on a
      // true remount/reload.
      if (isAdmin || isAuditor) loadAllWallets()
    }, ms)
  }
  // Same ticket pattern, for selectCollectFunction below — picking a
  // multi-linked-contract function then a plain single-contract one in quick
  // succession can otherwise let the slower first pick's balance/history
  // land on top of the second, faster one.
  var collectReqRef = useRef(0)
  // Same ticket pattern, for loadTransfers below -- switching from one
  // wallet to another before the first's Promise.all resolves could
  // otherwise let the first (now-stale) wallet's pending lists land on top
  // of the second, correct one.
  var transfersReqRef = useRef(0)
  var [txnsLoading, setTxnsLoading] = useState(false)
  useEffect(function () {
    var DEPTH = { wallets: 0, dashboard: 1, locked: 1, transactions: 2 }
    var prev = viewDepthRef.current
    viewDepthRef.current = walletView
    if (inAdmin) return
    if ((DEPTH[walletView] || 0) > (DEPTH[prev] || 0)) pushBack(function () { handleBack() })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletView, inAdmin])

  // Opening a wallet from row sixty left you sixty rows down the new screen:
  // the window keeps its scroll across a view swap, because nothing here
  // navigates — the same component just renders something else.
  //
  // Only on the way IN. Coming back to the list deliberately does not reset,
  // so you return to the row you tapped instead of the top of ninety.
  useEffect(function () {
    if (walletView === 'wallets') return
    try { window.scrollTo({ top: 0 }) } catch (e) { window.scrollTo(0, 0) }
  }, [walletView, selectedWallet && selectedWallet.id])

  useEffect(function () {
    // loadAllWallets() still runs unconditionally for admin/auditor (so the
    // list is ready the moment they reach it, whether that's immediately on
    // desktop or via the "All Wallets" button on a narrow viewport) -- but
    // walletView itself is no longer set eagerly here. The landing-view
    // effect below decides it once lockStatusLoaded (and, for a self-view
    // landing, myWallet) are known, so an admin/auditor whose own wallet is
    // locked never flashes 'wallets' or their own dashboard before the PIN
    // screen takes over.
    if (isAdmin || isAuditor) loadAllWallets()
    loadTransfers()
    loadLockState()
  }, [])

  // Every currently-locked wallet (no balance, safe for anyone) plus this
  // viewer's own active unlocks -- reloaded after a successful unlock too,
  // see submitUnlockPin.
  function loadLockState() {
    supabase.from('v_wallet_lock_status').select('wallet_id, user_id, is_locked').eq('is_locked', true)
      .then(function (res) {
        // A failed fetch must not read as "loaded, nothing locked" -- the
        // landing-view effect below trusts lockStatusLoaded+lockStatusMap to
        // decide whether to show the PIN screen at all, so marking this
        // loaded on an error would fail the gate open instead of closed.
        // Left un-set (never retried automatically) rather than guessed at;
        // logged the same way Wallet.jsx's own wallet-row fetch already is.
        if (res.error) { console.error('WALLET_LOCK_STATUS_FETCH_FAIL', res.error); return }
        if (unmountedRef.current) return
        var m = {}
        ;(res.data || []).forEach(function (r) { m[r.wallet_id] = r })
        setLockStatusMap(m)
        setLockStatusLoaded(true)
      })
    // .gt('unlocked_until', ...) -- rows aren't deleted when they simply
    // expire (only on PIN rotate/remove, migration 00296), so without this a
    // wallet unlocked once days ago would still come back here every mount
    // and immediately fire its relock timer (clamped to 0ms), yanking the
    // viewer onto that old wallet's PIN screen out of nowhere.
    supabase.from('wallet_unlock_sessions').select('wallet_id, unlocked_until').eq('unlocked_by', profile.id)
      .gt('unlocked_until', new Date().toISOString())
      .then(function (res) {
        if (unmountedRef.current) return
        var m = {}
        ;(res.data || []).forEach(function (r) {
          m[r.wallet_id] = r.unlocked_until
          scheduleRelock(r.wallet_id, r.unlocked_until)
        })
        setMyUnlocks(m)
      })
  }

  // True when wallet_id is locked and this viewer has no active (unexpired)
  // unlock session for it -- the exact condition wallets_select/wt_select
  // enforce server-side, mirrored here so the UI can gate to a PIN screen
  // instead of silently rendering an RLS-emptied dashboard.
  function isLockedForMe(walletId) {
    if (!walletId || !lockStatusMap[walletId]) return false
    var until = myUnlocks[walletId]
    return !(until && new Date(until) > new Date())
  }

  async function submitUnlockPin() {
    var wid = lockedWalletId || (selectedWallet && selectedWallet.id)
    if (!wid || !pinInput.trim() || pinBusy) return
    setPinBusy(true)
    setPinError('')
    var { data, error } = await supabase.rpc('fn_unlock_wallet', { p_wallet_id: wid, p_pin: pinInput.trim() })
    setPinBusy(false)
    if (error) { setPinError(error.message || 'Something went wrong -- try again'); return }
    if (!data) { setPinError('Wrong PIN'); setPinInput(''); return }
    setPinInput('')
    var until = new Date(Date.now() + 10 * 60 * 1000).toISOString()
    setMyUnlocks(function (prev) { var n = Object.assign({}, prev); n[wid] = until; return n })
    // RLS now actually permits this row -- refetch it for real instead of
    // reusing whatever stale/synthetic balance_paise (often 0, since
    // loadAllWallets falls back to 0 for a row it couldn't read) was lying
    // around in lockStatusMap/selectedWallet from before the unlock.
    var { data: freshWallet } = await supabase.from('wallets').select('id, user_id, balance_paise, updated_at').eq('id', wid).maybeSingle()
    if (unmountedRef.current) return
    var lockInfo = lockStatusMap[wid] || {}
    var target = freshWallet || (selectedWallet && selectedWallet.id === wid ? selectedWallet : { id: wid, user_id: lockInfo.user_id })
    setSelectedWallet(target)
    if (target.user_id === profile.id) refreshBalance()
    if (isAdmin || isAuditor) {
      setWalletView('transactions')
      openWalletTxns(target)
    } else {
      setWalletView('dashboard')
      loadRecentTxns(target)
    }
    if (walletView === 'wallets' || isAdmin || isAuditor) loadAllWallets()
    // Auto re-lock after 10 minutes. The RLS condition on wallets/
    // wallet_transactions expires at the same unlocked_until moment on its
    // own -- this timer is purely UX, so the screen swaps back to the PIN
    // gate in sync instead of leaving a now-inaccessible dashboard on screen.
    scheduleRelock(wid, until)
  }

  // Decides this viewer's landing screen exactly once -- walletView starts
  // null and nothing else in this file ever sets it back to null, so this
  // guard means the effect only ever acts on that first, undecided render,
  // never overriding a view the viewer has since navigated to themselves.
  // Whichever input (myWallet from the parent, lockStatusMap/lockStatusLoaded
  // from loadLockState above) resolves last is what finally triggers a
  // decision.
  //
  // Own-wallet-lock now gates EVERY role, not just non-admin/auditor --
  // previously an admin/auditor skipped straight to the admin "All Wallets"
  // list with no check of their own lock status at all, which is exactly how
  // an admin whose own wallet was locked could see (and act from) a screen
  // that should have required their PIN first.
  //
  // A narrow (mobile) viewport treats admin/auditor the same as any other
  // user: lands on their own wallet dashboard first, with an "All Wallets"
  // button to reach the admin list from there. Desktop keeps the admin list
  // as the default landing screen, same as before.
  useEffect(function () {
    if (walletView !== null) return

    var mobile = typeof window !== 'undefined' && window.innerWidth < 768
    var selfViewFirst = !(isAdmin || isAuditor) || mobile

    if (!selfViewFirst) {
      // Desktop admin/auditor -- still needs its own lock check before
      // reaching the list, just without ever landing on a personal
      // dashboard first. myWallet present (same precedence as the self-view
      // branch below) means RLS already lets this row through right now --
      // never locked, or an active unlock session already covers it -- so
      // this skips straight to the list without even waiting on
      // lockStatusLoaded in the common (not locked) case.
      if (myWallet) { setWalletView('wallets'); return }
      if (!lockStatusLoaded) return
      var mineDesktop = Object.keys(lockStatusMap).map(function (k) { return lockStatusMap[k] }).find(function (r) { return r.user_id === profile.id })
      if (mineDesktop) {
        setLockedWalletId(mineDesktop.wallet_id)
        setWalletView('locked')
      } else {
        setWalletView('wallets')
      }
      return
    }

    // Self-view landing (every non-admin/auditor, plus admin/auditor on a
    // narrow viewport). myWallet present -- whether it was never locked, or
    // an active unlock session already lets RLS return it -- wins over a
    // lockStatusMap check, so an already-unlocked session isn't sent back
    // through the PIN screen. Checked before lockStatusMap for that reason.
    if (myWallet) {
      setWalletProfiles(function (prev) { var n = Object.assign({}, prev); n[profile.id] = profile; return n })
      setSelectedWallet(myWallet)
      setWalletView('dashboard')
      loadRecentTxns(myWallet)
      return
    }

    // myWallet comes back null for a locked-and-not-yet-unlocked own wallet
    // (RLS hides the row -- see Wallet.jsx's own comment on this) just as
    // readily as for "genuinely no wallet row yet". v_wallet_lock_status is
    // how this tells the two apart.
    if (!lockStatusLoaded) return
    var mine = Object.keys(lockStatusMap).map(function (k) { return lockStatusMap[k] }).find(function (r) { return r.user_id === profile.id })
    if (mine) {
      setLockedWalletId(mine.wallet_id)
      setWalletView('locked')
    }
    // else: not locked, genuinely no wallet row -- nothing to route to yet;
    // stays on walletView === null until myWallet eventually resolves.
  }, [walletView, myWallet, lockStatusLoaded, lockStatusMap, isAdmin, isAuditor])

  // A transfer notification names a transfer, not a screen — it always means
  // "my own wallet, the transactions list, scrolled to this one" regardless
  // of role, so this doesn't branch on isAdmin the way the plain myWallet
  // effect above does.
  useEffect(function () {
    if (!deepLinkTransferId || !myWallet) return
    if (isLockedForMe(myWallet.id)) {
      setLockedWalletId(myWallet.id)
      setWalletView('locked')
      return
    }
    setWalletProfiles(function (prev) { var n = Object.assign({}, prev); n[profile.id] = profile; return n })
    openWalletTxns(myWallet, null, null, 'transfer')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deepLinkTransferId, myWallet])

  function refreshBalance() {
    supabase.from('wallets').select('balance_paise').eq('user_id', profile.id).maybeSingle()
      .then(function (res) {
        // A failed read (network, RLS) must not report a fabricated 0 --
        // that reads as "your balance is zero", not "this refresh failed".
        // Leave the last-known balance on screen and say so instead.
        if (res.error) { console.error('refreshBalance failed:', res.error.message); return }
        onBalanceChange(res.data?.balance_paise || 0)
      })
  }

  function refreshView() {
    if (walletView === 'dashboard' && selectedWallet) {
      loadRecentTxns(selectedWallet)
    } else if (walletView === 'transactions' && selectedWallet) {
      openWalletTxns(null)
    } else if (walletView === 'wallets') {
      loadAllWallets()
    }
  }

  // Resolve lookup-type extra fields (vendor/staff/category/venue/job-department pickers)
  // defined on each expense's sub-type into display labels, keyed 'source:id'.
  function resolveExpenseLookups(eMap) {
    var bySource = {}
    Object.keys(eMap).forEach(function (eid) {
      var e = eMap[eid]
      var fields = (e.expense_sub_types && e.expense_sub_types.extra_fields) || []
      var meta = e.metadata || {}
      fields.forEach(function (f) {
        if (f.type !== 'lookup' || !f.source) return
        var v = meta[f.key]
        if (!v) return
        if (!bySource[f.source]) bySource[f.source] = []
        if (bySource[f.source].indexOf(v) === -1) bySource[f.source].push(v)
      })
    })
    var sources = Object.keys(bySource)
    if (sources.length === 0) return
    Promise.all(sources.map(function (src) {
      var ids = bySource[src]
      if (src === 'vendors') {
        return supabase.from('vendors').select('id, name').in('id', ids)
          .then(function (r) { return { src: src, rows: (r.data || []).map(function (v) { return { id: String(v.id), label: v.name } }) } })
      }
      if (src === 'staff') {
        // Not .from('profiles') directly -- RLS there only lets a user read
        // their own row, and the staff member on someone else's expense is
        // usually not the viewer.
        return supabase.rpc('fn_profile_names', { p_ids: ids })
          .then(function (r) { return { src: src, rows: (r.data || []).map(function (p) { return { id: String(p.id), label: p.name || '—' } }) } })
      }
      if (src === 'job_departments') {
        return supabase.from('employees').select('id, full_name, employee_code').in('id', ids)
          .then(function (r) { return { src: src, rows: (r.data || []).map(function (e) { return { id: String(e.id), label: e.full_name + ' (' + e.employee_code + ')' } } ) } })
      }
      if (src === 'categories') {
        return supabase.from('categories').select('id, name').in('id', ids)
          .then(function (r) { return { src: src, rows: (r.data || []).map(function (c) { return { id: String(c.id), label: c.name } }) } })
      }
      if (src === 'venues') {
        return supabase.from('venues').select('id, code, name').in('id', ids)
          .then(function (r) { return { src: src, rows: (r.data || []).map(function (v) { return { id: String(v.id), label: v.code + ' — ' + v.name } }) } })
      }
      return Promise.resolve({ src: src, rows: [] })
    })).then(function (results) {
      var next = {}
      results.forEach(function (res) { res.rows.forEach(function (row) { next[res.src + ':' + row.id] = row.label }) })
      setExpLookupLabels(function (prev) { return Object.assign({}, prev, next) })
    }).catch(function () {})
  }

  async function loadRecentTxns(wallet) {
    if (!wallet) return
    // received_at is only ever set by confirm_wallet_receive -- NULL for
    // every transfer/expense/issue row. Ordering by it directly at the DB
    // level (as this used to) sorts every one of those NULLs ahead of any
    // real received_at (Postgres's default NULLS FIRST for DESC), so the
    // LIMIT 5 below the old .order() call cut the page off on an
    // essentially arbitrary 5 rows instead of the 5 most recent -- exactly
    // the rows this dashboard preview (previewTxns, fed by this function's
    // own setWalletTxns) is supposed to show. Fetch a wider page ordered by
    // the always-set created_at, then apply the real received_at||
    // created_at fallback ordering client-side (same pattern as
    // sortedTxns/previewTxns elsewhere in this file) before trimming to 5,
    // so a credit confirmed today but created earlier still surfaces.
    var { data } = await supabase.from('wallet_transactions')
      .select('*')
      .eq('wallet_id', wallet.id)
      .order('created_at', { ascending: false })
      .limit(30)
    var txns = (data || [])
      .sort(function (a, b) { return new Date(b.received_at || b.created_at) - new Date(a.received_at || a.created_at) })
      .slice(0, 5)
    var tRefIds = txns.filter(function (t) { return t.reference_type === 'transfer' && t.reference_id }).map(function (t) { return t.reference_id })
    if (tRefIds.length > 0) {
      var { data: tData } = await supabase.from('wallet_transfers').select('*').in('id', tRefIds)
      var tMap = {}
      var cpIds = {}
      ;(tData || []).forEach(function (tr) {
        tMap[tr.id] = tr
        if (tr.from_user_id) cpIds[tr.from_user_id] = true
        if (tr.to_user_id) cpIds[tr.to_user_id] = true
      })
      setTransferParties(function (prev) { return Object.assign({}, prev, tMap) })
      var cpArr = Object.keys(cpIds)
      if (cpArr.length > 0) {
        // fn_profile_names, not a direct select -- RLS on profiles only lets
        // a user read their own row, and a transfer counterparty is usually
        // someone else.
        var { data: pData } = await supabase.rpc('fn_profile_names', { p_ids: cpArr })
        var pMap = {}
        ;(pData || []).forEach(function (p) { pMap[p.id] = p })
        setWalletProfiles(function (prev) { return Object.assign({}, prev, pMap) })
      }
    }
    var expRefIds = txns.filter(function (tt) {
      return (tt.reference_type === 'expense' || tt.reference_type === 'expense_refund') && tt.reference_id
    }).map(function (tt) { return tt.reference_id })
    if (expRefIds.length > 0) {
      var expIdsNum = expRefIds.map(function (x) { return Number(x) }).filter(function (n) { return !isNaN(n) })
      var { data: eData } = await supabase.from('expenses')
        .select('id, description, amount_paise, expense_date, event_id, vendor_name, metadata, status, flag_reason, reviewed_by, reviewed_at, checked_by, checked_at, tally_entered_by, tally_entered_at, deleted_at, payment_cash_paise, payment_credit_paise, payment_credit_cash_paise, payment_credit_bank_paise, cash_due_date, bank_due_date, expense_types(name, icon), expense_sub_types(name, extra_fields), expense_allocations(department, amount_paise, expense_types(name), expense_sub_types(name))')
        .in('id', expIdsNum)
      var eMap = {}
      var evIds = {}
      ;(eData || []).forEach(function (e) {
        eMap[e.id] = e
        if (e.event_id) evIds[e.event_id] = true
      })
      var evArr = Object.keys(evIds)
      if (evArr.length > 0) {
        var { data: evData } = await supabase.from('events').select('id, event_name, client_name, venue_name, location').in('id', evArr)
        var evNameMap = {}
        // event_name alone is just the function TYPE ("Wedding") -- same
        // composed label this file already uses at the collection-detail
        // line below (client/venue/location), so two weddings don't both
        // just read "Wedding" here.
        ;(evData || []).forEach(function (ev) {
          evNameMap[ev.id] = [ev.event_name, ev.client_name, venueLabelWithCode(ev.venue_name), ev.location].filter(Boolean).join(' · ')
        })
        Object.keys(eMap).forEach(function (eid) {
          var ex = eMap[eid]
          if (ex.event_id && evNameMap[ex.event_id]) ex._event_name = evNameMap[ex.event_id]
        })
      }
      setExpenseRefs(function (prev) { return Object.assign({}, prev, eMap) })
      resolveExpenseLookups(eMap)
    }
    // EPC back-links: any wallet_txn whose id matches extra_plate_collections.wallet_tx_id OR .cancel_wallet_tx_id
    var txnIds = txns.map(function (tt) { return tt.id })
    if (txnIds.length > 0) {
      var { data: epcFwd } = await supabase.from('extra_plate_collections')
        .select('id, event_id, extras_charged, plates_returned, total_paise, discount_paise, payment_mode, status, collected_by, wallet_tx_id, cancel_wallet_tx_id, cancelled_reason')
        .in('wallet_tx_id', txnIds)
      var { data: epcRev } = await supabase.from('extra_plate_collections')
        .select('id, event_id, extras_charged, plates_returned, total_paise, discount_paise, payment_mode, status, collected_by, wallet_tx_id, cancel_wallet_tx_id, cancelled_reason')
        .in('cancel_wallet_tx_id', txnIds)
      var eMapEpc = {}
      ;(epcFwd || []).forEach(function (r) { if (r.wallet_tx_id) eMapEpc[r.wallet_tx_id] = { epc: r, isCancel: false } })
      ;(epcRev || []).forEach(function (r) { if (r.cancel_wallet_tx_id) eMapEpc[r.cancel_wallet_tx_id] = { epc: r, isCancel: true } })
      setEpcRefs(function (prev) { return Object.assign({}, prev, eMapEpc) })
    }
    setWalletTxns(txns)
  }

  function handleBack() {
    if (walletView === 'transactions' && (isAdmin || isAuditor)) {
      // Admin viewing own wallet: back to dashboard. Otherwise back to wallets list.
      if (selectedWallet && selectedWallet.user_id === profile.id) {
        setWalletView('dashboard')
        setTxnFrom('')
        setTxnTo('')
        loadRecentTxns(selectedWallet)
      } else {
        setWalletView('wallets')
        setSelectedWallet(null)
        setWalletTxns([])
        setTxnFrom('')
        setTxnTo('')
      }
    } else if (walletView === 'transactions' && !isAdmin && !isAuditor) {
      setWalletView('dashboard')
      setTxnFrom('')
      setTxnTo('')
      loadRecentTxns(selectedWallet)
    } else if (walletView === 'dashboard' && (isAdmin || isAuditor)) {
      setWalletView('wallets')
      setSelectedWallet(null)
      setWalletTxns([])
    } else if (walletView === 'locked') {
      if (isAdmin || isAuditor) {
        setWalletView('wallets')
        setSelectedWallet(null)
      } else {
        onClose()
      }
    } else {
      onClose()
    }
  }

  async function loadAllWallets() {
    var [wRes, pRes, pendRes, lockRes] = await Promise.all([
      supabase.from('wallets').select('id, user_id, balance_paise, updated_at'),
      supabase.from('profiles').select('id, name, email, role').eq('active', true).order('name'),
      supabase.from('wallet_transactions').select('wallet_id').eq('status', 'pending'),
      supabase.from('v_wallet_lock_status').select('wallet_id, user_id, is_locked').eq('is_locked', true),
    ])
    var pMap = {}
    ;(pRes.data || []).forEach(function (p) { pMap[p.id] = p })
    setWalletProfiles(pMap)
    var pendingMap = {}
    ;(pendRes.data || []).forEach(function (t) { pendingMap[t.wallet_id] = (pendingMap[t.wallet_id] || 0) + 1 })
    var lockedByUser = {}
    ;(lockRes.data || []).forEach(function (r) { lockedByUser[r.user_id] = r.wallet_id })
    var wMap = {}
    ;(wRes.data || []).forEach(function (w) { wMap[w.user_id] = w })
    var combined = (pRes.data || []).map(function (p) {
      var w = wMap[p.id]
      var lockedWid = lockedByUser[p.id]
      var wid = w?.id || lockedWid || 'no_wallet_' + p.id
      return {
        id: wid, user_id: p.id, balance_paise: w?.balance_paise || 0, updated_at: w?.updated_at || null,
        _hasWallet: !!w, _pendingCount: pendingMap[wid] || 0,
        // RLS already hides the real wallets row while locked-and-not-
        // unlocked -- w comes back undefined either for that reason or
        // because this person genuinely has no wallet. v_wallet_lock_status
        // (no RLS, no balance) is what tells the two apart.
        _locked: !w && !!lockedWid,
      }
    })
    setAllWallets(combined)
  }

  // Opening someone's wallet used to be eight database round trips in a row
  // — transactions, then transfers, then expenses, then the events those
  // expenses belong to, then ledger entries, then two plate-collection
  // lookups, then profiles — and the screen only changed after the last one
  // came back. So a click did nothing at all for a second or three.
  //
  // Now the view switches first and the data fills in behind it, and the
  // seven follow-up queries run in two parallel waves instead of a queue.
  // Only the transactions themselves have to arrive before anything else can
  // be asked for; the rest are independent of each other.
  async function openWalletTxns(wallet, from, to, refType) {
    if (wallet) setSelectedWallet(wallet)
    var wid = (wallet || selectedWallet)?.id
    if (!wid) return
    var ownerUserId = (wallet || selectedWallet)?.user_id

    var ticket = ++txnReqRef.current
    function current() { return txnReqRef.current === ticket }
    // A new person, or a new filter, is a new list — page five of the last
    // one means nothing here. But a plain in-place refresh (acknowledging an
    // expense, issuing cash, a transfer landing, etc. — every call site that
    // passes just `wallet=null` and nothing else) is the SAME list; jumping
    // back to page one every time something elsewhere changed was the actual
    // bug this comment used to justify.
    if (wallet || from !== undefined || to !== undefined || refType !== undefined) setTxnPage(0)

    if (wallet) {
      // Clear first: the transactions view is already mounted for the previous
      // person, and showing their rows under this person's name for a second
      // would be worse than showing nothing.
      setWalletTxns([])
      setWalletMarkers([])
      setTransferParties({})
      setExpenseRefs({})
      setPaymentRefs({})
      setEpcRefs({})
      setCollectionEventRefs({})
      // Same reasoning as the clears above -- now that Incoming/Outgoing/
      // Pending-Issue rows render for whichever wallet is selected (not just
      // the viewer's own), leaving the previous wallet's rows in state for
      // the loadTransfers() round-trip below would show live Confirm/Reject/
      // Cancel buttons against the WRONG person's real transfer/txn ids.
      setPendingIncoming([])
      setPendingOutgoing([])
      setPendingIssues([])
      // Register the mobile back-gesture's undo for this navigation — mirrors handleBack's
      // transactions→(dashboard|wallets) logic, but computed off the fresh `wallet` param
      // rather than component state (which hasn't committed the new view yet at this point).
      var isOwnWalletNav = wallet.user_id === profile.id
      var walletForUndo = wallet
      pushBack(function () {
        if (isOwnWalletNav) {
          setWalletView('dashboard')
          setTxnFrom('')
          setTxnTo('')
          loadRecentTxns(walletForUndo)
        } else {
          setWalletView('wallets')
          setSelectedWallet(null)
          setWalletTxns([])
          setTxnFrom('')
          setTxnTo('')
        }
      })
      setWalletView('transactions')
    }
    setTxnsLoading(true)
    // Independent of the transactions query below — a marker is its own
    // table, scoped to the wallet's owner, not to a real wallets row (which
    // the 'no_wallet_' synthetic-id case right below doesn't have yet).
    loadWalletMarkers(ownerUserId)
    // Re-scopes Incoming/Outgoing/Pending Issues to whoever's wallet this
    // navigation just opened -- without this, browsing into someone else's
    // wallet (admin/auditor) kept showing the VIEWER's own pending transfers
    // (or nothing, since the render gate below also requires owning the
    // wallet), never the person actually being looked at. loadTransfers
    // itself guards the 'no_wallet_' synthetic-id case, so wid is passed
    // through as-is here.
    if (wallet) loadTransfers(ownerUserId, wid)

    // loadAllWallets() invents a synthetic id ('no_wallet_' + user id) for a
    // profile that has never had a real wallets row — there's nothing in
    // wallet_transactions to query for it yet, and sending that placeholder
    // string into a uuid column fails loudly (invalid input syntax for type
    // uuid) the moment any filter re-runs this query.
    if (String(wid).indexOf('no_wallet_') === 0) {
      setWalletTxns([])
      setTxnsLoading(false)
      return
    }

    try {
      var query = supabase.from('wallet_transactions')
        .select('id, type, amount_paise, balance_after_paise, description, reference_type, reference_id, performed_by, created_at, issued_image_path, received_image_path, received_at, wallet_id, status, receipt_no, payment_mode, bank_payment_type, cancel_wallet_tx_id, cancelled_at, cancelled_by, cancelled_reason, checked_by, checked_at, checked2_by, checked2_at, tally_entered_by, tally_entered_at')
        .eq('wallet_id', wid)
        .order('created_at', { ascending: false })
        .limit(500)
      var f = from != null ? from : txnFrom
      var t = to != null ? to : txnTo
      var rt = refType != null ? refType : txnRefType
      // +05:30: the on-screen/PDF date for a row is formatted in IST (formatDate/
      // formatDateTime use the browser's local clock, which for this app is IST),
      // but a bare 'T00:00:00' literal is read by Postgres as UTC -- a transaction
      // timestamped 00:00-05:29 IST (still the previous UTC day) would otherwise
      // silently fall outside a filter that, on screen, looks like it should include it.
      // received_at, not created_at: everything else in this file (the
      // chrono sort, exportWalletPDF, sortedTxns) treats received_at as the
      // real "when did this land" column -- a credit issued before the
      // period but confirmed inside it (or vice versa) must filter the same
      // way it sorts, or the running balance jumps by that credit's amount
      // right at the period boundary with nothing on screen to explain it.
      // BUT received_at is only ever set for collection/plate rows (set at
      // insert) and pending credits (set later by confirm_wallet_receive) --
      // an ordinary debit (issue_money/deduct_money, 00253; wallet_self_debit)
      // never touches it, so it's NULL there. A plain .gte/.lte on received_at
      // excludes every such row outright (Postgres never matches NULL against
      // a range), which is exactly what the sort/display fallback
      // (received_at || created_at) exists to avoid -- so the query needs the
      // same fallback: match on received_at when it's set, else on created_at.
      if (f || t) {
        var fromIso = f ? f + 'T00:00:00+05:30' : null
        var toIso = t ? t + 'T23:59:59+05:30' : null
        var mainConds = []
        var fallbackConds = ['received_at.is.null']
        if (fromIso) { mainConds.push('received_at.gte.' + fromIso); fallbackConds.push('created_at.gte.' + fromIso) }
        if (toIso) { mainConds.push('received_at.lte.' + toIso); fallbackConds.push('created_at.lte.' + toIso) }
        var mainGroup = mainConds.length > 1 ? 'and(' + mainConds.join(',') + ')' : mainConds[0]
        query = query.or(mainGroup + ',and(' + fallbackConds.join(',') + ')')
      }
      // 'issued'/'deducted' aren't real reference_type values -- issue_money/
      // deduct_money (00253) always write reference_type NULL for an
      // admin-issued credit/debit, distinguished only by the `type` column.
      // Filtering .eq('reference_type', 'issued') matched nothing, ever.
      if (rt === 'issued') query = query.is('reference_type', null).eq('type', 'credit')
      else if (rt === 'deducted') query = query.is('reference_type', null).eq('type', 'debit')
      else if (rt) query = query.eq('reference_type', rt)
      var { data, error } = await query
      if (!current()) return
      if (error) { alert('Failed to load transactions: ' + error.message); setTxnsLoading(false); return }
      var txns = data || []
      var cpIds = {}
      txns.forEach(function (t) { if (t.checked_by) cpIds[t.checked_by] = true; if (t.checked2_by) cpIds[t.checked2_by] = true; if (t.tally_entered_by) cpIds[t.tally_entered_by] = true })

      var tRefIds = txns.filter(function (t) { return t.reference_type === 'transfer' && t.reference_id }).map(function (t) { return t.reference_id })
      var expRefIds = txns.filter(function (tt) {
        return (tt.reference_type === 'expense' || tt.reference_type === 'expense_refund') && tt.reference_id
      }).map(function (tt) { return tt.reference_id })
      var expIdsNum = expRefIds.map(function (x) { return Number(x) }).filter(function (n) { return !isNaN(n) })
      var payRefIds = txns.filter(function (tt) {
        return PAYMENT_REF_TYPES.indexOf(tt.reference_type) !== -1 && tt.reference_id
      }).map(function (tt) { return tt.reference_id })
      var collRefIds = txns.filter(function (tt) { return tt.reference_type === 'collection' && tt.reference_id })
        .map(function (tt) { return Number(tt.reference_id) }).filter(function (n) { return !isNaN(n) })
      var txnIds = txns.map(function (tt) { return tt.id })

      var EPC_COLS = 'id, event_id, extras_charged, plates_returned, total_paise, discount_paise, payment_mode, status, collected_by, wallet_tx_id, cancel_wallet_tx_id, cancelled_reason'
      var none = Promise.resolve({ data: [] })

      // Wave one. Nothing here needs anything from anything else here.
      var wave = await Promise.all([
        tRefIds.length > 0
          ? supabase.from('wallet_transfers').select('*').in('id', tRefIds)
          : none,
        expIdsNum.length > 0
          ? supabase.from('expenses')
              .select('id, description, amount_paise, expense_date, event_id, vendor_name, metadata, status, flag_reason, reviewed_by, reviewed_at, checked_by, checked_at, tally_entered_by, tally_entered_at, acknowledged_by, acknowledged_at, deleted_at, deleted_by, delete_reason, receipt_path, receipt_paths, payment_cash_paise, payment_credit_paise, payment_credit_cash_paise, payment_credit_bank_paise, cash_due_date, bank_due_date, expense_types(name, icon), expense_sub_types(name, extra_fields), expense_allocations(department, amount_paise, expense_types(name), expense_sub_types(name))')
              .in('id', expIdsNum)
          : none,
        // Matched on ref_id, not id — see openPaymentDetail for why.
        payRefIds.length > 0
          ? supabase.from('ledger_entries').select('id, ref_id, metadata').in('ref_id', payRefIds)
          : none,
        // EPC back-links: any wallet_txn whose id matches extra_plate_collections.wallet_tx_id OR .cancel_wallet_tx_id
        txnIds.length > 0
          ? supabase.from('extra_plate_collections').select(EPC_COLS).in('wallet_tx_id', txnIds)
          : none,
        txnIds.length > 0
          ? supabase.from('extra_plate_collections').select(EPC_COLS).in('cancel_wallet_tx_id', txnIds)
          : none,
        collRefIds.length > 0
          ? supabase.from('events').select('id, client_name, session, function_date, event_name, venue_name, location').in('id', collRefIds)
          : none,
      ])
      if (!current()) return

      var tData = wave[0].data
      var eData = wave[1].data
      var leData = wave[2].data
      var epcFwd = wave[3].data
      var epcRev = wave[4].data
      var collEvData = wave[5].data

      var collEvMap = {}
      ;(collEvData || []).forEach(function (ce) { collEvMap[String(ce.id)] = ce })
      setCollectionEventRefs(collEvMap)

      var tMap = {}
      ;(tData || []).forEach(function (tr) {
        tMap[tr.id] = tr
        if (tr.from_user_id) cpIds[tr.from_user_id] = true
        if (tr.to_user_id) cpIds[tr.to_user_id] = true
      })
      setTransferParties(tMap)

      // Enrich expense + refund refs with type / sub-type / dept / event for finance context.
      var eMap = {}
      var evIds = {}
      ;(eData || []).forEach(function (e) {
        eMap[e.id] = e
        if (e.event_id) evIds[e.event_id] = true
        if (e.checked_by) cpIds[e.checked_by] = true
        if (e.tally_entered_by) cpIds[e.tally_entered_by] = true
        if (e.acknowledged_by) cpIds[e.acknowledged_by] = true
        if (e.reviewed_by) cpIds[e.reviewed_by] = true
        if (e.deleted_by) cpIds[e.deleted_by] = true
      })
      setExpenseRefs(eMap)
      if (eData && eData.length > 0) resolveExpenseLookups(eMap)

      var leMap = {}
      ;(leData || []).forEach(function (le) { leMap[le.ref_id] = le })
      setPaymentRefs(leMap)

      var eMapEpc = {}
      ;(epcFwd || []).forEach(function (r) { if (r.wallet_tx_id) eMapEpc[r.wallet_tx_id] = { epc: r, isCancel: false } })
      ;(epcRev || []).forEach(function (r) { if (r.cancel_wallet_tx_id) eMapEpc[r.cancel_wallet_tx_id] = { epc: r, isCancel: true } })
      setEpcRefs(eMapEpc)

      // The rows go up with wave one, not before it. The deleted-expense
      // filter reads expenseRefs, so posting them a round trip earlier would
      // show every deleted row and then take it away again as the refs
      // landed — rows disappearing under the reader is worse than one more
      // moment of "Loading".
      setWalletTxns(txns)

      // Wave two. The event names need the expenses; the counterparty names
      // need every checked_by and both sides of every transfer, so both of
      // these had to wait for wave one — but not for each other.
      var evArr = Object.keys(evIds)
      // Ensure counterparty profile names load (needed on non-admin own-wallet view).
      var missing = Object.keys(cpIds).filter(function (id) { return !walletProfiles[id] })
      if (evArr.length > 0 || missing.length > 0) {
        var wave2 = await Promise.all([
          evArr.length > 0 ? supabase.from('events').select('id, event_name, client_name, venue_name, location').in('id', evArr) : none,
          // fn_profile_names, not a direct select -- RLS on profiles only lets
          // a user read their own row, which is exactly what this "needed on
          // non-admin own-wallet view" case is for.
          missing.length > 0 ? supabase.rpc('fn_profile_names', { p_ids: missing }) : none,
        ])
        if (!current()) return

        var evNameMap = {}
        // Same composed label as the wave-one fetch above -- event_name
        // alone is just the function type, not which function.
        ;(wave2[0].data || []).forEach(function (ev) {
          evNameMap[ev.id] = [ev.event_name, ev.client_name, venueLabelWithCode(ev.venue_name), ev.location].filter(Boolean).join(' · ')
        })
        if (Object.keys(evNameMap).length > 0) {
          setExpenseRefs(function (prev) {
            var next = {}
            Object.keys(prev).forEach(function (eid) {
              var ex = prev[eid]
              next[eid] = (ex.event_id && evNameMap[ex.event_id])
                ? Object.assign({}, ex, { _event_name: evNameMap[ex.event_id] })
                : ex
            })
            return next
          })
        }

        var pMap = {}
        ;(wave2[1].data || []).forEach(function (p) { pMap[p.id] = p })
        if (Object.keys(pMap).length > 0) {
          setWalletProfiles(function (prev) { return Object.assign({}, prev, pMap) })
        }
      }
    } finally {
      if (current()) setTxnsLoading(false)
    }
  }

  async function issuePoints() {
    if (issueSaving || !issueModal || !issueAmount || Number(issueAmount) <= 0) return
    // Image mandatory on credit (issue). Debit unchanged.
    if (issueType !== 'debit' && !issueImage) {
      alert('Receipt image is required when issuing points.')
      return
    }
    stopAllVoice()
    setIssueSaving(true)
    var amountRupees = Math.round(Number(issueAmount) * 100)
    var rpcName = issueType === 'debit' ? 'deduct_money' : 'issue_money'
    var defaultDesc = issueType === 'debit' ? 'Points deducted by admin' : 'Points issued by admin'
    var imagePath = null
    if (issueImage) {
      var iF = await prepUpload(issueImage, 100)
      var ext = iF.name.split('.').pop()
      var path = 'wallet/issued/' + issueModal.user_id + '_' + Date.now() + '.' + ext
      var { error: upErr } = await supabase.storage.from('receipts').upload(path, iF, { upsert: true })
      if (upErr) { alert('Image upload failed: ' + upErr.message); setIssueSaving(false); return }
      imagePath = path
    }
    var { data: newTxnId, error } = await supabase.rpc(rpcName, {
      p_user_id: issueModal.user_id,
      p_amount_paise: amountRupees,
      p_description: issueDesc.trim() || defaultDesc,
    })
    if (error) { alert((issueType === 'debit' ? 'Deduct' : 'Issue') + ' failed: ' + error.message); setIssueSaving(false); return }
    if (imagePath && newTxnId) {
      var { error: imgLinkErr } = await supabase.from('wallet_transactions').update({ issued_image_path: imagePath }).eq('id', newTxnId)
      // The money already moved (the RPC above succeeded) -- this only
      // links the already-uploaded proof photo to that transaction, so a
      // failure here can't roll back the issue/deduct. It silently left
      // a "receipt required" transaction with no receipt attached, with
      // nothing telling the admin to go back and fix it.
      if (imgLinkErr) alert('Issued, but the receipt photo could not be attached: ' + imgLinkErr.message + ' — please attach it manually.')
    }
    var logAction = issueType === 'debit' ? 'WALLET_DEDUCT' : 'WALLET_ISSUE'
    try { await logActivity(logAction, (walletProfiles[issueModal.user_id]?.name || '—') + ' | ' + formatPoints(amountRupees) + ' | ' + (issueDesc.trim() || '—')) } catch (_) {}
    setIssueModal(null)
    setIssueAmount('')
    setIssueDesc('')
    setIssueImage(null)
    setIssueSaving(false)
    loadAllWallets()
    refreshBalance()
    refreshView()
  }

  async function confirmReceive() {
    if (receiveSaving || !receiveModal) return
    setReceiveSaving(true)
    var imagePath = null
    if (receiveImage) {
      var rF = await prepUpload(receiveImage, 100)
      var ext = rF.name.split('.').pop()
      var path = 'wallet/received/' + profile.id + '_' + Date.now() + '.' + ext
      var { error: upErr } = await supabase.storage.from('receipts').upload(path, rF, { upsert: true })
      if (upErr) { alert('Image upload failed: ' + upErr.message); setReceiveSaving(false); return }
      imagePath = path
    }
    var { error } = await supabase.rpc('confirm_wallet_receive', {
      p_txn_id: receiveModal.id,
      p_received_image: imagePath,
    })
    if (error) { alert('Confirm failed: ' + error.message); setReceiveSaving(false); return }
    try { await logActivity('WALLET_RECEIVE_CONFIRM', formatPoints(Math.abs(receiveModal.amount_paise)) + ' | Txn #' + receiveModal.id) } catch (_) {}
    setReceiveModal(null)
    setReceiveImage(null)
    setReceiveSaving(false)
    refreshBalance()
    loadTransfers()
    refreshView()
  }

  // Scoped to whichever wallet is actually being looked at, not hardcoded to
  // the logged-in viewer -- an admin/auditor browsing into someone else's
  // wallet (openWalletTxns) needs THEIR pending incoming/outgoing/issues, not
  // the viewer's own (which is what every no-arg call site used to reload,
  // including after an admin's own Reject/Cancel action on someone else's
  // transfer -- that silently refreshed the wrong person's lists and left
  // the one just acted on looking unchanged until a full page reload).
  // Explicit args are only ever passed by openWalletTxns; every other call
  // site keeps calling this with no args and now correctly follows
  // selectedWallet instead of always falling back to the viewer.
  async function loadTransfers(forUserId, forWalletId) {
    var ticket = ++transfersReqRef.current
    var uid = forUserId || (selectedWallet ? selectedWallet.user_id : profile.id)
    var wid = forWalletId !== undefined ? forWalletId : (selectedWallet ? selectedWallet.id : myWallet?.id)
    // A synthetic 'no_wallet_' id (loadAllWallets' placeholder for a profile
    // with no real wallets row yet) isn't a real uuid -- same guard
    // openWalletTxns applies at its own call site, done here too so every
    // no-arg caller (there are several) gets it for free instead of erroring
    // against wallet_transactions silently.
    if (wid != null && String(wid).indexOf('no_wallet_') === 0) wid = null
    var [incRes, outRes, issRes] = await Promise.all([
      supabase.from('wallet_transfers').select('id, from_user_id, amount_paise, description, sender_image_path, status, created_at').eq('to_user_id', uid).eq('status', 'pending').order('created_at', { ascending: false }),
      supabase.from('wallet_transfers').select('id, to_user_id, amount_paise, description, sender_image_path, status, created_at').eq('from_user_id', uid).eq('status', 'pending').order('created_at', { ascending: false }),
      wid
        ? supabase.from('wallet_transactions').select('id, type, amount_paise, description, performed_by, created_at, issued_image_path, wallet_id, status, reference_type').eq('wallet_id', wid).eq('status', 'pending').eq('type', 'credit').is('reference_type', null).order('created_at', { ascending: false })
        : Promise.resolve({ data: [] }),
    ])
    var inc = incRes.data || []
    var out = outRes.data || []
    var uids = []
    inc.forEach(function (t) { if (uids.indexOf(t.from_user_id) === -1) uids.push(t.from_user_id) })
    out.forEach(function (t) { if (uids.indexOf(t.to_user_id) === -1) uids.push(t.to_user_id) })
    if (uids.length > 0) {
      var { data: names } = await supabase.rpc('get_profile_names', { p_ids: uids })
      var nMap = {}
      ;(names || []).forEach(function (n) { nMap[n.id] = n.name })
      inc = inc.map(function (t) { return Object.assign({}, t, { _fromName: nMap[t.from_user_id] || '—' }) })
      out = out.map(function (t) { return Object.assign({}, t, { _toName: nMap[t.to_user_id] || '—' }) })
    }
    if (transfersReqRef.current !== ticket) return
    setPendingIncoming(inc)
    setPendingOutgoing(out)
    setPendingIssues(issRes.data || [])
  }

  async function openTransferModal() {
    setTransferModal(true)
    setTransferTo('')
    setTransferToBalance(null)
    setTransferAmount('')
    setTransferDate(toYMD(new Date()))
    setTransferDesc('')
    setTransferImage(null)
    transferRec.cancel()
    if (transferUsers.length === 0) {
      var { data } = await supabase.rpc('get_transfer_users')
      setTransferUsers(data || [])
    }
  }

  useEffect(function () {
    if (!transferTo) { setTransferToBalance(null); return }
    var cancelled = false
    setTransferToBalance(undefined)  // loading
    supabase.from('wallets').select('balance_paise').eq('user_id', transferTo).maybeSingle().then(function (res) {
      if (!cancelled) setTransferToBalance(res.data?.balance_paise || 0)
    })
    return function () { cancelled = true }
  }, [transferTo])

  async function initiateTransfer() {
    if (transferSaving || !transferTo || !transferAmount || Number(transferAmount) <= 0 || !transferDate) return
    stopAllVoice()
    setTransferSaving(true)
    var amountRupees = Math.round(Number(transferAmount) * 100)
    var imagePath = null
    if (transferImage) {
      var tF = await prepUpload(transferImage, 100)
      var ext = tF.name.split('.').pop()
      var path = 'wallet/transfer/' + profile.id + '_' + Date.now() + '.' + ext
      var { error: upErr } = await supabase.storage.from('receipts').upload(path, tF, { upsert: true })
      if (upErr) { alert('Image upload failed: ' + upErr.message); setTransferSaving(false); return }
      imagePath = path
    } else if (transferRec.blob) {
      var path2 = 'wallet/transfer/' + profile.id + '_' + Date.now() + '_voice.webm'
      var { error: upErr2 } = await supabase.storage.from('receipts').upload(path2, transferRec.blob, { contentType: 'audio/webm', upsert: true })
      if (upErr2) { alert('Voice note upload failed: ' + upErr2.message); setTransferSaving(false); return }
      imagePath = path2
    }
    var toName = (transferUsers.find(function (u) { return u.id === transferTo }) || {}).name || '—'
    var { data: tid, error } = await supabase.rpc('initiate_transfer', {
      p_to_user_id: transferTo,
      p_amount_paise: amountRupees,
      p_description: (transferDesc.trim() || 'Cash transfer') + ' → ' + toName,
      p_sender_image: imagePath,
      p_transfer_date: transferDate || null,
    })
    if (error) { alert('Transfer failed: ' + error.message); setTransferSaving(false); return }
    try { await logActivity('WALLET_TRANSFER', toName + ' | ' + formatPoints(amountRupees)) } catch (_) {}
    setTransferModal(false)
    setTransferSaving(false)
    transferRec.cancel()
    refreshBalance()
    loadTransfers()
    refreshView()
  }

  async function confirmTransferReceive() {
    if (transferConfirmSaving || !transferConfirmModal) return
    setTransferConfirmSaving(true)
    var imagePath = null
    if (transferConfirmImage) {
      var tcF = await prepUpload(transferConfirmImage, 100)
      var ext = tcF.name.split('.').pop()
      var path = 'wallet/transfer/' + profile.id + '_recv_' + Date.now() + '.' + ext
      var { error: upErr } = await supabase.storage.from('receipts').upload(path, tcF, { upsert: true })
      if (upErr) { alert('Image upload failed: ' + upErr.message); setTransferConfirmSaving(false); return }
      imagePath = path
    } else if (transferConfirmRec.blob) {
      var path2c = 'wallet/transfer/' + profile.id + '_recv_' + Date.now() + '_voice.webm'
      var { error: upErr2c } = await supabase.storage.from('receipts').upload(path2c, transferConfirmRec.blob, { contentType: 'audio/webm', upsert: true })
      if (upErr2c) { alert('Voice note upload failed: ' + upErr2c.message); setTransferConfirmSaving(false); return }
      imagePath = path2c
    }
    var { error } = await supabase.rpc('confirm_transfer', {
      p_transfer_id: transferConfirmModal.id,
      p_receiver_image: imagePath,
    })
    if (error) { alert('Confirm failed: ' + error.message); setTransferConfirmSaving(false); return }
    try { await logActivity('WALLET_TRANSFER_CONFIRM', formatPoints(transferConfirmModal.amount_paise) + ' from ' + (transferConfirmModal._fromName || '—')) } catch (_) {}
    setTransferConfirmModal(null)
    setTransferConfirmImage(null)
    transferConfirmRec.cancel()
    setTransferConfirmSaving(false)
    refreshBalance()
    loadTransfers()
    refreshView()
  }

  // One query, independent of the big openWalletTxns pipeline above — markers
  // live in their own table and don't need any of walletTxns' expense/
  // transfer/collection enrichment. Resolves creator names through the same
  // fn_profile_names path the rest of this file uses (RLS on profiles only
  // lets a user read their own row), skipping ids walletProfiles already has.
  async function loadWalletMarkers(userId) {
    if (!userId) { setWalletMarkers([]); return }
    var { data, error } = await supabase.from('wallet_reconciliation_markers')
      .select('id, created_by, created_at')
      .eq('user_id', userId)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
    if (error) { setWalletMarkers([]); return }
    var rows = data || []
    setWalletMarkers(rows)
    var seen = {}
    var missing = rows.map(function (m) { return m.created_by }).filter(function (id) {
      if (!id || seen[id] || walletProfiles[id]) return false
      seen[id] = true
      return true
    })
    if (missing.length > 0) {
      var { data: pData } = await supabase.rpc('fn_profile_names', { p_ids: missing })
      var pMap = {}
      ;(pData || []).forEach(function (p) { pMap[p.id] = p })
      setWalletProfiles(function (prev) { return Object.assign({}, prev, pMap) })
    }
  }

  // Button handler — adds a checkpoint for the currently open wallet.
  // anchorIso: when given, the marker lands at that exact instant instead of
  // now() — see markBalancedUpToHere, which computes it as the midpoint
  // between a specific row and whichever one is chronologically next, so a
  // checkpoint can be dropped at any point in the history, not just the top.
  async function addWalletMatchedMarker(anchorIso) {
    if (!selectedWallet || markerBusy) return
    var uName = (walletProfiles[selectedWallet.user_id] && walletProfiles[selectedWallet.user_id].name) || 'this user'
    var msg = anchorIso
      ? 'Mark ' + uName + '’s wallet as matched up to this entry? This adds a checkpoint row to the transaction history — it’s not a money movement, and can be removed later if added by mistake.'
      : 'Mark ' + uName + '’s wallet as matched up to now? This adds a checkpoint row to the transaction history — it’s not a money movement, and can be removed later if added by mistake.'
    if (!(await appConfirm(msg))) return
    setMarkerBusy(true)
    var params = { p_user_id: selectedWallet.user_id }
    if (anchorIso) params.p_anchor_at = anchorIso
    var { error } = await supabase.rpc('fn_add_wallet_matched_marker', params)
    setMarkerBusy(false)
    if (error) { alert('Could not add marker: ' + error.message); return }
    loadWalletMarkers(selectedWallet.user_id)
  }

  // Finds where t sits in the already-sorted list (by reference — t is one
  // of sortedTxns' own elements, merges included) and places the new marker
  // at the midpoint between it and whichever row is chronologically next —
  // so it lands in that exact gap regardless of real timestamp collisions,
  // and regardless of which direction the list is currently sorted in.
  function markBalancedUpToHere(t) {
    if (!selectedWallet || markerBusy) return
    var idx = sortedTxns.indexOf(t)
    if (idx === -1) return
    var anchorMs = new Date(t._sortAt || t.received_at || t.created_at).getTime()
    // The checkpoint has to land NEWER than t, not older — the existing
    // top-of-list marker (always now(), the newest possible instant) already
    // establishes the convention that a checkpoint sits ABOVE whatever it
    // covers, with everything below/older than it read as reconciled. Landing
    // below t instead would put t itself above the checkpoint, i.e. NOT
    // covered by the very click that was meant to cover it. "Newer neighbor"
    // flips with the list's own sort direction.
    var neighbor = txnSort === 'oldest' ? sortedTxns[idx + 1] : sortedTxns[idx - 1]
    var anchorIso
    if (neighbor) {
      var neighborMs = new Date(neighbor._sortAt || neighbor.received_at || neighbor.created_at).getTime()
      anchorIso = new Date(Math.floor((anchorMs + neighborMs) / 2)).toISOString()
    } else {
      anchorIso = new Date(anchorMs + 1).toISOString()
    }
    addWalletMatchedMarker(anchorIso)
  }

  // Row-level remove (×) — the RPC itself re-checks that this is either the
  // marker's own creator or an admin/auditor (fn_delete_wallet_matched_marker,
  // same rule as fn_toggle_wallet_check2's un-check), so a rejected call here
  // just surfaces that message rather than re-deriving the same check.
  async function deleteWalletMatchedMarker(marker) {
    if (!(await appConfirm('Remove this "Wallet Matched" checkpoint? This only removes the marker — no transactions or balances are affected.'))) return
    var { error } = await supabase.rpc('fn_delete_wallet_matched_marker', { p_marker_id: marker.id })
    if (error) { alert('Could not remove marker: ' + error.message); return }
    setWalletMarkers(function (prev) { return prev.filter(function (x) { return x.id !== marker.id }) })
  }

  async function cancelTransfer(t) {
    // Nothing is deducted from the sender until the recipient confirms
    // (initiate_transfer no longer debits), so a still-pending transfer has
    // nothing to "refund" — this just voids the request.
    if (!(await appConfirm('Cancel this transfer of ' + formatPoints(t.amount_paise) + '? Nothing has been deducted from your wallet yet.'))) return
    var { error } = await supabase.rpc('cancel_transfer', { p_transfer_id: t.id })
    if (error) { alert('Cancel failed: ' + error.message); return }
    try { await logActivity('WALLET_TRANSFER_CANCEL', formatPoints(t.amount_paise)) } catch (_) {}
    refreshBalance()
    loadTransfers()
  }

  async function toggleWalletCheck(t) {
    if (checkingTxnId) return
    setCheckingTxnId(t.id)
    var { data, error } = await supabase.rpc('fn_toggle_wallet_check', { p_transaction_id: t.id })
    setCheckingTxnId(null)
    if (error) { alert('Could not update: ' + error.message); return }
    var nowChecked = !!data
    var checkPatch = { checked_by: nowChecked ? profile.id : null, checked_at: nowChecked ? new Date().toISOString() : null }
    setWalletTxns(function (prev) { return prev.map(function (x) { return x.id === t.id ? Object.assign({}, x, checkPatch) : x }) })
    // The payment-detail modal holds its own snapshot of this row (payDetailTarget.txn),
    // separate from the walletTxns list it was opened from — without this it kept
    // showing the pre-toggle state until the modal was closed and reopened.
    setPayDetailTarget(function (prev) { return prev && prev.txn.id === t.id ? Object.assign({}, prev, { txn: Object.assign({}, prev.txn, checkPatch) }) : prev })
    if (nowChecked && profile && profile.id) {
      setWalletProfiles(function (prev) {
        if (prev[profile.id]) return prev
        var next = Object.assign({}, prev); next[profile.id] = { id: profile.id, name: profile.name }; return next
      })
    }
  }

  // The second, independent checked-mark — Transfer/Vendor Payment rows
  // only, gated by its own permission (finance.wallet.mark_checked2) so a
  // different reviewer than the first check can do this one.
  async function toggleWalletCheck2(t) {
    if (checking2TxnId) return
    setChecking2TxnId(t.id)
    var { data, error } = await supabase.rpc('fn_toggle_wallet_check2', { p_transaction_id: t.id })
    setChecking2TxnId(null)
    if (error) { alert('Could not update: ' + error.message); return }
    var nowChecked = !!data
    var checkPatch = { checked2_by: nowChecked ? profile.id : null, checked2_at: nowChecked ? new Date().toISOString() : null }
    setWalletTxns(function (prev) { return prev.map(function (x) { return x.id === t.id ? Object.assign({}, x, checkPatch) : x }) })
    setPayDetailTarget(function (prev) { return prev && prev.txn.id === t.id ? Object.assign({}, prev, { txn: Object.assign({}, prev.txn, checkPatch) }) : prev })
    if (nowChecked && profile && profile.id) {
      setWalletProfiles(function (prev) {
        if (prev[profile.id]) return prev
        var next = Object.assign({}, prev); next[profile.id] = { id: profile.id, name: profile.name }; return next
      })
    }
  }

  // Expense/refund rows check the underlying expenses row itself, not this
  // wallet_transactions row — an expense is shown from several other
  // screens too (Expenses list, Ledgers, the detail modal), all reading the
  // same expenses.id, so this has to change what they all see.
  async function toggleExpenseCheck(expId) {
    if (checkingExpId) return
    setCheckingExpId(expId)
    var { data, error } = await supabase.rpc('fn_toggle_expense_check', { p_expense_id: expId })
    setCheckingExpId(null)
    if (error) { alert('Could not update: ' + error.message); return }
    var nowChecked = !!data
    setExpenseRefs(function (prev) {
      if (!prev[expId]) return prev
      var next = Object.assign({}, prev)
      next[expId] = Object.assign({}, next[expId], {
        checked_by: nowChecked ? profile.id : null,
        checked_at: nowChecked ? new Date().toISOString() : null,
      })
      return next
    })
    if (nowChecked && profile && profile.id) {
      setWalletProfiles(function (prev) {
        if (prev[profile.id]) return prev
        var next = Object.assign({}, prev); next[profile.id] = { id: profile.id, name: profile.name }; return next
      })
    }
  }

  async function toggleWalletEntered(t) {
    if (enteringTxnId) return
    setEnteringTxnId(t.id)
    var { data, error } = await supabase.rpc('fn_toggle_wallet_tally_entered', { p_transaction_id: t.id })
    setEnteringTxnId(null)
    if (error) { alert('Could not update: ' + error.message); return }
    var nowEntered = !!data
    var enterPatch = { tally_entered_by: nowEntered ? profile.id : null, tally_entered_at: nowEntered ? new Date().toISOString() : null }
    setWalletTxns(function (prev) { return prev.map(function (x) { return x.id === t.id ? Object.assign({}, x, enterPatch) : x }) })
    setPayDetailTarget(function (prev) { return prev && prev.txn.id === t.id ? Object.assign({}, prev, { txn: Object.assign({}, prev.txn, enterPatch) }) : prev })
    if (nowEntered && profile && profile.id) {
      setWalletProfiles(function (prev) {
        if (prev[profile.id]) return prev
        var next = Object.assign({}, prev); next[profile.id] = { id: profile.id, name: profile.name }; return next
      })
    }
  }

  async function toggleExpenseEntered(expId) {
    if (enteringExpId) return
    setEnteringExpId(expId)
    var { data, error } = await supabase.rpc('fn_toggle_expense_tally_entered', { p_expense_id: expId })
    setEnteringExpId(null)
    if (error) { alert('Could not update: ' + error.message); return }
    var nowEntered = !!data
    setExpenseRefs(function (prev) {
      if (!prev[expId]) return prev
      var next = Object.assign({}, prev)
      next[expId] = Object.assign({}, next[expId], {
        tally_entered_by: nowEntered ? profile.id : null,
        tally_entered_at: nowEntered ? new Date().toISOString() : null,
      })
      return next
    })
    if (nowEntered && profile && profile.id) {
      setWalletProfiles(function (prev) {
        if (prev[profile.id]) return prev
        var next = Object.assign({}, prev); next[profile.id] = { id: profile.id, name: profile.name }; return next
      })
    }
  }

  async function openCollectModal() {
    setCollectModal(true)
    setCollectKind('event')
    setCollectDate('')
    setCollectEvents([])
    setCollectEventId('')
    setCollectMode('')
    setCollectBankPaymentType('')
    setCollectBalance(null)
    setCollectAmount('')
    setCollectDesc('')
    setCollectTxnDate(toYMD(new Date()))
    setCollectImage(null)
    setCollectJustSaved(false)
    setOtherIncomeDate(toYMD(new Date()))
    setOtherIncomeTypeId('')
    setOtherIncomeAmount('')
    setOtherIncomeDesc('')
    setOtherIncomeMode('')
    setOtherIncomeBankPaymentType('')
    setOtherIncomeImage(null)
    setOtherIncomeMsg('')
    setOtherIncomeError('')
    setOtherIncomeDeptId('')
    setOtherIncomeExpTypeId('')
    setRestroDate(toYMD(new Date()))
    resetRestroForm()
    if (incomeTypes.length === 0) {
      supabase.from('income_types').select('id, name').eq('active', true).order('sort_order').order('name')
        .then(function (res) { setIncomeTypes(res.data || []) })
    }
    if (oiDepartments.length === 0) {
      Promise.all([
        fetchPickableDepartments(),
        supabase.from('sub_departments').select('id, department_id, departments!inner(hide_from_lists)').eq('active', true).eq('departments.hide_from_lists', false),
        supabase.from('expense_types').select('id, name, department_id, sub_department_id').eq('active', true).order('sort_order').order('name'),
      ]).then(function (res) {
        setOiDepartments(res[0].data || [])
        setOiSubDepartments(res[1].data || [])
        setOiExpenseTypes(res[2].data || [])
      })
    }
  }

  async function loadFunctionsForDate(dateStr) {
    setCollectDate(dateStr)
    setCollectEventId('')
    setCollectBalance(null)
    setCollectJustSaved(false)
    if (!dateStr) { setCollectEvents([]); setCollectAllEventRows([]); return }
    setCollectFunctionsLoading(true)
    // contact_person/contact_number/secondary_contact/is_tentative aren't
    // part of the shared picker pool's columns (every other "For a
    // function?" picker has no use for them) — fetched here too, keyed by
    // id, and merged onto the pooled rows below.
    var pool = await loadFunctionPickerPool(dateStr)
    var { data: contactData } = pool.allRows.length > 0
      ? await supabase.from('events')
          .select('id, contact_person, contact_number, secondary_contact, is_tentative')
          .in('id', pool.allRows.map(function (r) { return r.id }))
      : { data: [] }
    var contactById = {}
    ;(contactData || []).forEach(function (r) { contactById[r.id] = r })
    function withContact(r) { return Object.assign({}, r, contactById[r.id] || {}) }
    var dateRows = pool.dateRows.map(withContact)
    var allRows = pool.allRows.map(withContact)
    setCollectEvents(dateRows)
    setCollectAllEventRows(allRows)
    setCollectFunctionsLoading(false)
    if (dateRows.length === 1) { selectCollectFunction(String(dateRows[0].id)) }
  }

  async function selectCollectFunction(fid) {
    setCollectJustSaved(false)
    setCollectEventId(fid)
    setCollectBalance(null)
    setLmsPayments(null)
    setLmsPaymentsError('')
    setCollectHistory(null)
    setCollectHistoryError('')
    setCollectHistoryOpen(false)
    if (!fid) return
    // Ticket guard: resolveContractPool/fetchConsolidatedContractBalance now
    // run several sequential/parallel DB + LMS reads whose total time varies
    // a lot with how many contracts are linked, so a function with many
    // linked contracts picked just before a plain single-contract one can
    // finish LAST and overwrite the balance/history for whichever function
    // is actually still selected. Same pattern as openWalletTxns' txnReqRef.
    var ticket = ++collectReqRef.current
    function current() { return collectReqRef.current === ticket }
    // Resolved by id directly (not off collectAllEventRows, which can still
    // hold the PREVIOUS selection's rows the moment a single function gets
    // auto-selected — see loadFunctionsForDate/submitTentativeEvent) so this
    // never silently runs against a stale/undefined row.
    var evt = collectAllEventRows.find(function (e) { return String(e.id) === String(fid) })
    // Collecting against a multi-function contract (same department, pooled
    // across dates — see buildDeptContractBuckets) has to show the whole
    // contract's pending balance, not just this one function's: a collector
    // working off this screen only ever sees the figure shown here, and a
    // per-function balance would quietly under- or over-collect against
    // what the guest actually still owes across the whole booking. The
    // collection history below is pooled the same way, for the same reason.
    //
    // resolveContractPool resolves the FULL linked-contract graph for this
    // one function — same contract_no+department (loadFullContractPool,
    // includes LMS-resync-superseded duplicate ids — see below), plus any
    // Decor/Entertainment add-on and any manually-linked second Venue
    // contract, same consolidation ContractList.jsx/EventLedger.jsx's own
    // "Transactions" tab already apply. Confirmed live (contract #00738):
    // this screen's own narrower contract_no+department-only pool silently
    // missed 3 of 4 real collections, all logged against a linked contract
    // it never knew to look for, while Events/Contracts tab showed all 4.
    //
    // Each linked contract is reconciled on its OWN pool and only the
    // already-reconciled totals are summed (fetchConsolidatedContractBalance,
    // same math EventLedger.jsx's applyBalance/reconcileContractPool already
    // use) — pooling every id together into one combined fn_event_group_balance
    // read would instead derive Agreed cash/bank/tax from whichever single
    // row happens to be picked as canonical across ALL of them, discarding
    // every other linked contract's own agreed amount entirely.
    //
    // historyIds/lmsPairs still flatten everything together: event_ledger
    // rows and LMS payment rows are genuinely disjoint, additive money with
    // no "one canonical row" concept, unlike Agreed cash/bank/tax above.
    var primaries = await resolveContractPool(fid)
    if (primaries.length === 0 && evt) primaries = [evt]
    if (!current()) return

    var poolsByPrimary = await Promise.all(primaries.map(function (p) {
      return p.contract_no ? loadFullContractPool(p.contract_no, p.department) : Promise.resolve([p])
    }))
    if (!current()) return
    var historyIds = []
    poolsByPrimary.forEach(function (pool) {
      (pool.length > 0 ? pool : []).forEach(function (f) { if (historyIds.indexOf(f.id) === -1) historyIds.push(f.id) })
    })
    if (historyIds.length === 0) historyIds = [Number(fid)]

    setCollectBalanceLoading(true)
    var lmsPairs = []
    var seenPair = {}
    primaries.forEach(function (p) {
      if (!p.contract_no) return
      var key = p.department + '|' + p.contract_no
      if (seenPair[key]) return
      seenPair[key] = true
      lmsPairs.push({ contractNo: p.contract_no, department: p.department })
    })
    var lmsRows = lmsPairs.length > 0 ? await loadLmsPayments(lmsPairs) : []
    if (!current()) return
    var result = await fetchConsolidatedContractBalance(primaries)
    if (!current()) return
    setCollectBalance(result ? result.total : null)
    setCollectBalanceLoading(false)
    loadCollectHistory(historyIds, lmsRows, current)
  }

  // Ambria Ops' own collection rows for the event_id(s) in play — merged
  // with lmsRows (already fetched for the balance calc) into one
  // chronological list, same idea as Event Financials' combined
  // Transactions tab, scaled down for this sheet.
  // fn_event_collections (00155) is a SECURITY DEFINER RPC specifically for
  // this: event_ledger_select's RLS normally only shows a collection row to
  // the person who created it, so two collectors on the same function used
  // to only ever see their own half of the history here. The RPC returns
  // every collector's rows for the given events, pre-joined to the detail
  // this screen already showed (collector name, receipt).
  async function loadOpsCollections(ids) {
    if (!ids || ids.length === 0) return []
    var { data, error } = await supabase.rpc('fn_event_collections', { p_event_ids: ids.map(Number) })
    if (error || !data) return []
    var rows = data.slice().sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at) })
    return rows.map(function (r) {
      return {
        key: 'ops:' + r.id,
        date: r.created_at,
        isCash: r.payment_mode === 'cash',
        // wt_amount_paise is the real wallet_transactions amount. el.amount_paise
        // (r.amount_paise) is cash-halved under event_ledger's own hidden-scale
        // convention (see fn_wallet_collect) — showing it here understated every
        // Ambria Ops cash collection to 1/10th what was actually collected.
        amount_paise: r.wt_amount_paise != null ? r.wt_amount_paise : r.amount_paise,
        description: r.description,
        source: 'ops',
        enteredBy: r.creator_name || null,
        receiptUrl: r.wt_received_image_path ? getReceiptUrl(r.wt_received_image_path) : null,
        orderNo: null,
        direction: r.direction,
        // Only the original collection row is ever "cancelled" — the reversal
        // itself (entry_type 'adjustment') is flagged via direction below instead.
        isCancelled: r.entry_type === 'collection' && r.wt_status === 'cancelled',
      }
    })
  }

  // isCurrent: selectCollectFunction's own ticket check, passed through since
  // this isn't awaited there — a slower, earlier-started selection finishing
  // after a faster, later one must not overwrite that later one's history.
  async function loadCollectHistory(ids, lmsRows, isCurrent) {
    setCollectHistoryLoading(true)
    setCollectHistoryError('')
    try {
      var opsRows = await loadOpsCollections(ids)
      if (isCurrent && !isCurrent()) return
      var lmsNormalized = (lmsRows || []).map(function (p) {
        var isCash = p.pay_mode && String(p.pay_mode).toLowerCase().indexOf('cash') !== -1
        return {
          key: 'lms:' + p.receive_id,
          date: p.date,
          isCash: isCash,
          amount_paise: p.net_amount_paise,
          description: p.remarks || ('LMS ' + (p.receive_type || 'payment')),
          source: 'lms',
          enteredBy: p.entry_by || null,
          receiptUrl: p.receipt_url || null,
          orderNo: p.order_no || null,
          // A cancelled LMS row (mis-entered amount, corrected elsewhere) is
          // kept visible here, struck through, rather than hidden — the
          // amount itself is excluded from the Balance box's own totals
          // regardless (fetchConsolidatedContractBalance, see isLmsRowCancelled).
          isCancelled: isLmsRowCancelled(p),
          cancelRemarks: p.cancel_remarks || null,
        }
      })
      setCollectHistory(opsRows.concat(lmsNormalized).sort(function (a, b) { return new Date(b.date || 0) - new Date(a.date || 0) }))
    } catch (err) {
      setCollectHistoryError(err.message || 'Could not load collection history')
    }
    setCollectHistoryLoading(false)
  }

  // pairs: [{ contractNo, department }, ...] -- one call per linked contract
  // in the resolved pool (resolveContractPool), not just the one the user
  // picked, so a collection logged against a linked Decor/Entertainment or
  // second Venue contract's own LMS id still shows up here. All-or-nothing
  // on error, same as the single-pair call this replaced -- a partial failure
  // showing only some linked contracts' LMS history would be more confusing
  // than a flat error.
  //
  // Each pair's own live rows are also handed straight to contractBalance.js's
  // shared 30-min LMS cache (rememberLmsCollected) as they come in. Without
  // this, fetchConsolidatedContractBalance (called right after this returns)
  // would read that cache's OWN last answer for these contracts -- up to 30
  // min stale, shared with ContractList -- while this screen's own history
  // list shows the live figures fetched here: a payment just entered in LMS
  // would show in the history but not yet be subtracted from Pending,
  // leaving it collectable a second time until the cache naturally refreshed.
  async function loadLmsPayments(pairs) {
    setLmsPaymentsLoading(true)
    setLmsPaymentsError('')
    var rows = []
    try {
      var sessionRes = await supabase.auth.getSession()
      var token = sessionRes.data && sessionRes.data.session ? sessionRes.data.session.access_token : null
      var results = await Promise.all(pairs.map(function (p) {
        return supabase.functions.invoke('lms-payment-collections', {
          body: { contract_no: p.contractNo, department: p.department || '' },
          headers: token ? { Authorization: 'Bearer ' + token } : {},
        })
      }))
      for (var i = 0; i < results.length; i++) {
        if (results[i].error) throw new Error(await edgeFnErrorMessage(results[i].error))
        var pairRows = (results[i].data && results[i].data.data) || []
        rows = rows.concat(pairRows)
        var cash = 0, bank = 0
        pairRows.forEach(function (r) {
          if (isLmsRowCancelled(r)) return
          var isCash = String(r.pay_mode || '').toLowerCase().indexOf('cash') !== -1
          if (isCash) cash += Number(r.net_amount_paise || 0)
          else bank += Number(r.net_amount_paise || 0)
        })
        rememberLmsCollected(pairs[i].contractNo, pairs[i].department, { cash: cash, bank: bank })
      }
      setLmsPayments(rows)
    } catch (err) {
      setLmsPaymentsError(err.message || 'Could not load LMS payment history')
    }
    setLmsPaymentsLoading(false)
    return rows
  }

  function openTentativeModal() {
    setTentativeGuestName('')
    setTentativeVenue('')
    setTentativeVenueOther('')
    setTentativePax('')
    setTentativeFunctionType('')
    setTentativeModal(true)
    if (eventTypeOptions.length === 0) {
      // Moved off quote_config to quote_event_types (Phase 3 of the quote
      // pricing migration) — RateCardEditor.jsx's Event Types tab writes
      // there now.
      supabase.from('quote_event_types').select('label, icon').order('sort_order')
        .then(function (res) { setEventTypeOptions(res.data || []) })
    }
  }

  async function submitTentativeEvent() {
    var venueIsOther = tentativeVenue === '__other__'
    if (tentativeSaving || !collectDate || !tentativeGuestName.trim() || !tentativeFunctionType) return
    if (!venueIsOther && !tentativeVenue) return
    if (venueIsOther && !tentativeVenueOther.trim()) return
    setTentativeSaving(true)
    var { data: newId, error } = await supabase.rpc('fn_create_tentative_event', {
      p_client_name: tentativeGuestName.trim(),
      p_venue_id: venueIsOther ? null : Number(tentativeVenue),
      p_function_date: collectDate,
      p_pax: tentativePax ? Number(tentativePax) : null,
      p_function_type: tentativeFunctionType,
      p_venue_name_other: venueIsOther ? tentativeVenueOther.trim() : null,
    })
    if (error) { alert('Could not create event: ' + error.message); setTentativeSaving(false); return }
    setTentativeSaving(false)
    setTentativeModal(false)
    await loadFunctionsForDate(collectDate)
    if (newId != null) selectCollectFunction(String(newId))
  }

  async function printReceipt(txn) {
    if (!txn) return
    var contractNo = null
    var clientName = ''
    var eventDate = ''
    var dealBy = ''
    if (txn.reference_id) {
      var { data: ev } = await supabase.from('events')
        .select('contract_no, client_name, billing_name, function_date, created_user_name')
        .eq('id', Number(txn.reference_id)).maybeSingle()
      if (ev) {
        contractNo = ev.contract_no || null
        // Receipt-only: the contract's billing name (who gets invoiced), not
        // the guest, when LMS has one on file.
        clientName = ev.billing_name || ev.client_name || ''
        eventDate = ev.function_date || ''
        dealBy = ev.created_user_name || ''
      }
    }
    var collectorId = txn.performed_by
    var receivedByName = walletProfiles[collectorId]?.name || ''
    var signatureUrl = null
    if (collectorId) {
      // fn_profile_names, not a direct select -- the collector printing this
      // receipt is often not the person who collected it, and RLS on
      // profiles only lets a user read their own row.
      var { data: prRows } = await supabase.rpc('fn_profile_names', { p_ids: [collectorId] })
      var pr = (prRows || [])[0]
      if (pr) {
        if (!receivedByName) receivedByName = pr.name || ''
        if (pr.signature_path) {
          var { data: signed } = await supabase.storage.from('images').createSignedUrl(pr.signature_path, 300)
          signatureUrl = signed?.signedUrl || null
        }
      }
    }
    try {
      await generateCollectionReceiptPdf({
        receiptNo: txn.receipt_no,
        paymentMode: txn.payment_mode,
        amountRupees: txn.amount_paise,
        description: txn.description,
        createdAt: txn.created_at,
        contractNo: contractNo,
        clientName: clientName,
        eventDate: eventDate,
        dealBy: dealBy,
        receivedByName: receivedByName,
        signatureUrl: signatureUrl,
      })
    } catch (e) { alert('Receipt generation failed: ' + e.message) }
  }

  function openCancel(txn, kind) {
    setCancelTarget({ txn: txn, kind: kind })
    setCancelReason('')
  }

  // A Restro Collection entry can produce up to two wallet_transactions rows
  // (cash leg + non-cash ledger leg) sharing one reference_id -- cancelling
  // from either row reverses both, so anywhere the amount "being cancelled"
  // is shown needs the entry's real combined total, not just whichever row
  // happened to be clicked (that row's own amount_paise under-reports it).
  function restroEntryTotalPaise(entryId) {
    return walletTxns
      .filter(function (x) { return x.reference_type === 'restro_collection' && String(x.reference_id) === String(entryId) })
      .reduce(function (s, x) { return s + Number(x.amount_paise || 0) }, 0)
  }

  async function confirmCancel() {
    if (cancelSaving || !cancelTarget) return
    var reason = cancelReason.trim()
    if (reason.length < 3) { alert('Reason required (min 3 chars)'); return }
    stopAllVoice()
    setCancelSaving(true)
    var t = cancelTarget.txn
    var kind = cancelTarget.kind
    var rpc, params, actName, lbl
    if (kind === 'epc') {
      var epcRow = (epcRefs[t.id] || {}).epc
      if (!epcRow) { alert('EPC row not found'); setCancelSaving(false); return }
      rpc = 'fn_extra_plate_cancel'
      params = { p_collection_id: epcRow.id, p_reason: reason }
      actName = 'EXTRA_PLATE_CANCEL_FROM_WALLET'
      lbl = epcRow.extras_charged + ' extras · ' + formatPoints(t.amount_paise)
    } else if (kind === 'transfer') {
      if (!t.reference_id) { alert('Transfer id not found'); setCancelSaving(false); return }
      rpc = 'cancel_transfer'
      params = { p_transfer_id: t.reference_id, p_reason: reason }
      actName = 'WALLET_TRANSFER_CANCEL'
      lbl = formatPoints(t.amount_paise) + (t._cpName ? ' · ' + t._cpName : '')
    } else if (kind === 'other_income') {
      rpc = 'fn_wallet_collect_other_income_cancel'
      params = { p_txn_id: t.id, p_reason: reason }
      actName = 'WALLET_OTHER_INCOME_CANCEL'
      lbl = (t.receipt_no ? '#' + t.receipt_no + ' · ' : '') + formatPoints(t.amount_paise)
    } else if (kind === 'restro') {
      // Both the cash-leg and the ledger-leg wallet_transactions rows a
      // Restro Collection entry can produce share the same reference_id (the
      // restro_collections.id) -- whichever row was actually clicked, this
      // reaches the same entry and the RPC reverses everything (cash,
      // ledger log row, cost_transfer) together as one action. The log
      // reflects the WHOLE entry's total, not just the row that happened to
      // be clicked (restroEntryTotalPaise sums every live sibling row), so
      // cancelling from the ledger leg doesn't under-report the cash leg
      // that's also quietly being reversed.
      if (!t.reference_id) { alert('Restro collection id not found'); setCancelSaving(false); return }
      rpc = 'fn_wallet_collect_restro_cancel'
      params = { p_entry_id: Number(t.reference_id), p_reason: reason }
      actName = 'WALLET_RESTRO_COLLECTION_CANCEL'
      lbl = (t.receipt_no ? '#' + t.receipt_no + ' · ' : '') + formatPoints(restroEntryTotalPaise(t.reference_id))
    } else {
      rpc = 'fn_wallet_collect_cancel'
      params = { p_txn_id: t.id, p_reason: reason }
      actName = 'WALLET_COLLECTION_CANCEL'
      lbl = (t.receipt_no ? '#' + t.receipt_no + ' · ' : '') + formatPoints(t.amount_paise)
    }
    var { error } = await supabase.rpc(rpc, params)
    if (error) { alert('Cancel failed: ' + error.message); setCancelSaving(false); return }
    try { await logActivity(actName, lbl + ' | ' + reason) } catch (_) {}
    setCancelTarget(null)
    setCancelReason('')
    setCancelSaving(false)
    refreshBalance()
    // A rejected-while-pending transfer only ever showed up via loadTransfers
    // (Incoming/Outgoing Transfers), not the regular txn list — nothing else
    // refreshes that list.
    if (kind === 'transfer') loadTransfers()
    if (walletView === 'transactions') { openWalletTxns(null) }
    else if (walletView === 'dashboard') { loadRecentTxns(selectedWallet) }
  }

  function renderCancelModal() {
    if (!cancelTarget) return null
    var t = cancelTarget.txn
    var kind = cancelTarget.kind
    var isEpc = kind === 'epc'
    var isTransfer = kind === 'transfer'
    var epcRow = isEpc ? (epcRefs[t.id] || {}).epc : null
    var transferCpName = isTransfer ? (t._cpName || null) : null
    var isRestro = kind === 'restro'
    // The clicked row's own amount_paise is only ONE leg of the entry (see
    // restroEntryTotalPaise's own note) — the dialog shows the real combined
    // total actually being reversed, not just whichever leg was clicked.
    var restroTotal = isRestro ? restroEntryTotalPaise(t.reference_id) : 0
    return createPortal((
      <div className="fixed inset-0 z-[9998] bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4"
        onClick={function () { if (!cancelSaving) { setCancelTarget(null); setCancelReason('') } }}>
        <div className="bg-white rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md p-5 space-y-3 max-h-[90vh] overflow-y-auto"
          onClick={function (ev) { ev.stopPropagation() }}>
          <h3 className="text-base font-bold text-gray-900">
            Cancel {isTransfer ? 'Transfer' : (isEpc ? 'Extra Plate Collection' : (kind === 'other_income' ? 'Other Income' : (isRestro ? 'Restro Collection' : 'Event Collection')))}
          </h3>
          <div className="text-sm text-gray-600">
            {isTransfer
              ? formatPoints(t.amount_paise) + (transferCpName ? ' → ' + transferCpName : '')
              : isEpc && epcRow
                ? epcRow.extras_charged + ' extras · ' + formatPoints(t.amount_paise) + (t.payment_mode ? ' · ' + t.payment_mode.toUpperCase() : '')
                : isRestro
                  ? (t.receipt_no ? '#' + t.receipt_no + ' · ' : '') + formatPoints(restroTotal) + ' total across both legs'
                  : (t.receipt_no ? '#' + t.receipt_no + ' · ' : '') + formatPoints(t.amount_paise) + (t.payment_mode ? ' · ' + t.payment_mode.toUpperCase() : '')}
            {t.description ? ' — ' + t.description : ''}
          </div>
          <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded p-2">
            {isTransfer
              ? (t._pending
                  ? 'Nothing has been deducted from the sender’s wallet yet — this just cancels the request. This cannot be undone.'
                  : 'The sender is refunded ' + formatPoints(t.amount_paise) + ', and it is clawed back out of the recipient’s wallet too. This cannot be undone.')
              : kind === 'other_income'
                ? 'Wallet will be debited ' + formatPoints(t.amount_paise) + ' (cash only), and any linked expense-type ledger credit reversed. This cannot be undone.'
                : isRestro
                  ? 'This cancels the whole Restro Collection entry (' + formatPoints(restroTotal) + ' total) — the cash leg is debited back out of the wallet and the ledger credit against its expense type is reversed. This cannot be undone.'
                  : 'Wallet will be debited ' + formatPoints(t.amount_paise) + ' and the event ledger reversed. This cannot be undone.'}
          </div>
          <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide">Reason</label>
          <VoiceInput type="text" value={cancelReason} onChange={function (e) { setCancelReason(e.target.value) }}
            placeholder="Why is this being cancelled?"
            className="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm" />
          <div className="flex gap-3 pt-2">
            <button type="button" onClick={function () { setCancelTarget(null); setCancelReason('') }} disabled={cancelSaving}
              className="flex-1 py-3 text-sm text-gray-600 bg-gray-100 rounded-xl font-semibold">Keep</button>
            <button type="button" onClick={confirmCancel} disabled={cancelSaving || !cancelReason.trim()}
              className="flex-1 py-3 text-sm text-white bg-red-600 rounded-xl disabled:opacity-40 font-semibold">
              {cancelSaving ? 'Cancelling...' : 'Confirm Cancel'}
            </button>
          </div>
        </div>
      </div>
    ), document.body)
  }

  // ── Detail overlays: expense (ExpenseDetail reused) + collection (self-contained modal) ──
  var [expenseDetailTarget, setExpenseDetailTarget] = useState(null)  // full expense row for ExpenseDetail
  var [expenseDetailLoading, setExpenseDetailLoading] = useState(false)
  var [gvExp, setGvExp] = useState(null)  // expense row for the Raise JV modal, opened from the expense detail
  var [detailTarget, setDetailTarget] = useState(null)  // { txn, kind, event, collectorName, imgUrl, loading }
  var [payDetailTarget, setPayDetailTarget] = useState(null)  // { txn, entry, partyName, loading }
  useBackButtonClose(!!expenseDetailTarget && !gvExp, function () { closeExpenseDetail(false) })
  useBackButtonClose(!!gvExp, function () { setGvExp(null) })
  useBackButtonClose(!!detailTarget, function () { setDetailTarget(null) })
  useBackButtonClose(!!payDetailTarget, function () { setPayDetailTarget(null) })

  // Opens on what is already here, then fills in the rest.
  //
  // The ledger row this was clicked from was drawn from expenseRefs, which
  // already holds the description, the amount, the date, the status, the type
  // and the allocations — most of what the panel opens with. Waiting on a
  // round trip to show any of it meant a second of "Loading expense…" for
  // facts that were on the screen a moment ago.
  //
  // The fetch still runs, for the things the ledger had no reason to load:
  // the receipts, the tax split, who reviewed it and when. When it lands it
  // replaces the seed. The id does not change, so the panel is not remounted
  // and nothing it has already drawn flickers.
  async function openExpenseDetail(expenseId) {
    if (!expenseId) return
    var seed = expenseRefs[expenseId] || expenseRefs[Number(expenseId)]
    setExpenseDetailLoading(!seed)
    setExpenseDetailTarget(seed ? Object.assign({}, seed) : { _placeholder: true, id: expenseId })
    var { data: row, error } = await supabase.from('expenses')
      .select('id, user_id, batch_id, expense_type_id, expense_sub_type_id, amount_paise, tax_paise, description, status, expense_date, receipt_path, receipt_paths, created_at, rejection_reason, flag_reason, penalty_paise, penalized_at, penalized_by, reviewed_at, reviewed_by, acknowledged_at, acknowledged_by, deduction_type, vendor_name, travel_from, travel_to, travel_mode, metadata, event_id, deleted_at, checked_by, checked_at, payment_cash_paise, payment_credit_paise, payment_credit_cash_paise, payment_credit_bank_paise, cash_due_date, bank_due_date, expense_types(name, extra_fields), expense_sub_types(name, extra_fields), events(event_name, venue_name, function_date, pax), expense_allocations(department, department_id, venue_id, amount_paise)')
      .eq('id', Number(expenseId)).maybeSingle()
    setExpenseDetailLoading(false)
    if (error || !row) {
      // With a seed on screen there is something to read and something to
      // close; taking it away to announce a failed refresh would be worse
      // than the failure.
      if (!seed) { alert('Expense not found: ' + (error?.message || 'missing')); setExpenseDetailTarget(null) }
      return
    }
    setExpenseDetailTarget(row)
  }

  function closeExpenseDetail(refresh) {
    setExpenseDetailTarget(null)
    if (refresh) {
      refreshBalance()
      if (walletView === 'transactions') { openWalletTxns(null) }
      else if (walletView === 'dashboard') { loadRecentTxns(selectedWallet) }
    }
  }

  function renderExpenseDetailModal() {
    if (!expenseDetailTarget || gvExp) return null
    return createPortal((
      <div className="fixed inset-0 z-[9998] bg-black/70 flex items-start sm:items-center justify-center p-0 sm:p-4 overflow-y-auto"
        onClick={function () { closeExpenseDetail(false) }}>
        {/* Wide enough for the detail to use its own two-column layout.

            ExpenseDetail is a @container and splits into two columns at 48rem.
            At max-w-2xl the container was about 630px, so it never did — every
            panel stacked, the panel ran twice the height it needed, and a modal
            that fits on a screen had a scrollbar down the side of it.

            The height cap stays as a floor, not as the plan: an expense with a
            dozen allocations can outgrow any screen, and without it the bottom
            of the panel would be somewhere below the desk. */}
        <div className="bg-white rounded-t-2xl sm:rounded-2xl w-full sm:max-w-5xl p-4 sm:p-5 min-h-screen sm:min-h-0 sm:max-h-[92vh] overflow-y-auto"
          onClick={function (ev) { ev.stopPropagation() }}>
          {expenseDetailLoading || expenseDetailTarget._placeholder ? (
            <div className="py-16 text-center text-sm text-gray-500">Loading expense…</div>
          ) : (
            <ExpenseDetail
              key={expenseDetailTarget.id}
              exp={expenseDetailTarget}
              profile={profile}
              isAdmin={isAdmin}
              isDeptApprover={false}
              onBack={function () { closeExpenseDetail(false) }}
              backLabel="Back to wallet"
              onUpdated={function () { closeExpenseDetail(true) }}
              onEdit={function () { var id = expenseDetailTarget.id; closeExpenseDetail(false); onNavigateToExpenses && onNavigateToExpenses(id, 'edit') }}
              onRaiseGV={function () { setGvExp(expenseDetailTarget) }}
            />
          )}
        </div>
      </div>
    ), document.body)
  }

  function renderGVModal() {
    if (!gvExp) return null
    return createPortal((
      <div className="fixed inset-0 z-[9999] bg-black/70 flex items-start sm:items-center justify-center p-0 sm:p-4 overflow-y-auto"
        onClick={function () { setGvExp(null) }}>
        <div className="bg-white rounded-t-2xl sm:rounded-2xl w-full sm:max-w-2xl p-4 sm:p-5 min-h-screen sm:min-h-0 sm:max-h-[92vh] overflow-y-auto"
          onClick={function (ev) { ev.stopPropagation() }}>
          <GVForm
            exp={gvExp}
            profile={profile}
            onCancel={function () { setGvExp(null) }}
            onSaved={function () {
              var id = gvExp.id
              setGvExp(null)
              openExpenseDetail(id)
              refreshBalance()
              if (walletView === 'transactions') { openWalletTxns(null) }
              else if (walletView === 'dashboard') { loadRecentTxns(selectedWallet) }
            }}
          />
        </div>
      </div>
    ), document.body)
  }

  async function openCollectionDetail(txn, kind) {
    setDetailTarget({ txn: txn, kind: kind, loading: true })
    var evData = null
    if (kind === 'collection' && txn.reference_id) {
      var { data: ev } = await supabase.from('events')
        .select('id, contract_no, event_name, client_name, function_date, created_user_name, venue_name, location')
        .eq('id', Number(txn.reference_id)).maybeSingle()
      evData = ev || null
    } else if (kind === 'epc') {
      var epcRow = (epcRefs[txn.id] || {}).epc
      if (epcRow && epcRow.event_id) {
        var { data: ev2 } = await supabase.from('events')
          .select('id, contract_no, event_name, client_name, function_date, created_user_name, venue_name, location')
          .eq('id', epcRow.event_id).maybeSingle()
        evData = ev2 || null
      }
    }
    var collectorName = walletProfiles[txn.performed_by]?.name || ''
    if (!collectorName && txn.performed_by) {
      // fn_profile_names, not a direct select -- same RLS gap as the receipt
      // print above: the viewer opening this detail is often not the
      // collector.
      var { data: prRows2 } = await supabase.rpc('fn_profile_names', { p_ids: [txn.performed_by] })
      var pr = (prRows2 || [])[0]
      if (pr) collectorName = pr.name || ''
    }
    var imgUrl = txn.received_image_path
      ? supabase.storage.from('receipts').getPublicUrl(txn.received_image_path).data?.publicUrl
      : null
    setDetailTarget({ txn: txn, kind: kind, loading: false, event: evData, collectorName: collectorName, imgUrl: imgUrl })
  }

  function renderCollectionDetailModal() {
    if (!detailTarget) return null
    var t = detailTarget.txn
    var kind = detailTarget.kind
    var isEpc = kind === 'epc'
    var ev = detailTarget.event || null
    var epcRow = isEpc ? (epcRefs[t.id] || {}).epc : null
    var isCancelled = t.status === 'cancelled' || (isEpc && epcRow && epcRow.status === 'cancelled')
    var canCancel = !isCancelled && (
      (kind === 'collection' && (isAdmin || t.performed_by === profile.id)) ||
      (isEpc && epcRow && (isAdmin || epcRow.collected_by === profile.id))
    )
    return createPortal((
      <div className="fixed inset-0 z-[9998] bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4"
        onClick={function () { setDetailTarget(null) }}>
        <div className="bg-white rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md p-5 space-y-3 max-h-[90vh] overflow-y-auto"
          onClick={function (ev2) { ev2.stopPropagation() }}>
          <div className="flex items-start justify-between gap-2">
            <div>
              <h3 className="text-base font-bold text-gray-900">
                {isEpc ? '🍽 Extra Plate Collection' : '🎯 Event Collection'}
              </h3>
              {ev && (
                <p className="text-xs text-gray-500 mt-0.5">
                  {[ev.event_name || '—', ev.client_name, venueLabelWithCode(ev.venue_name), ev.location].filter(Boolean).join(' · ')}
                </p>
              )}
            </div>
            <button type="button" onClick={function () { setDetailTarget(null) }}
              className="w-7 h-7 rounded-full bg-gray-100 text-gray-500 flex items-center justify-center flex-shrink-0">✕</button>
          </div>
          {isCancelled && (
            <div className="p-2 rounded bg-rose-50 border border-rose-200 text-rose-700 text-xs">
              <span className="font-bold uppercase text-[10px] tracking-wider">Cancelled</span>
              {(t.cancelled_reason || (epcRow && epcRow.cancelled_reason)) && (
                <div className="mt-0.5">Reason: {t.cancelled_reason || epcRow.cancelled_reason}</div>
              )}
            </div>
          )}
          <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
            <div>
              <p className="text-[10px] uppercase text-gray-500">Amount</p>
              <p className="font-bold text-gray-900 text-base">{formatPoints(t.amount_paise)}</p>
            </div>
            <div>
              <p className="text-[10px] uppercase text-gray-500">Payment</p>
              <p className="font-medium text-gray-800">
                {t.payment_mode ? t.payment_mode.toUpperCase() : '—'}
                {t.bank_payment_type ? ' · ' + t.bank_payment_type : ''}
              </p>
            </div>
            {t.receipt_no && (
              <div>
                <p className="text-[10px] uppercase text-gray-500">Receipt No</p>
                <p className="font-medium text-gray-800">#{t.receipt_no}</p>
              </div>
            )}
            {isEpc && epcRow && (
              <>
                <div>
                  <p className="text-[10px] uppercase text-gray-500">Plates Charged</p>
                  <p className="font-medium text-gray-800">{epcRow.extras_charged}</p>
                </div>
                {epcRow.plates_returned > 0 && (
                  <div>
                    <p className="text-[10px] uppercase text-gray-500">Returned</p>
                    <p className="font-medium text-gray-800">{epcRow.plates_returned}</p>
                  </div>
                )}
                {epcRow.discount_paise > 0 && (
                  <div>
                    <p className="text-[10px] uppercase text-gray-500">Discount</p>
                    <p className="font-medium text-gray-800">{formatPoints(epcRow.discount_paise)}</p>
                  </div>
                )}
              </>
            )}
            {ev && ev.function_date && (
              <div>
                <p className="text-[10px] uppercase text-gray-500">Event Date</p>
                <p className="font-medium text-gray-800">{formatDate(ev.function_date)}</p>
              </div>
            )}
            {ev && ev.contract_no && (
              <div>
                <p className="text-[10px] uppercase text-gray-500">Contract</p>
                <p className="font-medium text-gray-800">{ev.contract_no}</p>
              </div>
            )}
            {ev && ev.venue_name && (
              <div>
                <p className="text-[10px] uppercase text-gray-500">Venue</p>
                <p className="font-medium text-gray-800">{ev.venue_name}</p>
              </div>
            )}
            {ev && ev.created_user_name && (
              <div>
                <p className="text-[10px] uppercase text-gray-500">Deal By</p>
                <p className="font-medium text-gray-800">{ev.created_user_name}</p>
              </div>
            )}
            <div>
              <p className="text-[10px] uppercase text-gray-500">Collected By</p>
              <p className="font-medium text-gray-800">{detailTarget.collectorName || '—'}</p>
            </div>
            <div>
              <p className="text-[10px] uppercase text-gray-500">When</p>
              <p className="font-medium text-gray-800">{formatDate(t.created_at)}</p>
            </div>
          </div>
          <DescriptionNote text={t.description} truncate={false} />
          {detailTarget.imgUrl && (
            <div>
              <p className="text-[10px] uppercase text-gray-500 mb-1">Receipt Image</p>
              <img src={detailTarget.imgUrl} alt="receipt"
                onClick={function () { setEnlargedWalletImg(detailTarget.imgUrl) }}
                className="w-full max-h-64 object-contain rounded border border-gray-200 cursor-zoom-in bg-gray-50" />
            </div>
          )}
          <div className="flex gap-2 pt-2 border-t border-gray-100">
            {kind === 'collection' && t.receipt_no && (
              <button type="button" onClick={function () { printReceipt(t) }}
                className="flex-1 py-2 text-xs font-bold text-blue-700 bg-blue-50 border border-blue-200 rounded-lg hover:bg-blue-100">
                🖨 Reprint
              </button>
            )}
            {canCancel && (
              <button type="button" onClick={function () { setDetailTarget(null); openCancel(t, kind) }}
                className="flex-1 py-2 text-xs font-bold text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100">
                🚫 Cancel
              </button>
            )}
            <button type="button" onClick={function () { setDetailTarget(null) }}
              className="flex-1 py-2 text-xs font-bold text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200">
              Close
            </button>
          </div>
        </div>
      </div>
    ), document.body)
  }

  async function openPaymentDetail(t) {
    setPayDetailTarget({ txn: t, entry: null, dedEntry: null, bills: [], partyName: '', loading: true })
    if (!t.reference_id) { setPayDetailTarget({ txn: t, entry: null, dedEntry: null, bills: [], partyName: '', loading: false }); return }
    // wallet_transactions.reference_id for a payment row is the shared UUID
    // (v_ref_id in pay_vendor / the salary-payment equivalent) — that value
    // lives on ledger_entries.ref_id, not its own bigint id column. A vendor
    // payment made WITH a deduction writes two ledger_entries rows sharing
    // this one ref_id (the payment itself, ref_type='vendor_payment', and
    // the deduction credited against a bill, ref_type='vendor_deduction') —
    // .maybeSingle() used to silently come back empty whenever a deduction
    // was involved, since two rows matched it.
    var { data: rows } = await supabase.from('ledger_entries')
      .select('id, ledger_type, party_id, entry_date, created_at, description, debit_paise, ref_type, metadata')
      .eq('ref_id', t.reference_id)
    var entry = (rows || []).find(function (r) { return r.ref_type !== 'vendor_deduction' }) || null
    var dedEntry = (rows || []).find(function (r) { return r.ref_type === 'vendor_deduction' }) || null
    if (!entry) { setPayDetailTarget({ txn: t, entry: null, dedEntry: dedEntry, bills: [], partyName: '', loading: false }); return }
    var partyName = ''
    if (entry.ledger_type === 'vendor') {
      var { data: v } = await supabase.from('vendors').select('name').eq('id', entry.party_id).maybeSingle()
      partyName = (v && v.name) || ''
    } else {
      // fn_profile_names, not a direct select -- a salary/staff payment's
      // recipient is usually not the viewer, and RLS on profiles only lets a
      // user read their own row.
      var { data: pRows } = await supabase.rpc('fn_profile_names', { p_ids: [entry.party_id] })
      var p = (pRows || [])[0]
      partyName = (p && p.name) || ''
    }
    // The bill(s) a deduction was credited against — stored as raw expense
    // ids on the deduction row's metadata, resolved here to something
    // readable (same 'bill' PayVendorModal itself let the deduction be
    // selected against).
    var bills = []
    var billIds = (dedEntry && dedEntry.metadata && dedEntry.metadata.source_expense_ids) || []
    if (billIds.length > 0) {
      var { data: exps } = await supabase.from('expenses').select('id, description, amount_paise, expense_date').in('id', billIds)
      bills = exps || []
    }
    setPayDetailTarget({ txn: t, entry: entry, dedEntry: dedEntry, bills: bills, partyName: partyName, loading: false })
  }

  function renderPaymentDetailModal() {
    if (!payDetailTarget) return null
    var t = payDetailTarget.txn
    var entry = payDetailTarget.entry
    var dedEntry = payDetailTarget.dedEntry
    var bills = payDetailTarget.bills || []
    var meta = (entry && entry.metadata) || {}
    var dedMeta = (dedEntry && dedEntry.metadata) || {}
    // PaymentProofThumbs reads payment_images and deduction_image off one
    // meta object — the two live on separate ledger_entries rows (the
    // payment's own metadata, the deduction's own), so they're merged just
    // for this.
    var proofMeta = Object.assign({}, meta, dedEntry ? { deduction_image: dedMeta.deduction_image } : {})
    var chkTarget = t
    var showSecondCheck = t.reference_type === 'vendor_payment' && !!(canMarkChecked2 || chkTarget.checked2_by)
    var showMark = !!(canMarkChecked || chkTarget.checked_by || canMarkEntered || chkTarget.tally_entered_by || showSecondCheck)
    return createPortal((
      <div className="fixed inset-0 z-[9998] bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4"
        onClick={function () { setPayDetailTarget(null) }}>
        <div className="bg-white rounded-t-2xl sm:rounded-2xl w-full sm:max-w-md p-5 space-y-3 max-h-[90vh] overflow-y-auto"
          onClick={function (ev) { ev.stopPropagation() }}>
          <div className="flex items-start justify-between gap-2">
            <h3 className="text-base font-bold text-gray-900">{REF_TYPE_LABELS[t.reference_type] || t.reference_type}</h3>
            <button type="button" onClick={function () { setPayDetailTarget(null) }}
              className="w-7 h-7 rounded-full bg-gray-100 text-gray-500 flex items-center justify-center flex-shrink-0">✕</button>
          </div>
          {payDetailTarget.loading ? (
            <p className="text-sm text-gray-400 text-center py-6">Loading...</p>
          ) : (
            <>
              <p className="text-2xl font-bold text-red-700">−{formatPoints(t.amount_paise)}</p>
              <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
                <div>
                  <p className="text-[10px] uppercase text-gray-500">{entry && entry.ledger_type === 'vendor' ? 'Vendor' : 'Employee'}</p>
                  <p className="font-medium text-gray-800">{payDetailTarget.partyName || '—'}</p>
                </div>
                <div>
                  <p className="text-[10px] uppercase text-gray-500">Date</p>
                  <p className="font-medium text-gray-800">{formatDate((entry && entry.entry_date) || t.created_at)}</p>
                </div>
                {meta.mode && (
                  <div>
                    <p className="text-[10px] uppercase text-gray-500">Mode</p>
                    <p className="font-medium text-gray-800">{meta.mode === 'cash' ? '💵 Cash' : '🏦 Bank'}</p>
                  </div>
                )}
                {meta.payment_type && (
                  <div>
                    <p className="text-[10px] uppercase text-gray-500">Payment type</p>
                    <p className="font-medium text-gray-800">{meta.payment_type === 'advance' ? 'Advance' : 'FNF (Full & Final)'}</p>
                  </div>
                )}
                {meta.salary_month && (
                  <div>
                    <p className="text-[10px] uppercase text-gray-500">Salary Month</p>
                    <p className="font-medium text-gray-800">{meta.salary_month}</p>
                  </div>
                )}
              </div>
              {(t.description || (entry && entry.description)) && (
                <div>
                  <p className="text-[10px] uppercase text-gray-500 mb-0.5">Description</p>
                  <p className="text-sm text-gray-800">{t.description || entry.description}</p>
                </div>
              )}
              {meta.reason && (
                <div>
                  <p className="text-[10px] uppercase text-gray-500 mb-0.5">Reason</p>
                  <p className="text-sm text-gray-800">{meta.reason}</p>
                </div>
              )}
              {dedEntry && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 space-y-1.5">
                  <p className="text-[10px] uppercase font-bold text-amber-700">Deduction applied</p>
                  <div className="flex justify-between gap-3">
                    <span className="text-gray-500">Amount</span>
                    <span className="font-bold text-amber-700">{formatPoints(dedEntry.debit_paise)}</span>
                  </div>
                  {dedMeta.reason && (
                    <div className="flex justify-between gap-3">
                      <span className="text-gray-500 flex-shrink-0">Reason</span>
                      <span className="font-medium text-gray-800 text-right">{dedMeta.reason}</span>
                    </div>
                  )}
                  {bills.length > 0 && (
                    <div>
                      <p className="text-gray-500 mb-1">Credited against bill{bills.length === 1 ? '' : 's'}</p>
                      <div className="space-y-1">
                        {bills.map(function (b) {
                          return (
                            <div key={b.id} className="flex justify-between gap-3 bg-white rounded px-2 py-1 border border-amber-100">
                              <span className="text-gray-700 truncate">{formatDate(b.expense_date)} · {b.description || 'Expense #' + b.id}</span>
                              <span className="font-semibold text-gray-900 flex-shrink-0">{formatPoints(b.amount_paise)}</span>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}
                  {!bills.length && dedMeta.source_expense_ids && dedMeta.source_expense_ids.length > 0 && (
                    <p className="text-[11px] text-gray-400 italic">Bill(s) selected but no longer found.</p>
                  )}
                </div>
              )}
              {(meta.payment_images || proofMeta.deduction_image) && (
                <div>
                  <p className="text-[10px] uppercase text-gray-500 mb-1">Proof</p>
                  <PaymentProofThumbs meta={proofMeta} />
                </div>
              )}
              {showMark && (
                <div className="flex items-center justify-between pt-2 border-t border-gray-100" onClick={function (ev) { ev.stopPropagation() }}>
                  <span className="text-[11px] font-semibold text-gray-500">Finance review</span>
                  <span className="flex items-center gap-1.5">
                    <EnteredMark
                      entered={!!chkTarget.tally_entered_by}
                      enteredByName={chkTarget.tally_entered_by && walletProfiles[chkTarget.tally_entered_by] ? walletProfiles[chkTarget.tally_entered_by].name : null}
                      enteredAt={chkTarget.tally_entered_at}
                      canToggle={canMarkEntered}
                      canUnenter={chkTarget.tally_entered_by === profile.id || isAdmin || isAuditor}
                      busy={enteringTxnId === t.id}
                      onToggle={function () { toggleWalletEntered(t) }}
                    />
                    <CheckedStamp
                      variant="stamp"
                      checked={!!chkTarget.checked_by}
                      checkerName={chkTarget.checked_by && walletProfiles[chkTarget.checked_by] ? walletProfiles[chkTarget.checked_by].name : null}
                      checkedAt={chkTarget.checked_at}
                      canToggle={canMarkChecked}
                      canUncheck={chkTarget.checked_by === profile.id || isAdmin || isAuditor}
                      busy={checkingTxnId === t.id}
                      onToggle={function () { toggleWalletCheck(t) }}
                    />
                    {showSecondCheck && (
                      <CheckedStamp
                        tone="violet"
                        label={chkTarget.checked2_by ? 'Checked 2' : '2nd check'}
                        checked={!!chkTarget.checked2_by}
                        checkerName={chkTarget.checked2_by && walletProfiles[chkTarget.checked2_by] ? walletProfiles[chkTarget.checked2_by].name : null}
                        checkedAt={chkTarget.checked2_at}
                        canToggle={canMarkChecked2}
                        canUncheck={chkTarget.checked2_by === profile.id || isAdmin || isAuditor}
                        busy={checking2TxnId === t.id}
                        onToggle={function () { toggleWalletCheck2(t) }}
                      />
                    )}
                  </span>
                </div>
              )}
              <p className="text-[10px] text-gray-400 pt-1">Logged {formatDate(t.created_at)}</p>
              <button type="button" onClick={function () { setPayDetailTarget(null) }}
                className="w-full py-2 text-xs font-bold text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200">
                Close
              </button>
            </>
          )}
        </div>
      </div>
    ), document.body)
  }

  async function submitCollection() {
    if (collectSaving) return
    if (!collectEventId) { alert('Select a function'); return }
    if (!collectMode) { alert('Select Cash or Bank'); return }
    if (!collectAmount || Number(collectAmount) <= 0) { alert('Enter amount'); return }
    if (!collectTxnDate) { alert('Select the collection date'); return }
    if (collectMode === 'bank' && !collectImage) { alert('Receipt photo is required for bank collections'); return }
    if (collectMode === 'bank' && !collectBankPaymentType) { alert('Select a payment type'); return }
    stopAllVoice()
    setCollectSaving(true)
    var amountRupees = Math.round(Number(collectAmount) * 100)
    var imagePath = null
    if (collectImage) {
      // Upload receipt first — DB write is source of truth
      var cF = await prepUpload(collectImage, 100)
      var ext = cF.name.split('.').pop()
      imagePath = 'wallet/collection/' + profile.id + '_' + Date.now() + '.' + ext
      var { error: upErr } = await supabase.storage.from('receipts').upload(imagePath, cF, { upsert: true })
      if (upErr) { alert('Receipt upload failed: ' + upErr.message); setCollectSaving(false); return }
    }
    var evtName = (collectAllEventRows.find(function (e) { return String(e.id) === collectEventId }) || {}).event_name || ''
    var desc = (collectDesc.trim() || 'Collection') + ' — ' + evtName
    var { data, error } = await supabase.rpc('fn_wallet_collect', {
      p_event_id: Number(collectEventId),
      p_payment_mode: collectMode,
      p_amount_paise: amountRupees,
      p_description: desc,
      p_receipt_path: imagePath,
      p_bank_payment_type: collectMode === 'bank' ? collectBankPaymentType : null,
      p_collection_date: collectTxnDate || null,
    })
    if (error) { alert('Collection failed: ' + error.message); setCollectSaving(false); return }
    if (data && data.over_agreed) {
      alert('Warning: this collection exceeds the agreed ' + collectMode + ' amount for the event. Recorded anyway.')
    }
    try { await logActivity('WALLET_COLLECTION', evtName + ' | ' + collectMode + ' | ' + formatPoints(amountRupees)) } catch (_) {}

    // Auto-open PDF receipt in new tab
    try {
      await printReceipt({
        receipt_no: data ? data.receipt_no : null,
        payment_mode: collectMode,
        amount_paise: amountRupees,
        description: desc,
        created_at: collectTxnDate ? collectTxnDate + 'T00:00:00' : new Date().toISOString(),
        reference_id: collectEventId,
      })
    } catch (_) {}

    // Stay open instead of closing: the pending balance shown here was
    // computed before this collection landed, so closing immediately meant
    // the only way to see it reflect this payment was a full re-navigation
    // (pick the date, pick the function, all over again) — easy to read as
    // "it doesn't update" when logging several collections back to back for
    // the same guest. Clear only the entry fields and re-pull the balance
    // and history for the function/contract that's still selected.
    setCollectAmount('')
    setCollectDesc('')
    setCollectImage(null)
    setCollectMode('')
    setCollectBankPaymentType('')
    setCollectSaving(false)
    // selectCollectFunction clears collectJustSaved as its first line (it's
    // also the normal "user picked a different function" path) — set it
    // back to true only after that refresh has actually landed.
    if (collectEventId) await selectCollectFunction(collectEventId)
    setCollectJustSaved(true)
    refreshBalance()
    openWalletTxns(null)
  }

  async function submitOtherIncome() {
    if (otherIncomeSaving) return
    if (!otherIncomeTypeId) { setOtherIncomeError('Select a type of income'); return }
    if (!otherIncomeAmount || Number(otherIncomeAmount) <= 0) { setOtherIncomeError('Enter amount'); return }
    if (!otherIncomeDate) { setOtherIncomeError('Select the entry date'); return }
    if (!otherIncomeMode) { setOtherIncomeError('Select Cash or Bank'); return }
    if (otherIncomeMode === 'bank' && !otherIncomeBankPaymentType) { setOtherIncomeError('Select a payment type'); return }
    if (otherIncomeMode === 'bank' && (!otherIncomeDeptId || !otherIncomeExpTypeId)) { setOtherIncomeError('Select a department and expense type'); return }
    if (!otherIncomeImage) { setOtherIncomeError('Receipt photo is required'); return }
    stopAllVoice()
    setOtherIncomeSaving(true)
    setOtherIncomeError('')
    var amountPaise = Math.round(Number(otherIncomeAmount) * 100)

    var cF = await prepUpload(otherIncomeImage, 100)
    var ext = (cF.name && cF.name.indexOf('.') !== -1) ? cF.name.split('.').pop() : 'jpg'
    var imagePath = 'wallet/other_income/' + profile.id + '_' + Date.now() + '.' + ext
    var { error: upErr } = await supabase.storage.from('receipts').upload(imagePath, cF, { upsert: true })
    if (upErr) { setOtherIncomeError('Receipt upload failed: ' + upErr.message); setOtherIncomeSaving(false); return }

    var typeName = (incomeTypes.find(function (t) { return String(t.id) === String(otherIncomeTypeId) }) || {}).name || 'Other income'
    var desc = otherIncomeDesc.trim() ? otherIncomeDesc.trim() + ' — ' + typeName : typeName
    var { data, error } = await supabase.rpc('fn_wallet_collect_other_income', {
      p_income_type_id: Number(otherIncomeTypeId),
      p_payment_mode: otherIncomeMode,
      p_amount_paise: amountPaise,
      p_description: desc,
      p_receipt_path: imagePath,
      p_bank_payment_type: otherIncomeMode === 'bank' ? otherIncomeBankPaymentType : null,
      p_entry_date: otherIncomeDate,
      p_department_id: otherIncomeDeptId ? Number(otherIncomeDeptId) : null,
      p_expense_type_id: otherIncomeExpTypeId ? Number(otherIncomeExpTypeId) : null,
    })
    if (error) { setOtherIncomeError('Collection failed: ' + error.message); setOtherIncomeSaving(false); return }
    try { await logActivity('WALLET_OTHER_INCOME', typeName + ' | ' + otherIncomeMode + ' | ' + formatPoints(amountPaise)) } catch (_) {}

    // Unlike Event Collection (which deliberately stays open — see
    // submitCollection's own note — so a pending balance updates across
    // several collections against the same function), Other Income has no
    // running balance to watch update: it's a one-off entry, so the modal
    // closes right after, same as the user expects any other submit to.
    alert('Logged ' + formatPoints(amountPaise) + ' — ' + typeName + (data && data.receipt_no ? ' (#' + data.receipt_no + ')' : ''))
    setOtherIncomeTypeId('')
    setOtherIncomeAmount('')
    setOtherIncomeDesc('')
    setOtherIncomeMode('')
    setOtherIncomeBankPaymentType('')
    setOtherIncomeImage(null)
    setOtherIncomeDeptId('')
    setOtherIncomeExpTypeId('')
    setOtherIncomeSaving(false)
    setCollectModal(false)
    refreshBalance()
    openWalletTxns(null)
  }

  function resetRestroForm() {
    setRestroLocation('')
    setRestroCash(''); setRestroCard(''); setRestroUpi('')
    setRestroZomatoOnline(''); setRestroZomatoDistrict('')
    setRestroSwiggyOnline(''); setRestroSwiggyDineout('')
    setRestroDesc(''); setRestroImage(null); setRestroError('')
  }

  function restroToPaise(v) { var n = Number(v); return (!v || isNaN(n) || n <= 0) ? 0 : Math.round(n * 100) }

  // One paise-rounded total, shared by the in-form "Total Collection" chip,
  // the footer Collect button, and the actual submit below — previously each
  // of the first two summed the raw rupee strings independently (one
  // paise-rounded, one not), which could show two different numbers for
  // what's supposed to be the same total.
  function restroFormTotalPaise() {
    return restroToPaise(restroCash) + restroToPaise(restroCard) + restroToPaise(restroUpi) +
      restroToPaise(restroZomatoOnline) + restroToPaise(restroZomatoDistrict) +
      restroToPaise(restroSwiggyOnline) + restroToPaise(restroSwiggyDineout)
  }

  async function submitRestroCollection() {
    if (restroSaving) return
    if (!restroLocation) { setRestroError('Select a location'); return }
    if (!restroDate) { setRestroError('Select the collection date'); return }
    var cashPaise = restroToPaise(restroCash)
    var cardPaise = restroToPaise(restroCard)
    var upiPaise = restroToPaise(restroUpi)
    var zomatoOnlinePaise = restroToPaise(restroZomatoOnline)
    var zomatoDistrictPaise = restroToPaise(restroZomatoDistrict)
    var swiggyOnlinePaise = restroToPaise(restroSwiggyOnline)
    var swiggyDineoutPaise = restroToPaise(restroSwiggyDineout)
    var totalPaise = restroFormTotalPaise()
    if (totalPaise <= 0) { setRestroError('Enter at least one collection amount'); return }
    stopAllVoice()
    setRestroSaving(true)
    setRestroError('')

    var imagePath = null
    if (restroImage) {
      var cF = await prepUpload(restroImage, 100)
      var ext = (cF.name && cF.name.indexOf('.') !== -1) ? cF.name.split('.').pop() : 'jpg'
      imagePath = 'wallet/restro/' + profile.id + '_' + Date.now() + '.' + ext
      var { error: upErr } = await supabase.storage.from('receipts').upload(imagePath, cF, { upsert: true })
      if (upErr) { setRestroError('Receipt upload failed: ' + upErr.message); setRestroSaving(false); return }
    }

    var locLabel = (RESTRO_LOCATIONS.find(function (l) { return l.v === restroLocation }) || {}).label || restroLocation
    var desc = restroDesc.trim() ? restroDesc.trim() + ' — ' + locLabel : locLabel
    var { data, error } = await supabase.rpc('fn_wallet_collect_restro', {
      p_location: restroLocation,
      p_collection_date: restroDate,
      p_cash_paise: cashPaise,
      p_card_paise: cardPaise,
      p_upi_paise: upiPaise,
      p_zomato_online_paise: zomatoOnlinePaise,
      p_zomato_district_paise: zomatoDistrictPaise,
      p_swiggy_online_paise: swiggyOnlinePaise,
      p_swiggy_dineout_paise: swiggyDineoutPaise,
      p_description: desc,
      p_receipt_path: imagePath,
    })
    if (error) { setRestroError('Collection failed: ' + error.message); setRestroSaving(false); return }
    try { await logActivity('WALLET_RESTRO_COLLECTION', locLabel + ' | ' + formatPoints(totalPaise)) } catch (_) {}

    alert('Logged ' + formatPoints(totalPaise) + ' — ' + locLabel + (data && data.receipt_no ? ' (#' + data.receipt_no + ')' : ''))
    resetRestroForm()
    setRestroSaving(false)
    setCollectModal(false)
    refreshBalance()
    openWalletTxns(null)
  }

  async function runBulkIssue() {
    var userIds = Object.keys(bulkSelected).filter(function (k) { return bulkSelected[k] })
    if (bulkSaving || !userIds.length || !bulkAmount || Number(bulkAmount) <= 0) return
    // The single-Issue flow requires a cash photo for every credit
    // (issuePoints: "Receipt image is required when issuing points").
    // Bulk issue is the same action, repeated -- it had no such check and
    // no UI to even take one, so it quietly bypassed a rule the app
    // otherwise always enforces for a wallet credit.
    if (!bulkImage) { alert('A cash photo is required for a bulk issue.'); return }
    var amountRupees = Math.round(Number(bulkAmount) * 100)
    // No hard cap (business call, QA audit MEDIUM #15) — just an extra
    // confirmation above a large batch total, since this is still N
    // independent issue_money calls with no single "undo the whole batch".
    var BULK_CONFIRM_THRESHOLD_PAISE = 10000000 // ₹1,00,000
    var batchTotalPaise = amountRupees * userIds.length
    if (batchTotalPaise >= BULK_CONFIRM_THRESHOLD_PAISE) {
      var confirmMsg = 'This will issue ' + formatPoints(amountRupees) + ' each to ' + userIds.length + ' users — '
        + formatPoints(batchTotalPaise) + ' total. Continue?'
      if (!(await appConfirm(confirmMsg))) return
    }
    stopAllVoice()
    setBulkSaving(true)
    var desc = bulkDesc.trim() || 'Bulk points issued by admin'
    var iF = await prepUpload(bulkImage, 100)
    var ext = iF.name.split('.').pop()
    var imgPath = 'wallet/issued/bulk_' + profile.id + '_' + Date.now() + '.' + ext
    var { error: upErr } = await supabase.storage.from('receipts').upload(imgPath, iF, { upsert: true })
    if (upErr) { alert('Image upload failed: ' + upErr.message); setBulkSaving(false); return }
    var succeeded = 0
    var failedUserIds = []
    var issuedTxnIds = []
    var CHUNK = 10
    for (var c = 0; c < userIds.length; c += CHUNK) {
      var chunk = userIds.slice(c, c + CHUNK)
      var results = await Promise.allSettled(chunk.map(function (uid) {
        return supabase.rpc('issue_money', { p_user_id: uid, p_amount_paise: amountRupees, p_description: desc })
      }))
      results.forEach(function (res, idx) {
        if (res.status === 'fulfilled' && !res.value.error) { succeeded++; if (res.value.data) issuedTxnIds.push(res.value.data) }
        else failedUserIds.push(chunk[idx])
      })
    }
    // One shared photo of the same cash pile, linked to every transaction it
    // covers -- same relationship a single Issue already has between its one
    // photo and its one transaction, just fanned out to all of them here.
    if (issuedTxnIds.length > 0) {
      var { error: linkErr } = await supabase.from('wallet_transactions').update({ issued_image_path: imgPath }).in('id', issuedTxnIds)
      if (linkErr) alert('Issued, but the receipt photo could not be attached to ' + issuedTxnIds.length + ' transaction(s): ' + linkErr.message)
    }
    try { await logActivity('WALLET_BULK_ISSUE', succeeded + ' users | ' + formatPoints(amountRupees) + ' each | ' + desc) } catch (_) {}
    if (failedUserIds.length > 0) {
      // The old message only gave a failure COUNT, with no way to tell which users
      // actually failed -- an admin trying to "finish the job" would either have to
      // guess, or re-select everyone again and re-issue to the ones that already
      // succeeded. Pre-select just the failed ones instead, so retrying is the safe
      // default rather than something that has to be worked out by hand.
      var failedNames = failedUserIds.map(function (uid) { return walletProfiles[uid]?.name || uid }).join(', ')
      alert('Done: ' + succeeded + ' issued, ' + failedUserIds.length + ' failed (' + failedNames + '). ' +
        'They\'re still selected below -- check the amount/description and run again to retry just them.')
      var retrySelected = {}
      failedUserIds.forEach(function (uid) { retrySelected[uid] = true })
      setBulkSelected(retrySelected)
      setBulkSaving(false)
      loadAllWallets()
      return
    }
    alert('Done: ' + succeeded + ' issued')
    setBulkSaving(false)
    setBulkMode(false)
    setBulkSelected({})
    setBulkAmount('')
    setBulkDesc('')
    setBulkImage(null)
    loadAllWallets()
  }

  // Same filter + merge the on-screen list applies (sortedTxns, further down)
  // — without it, a deleted expense's debit that the admin has hidden via
  // "Show deleted expenses" (or the cash/credit legs of a single expense that
  // the screen nets into one row) would show up as extra/different rows in
  // the export than what was actually on screen when Download was clicked.
  // includeDeleted forces deleted-expense rows (and the refunds reversing
  // them) in regardless of the on-screen "Show deleted expenses" toggle —
  // the PDF statement always wants them, since leaving them out is exactly
  // what made two unrelated balances look like they didn't add up (the
  // refund that explains a jump is tied to the same now-deleted expense's
  // reference_id as its debit, so hiding one hides both).
  // Shared with sortedTxns below -- walletTxns itself is already scoped to
  // the Time Period and Type filters (both re-fetch server-side via
  // openWalletTxns), so only the Search box's client-side text match needs
  // repeating here for the exports to show exactly what's on screen.
  function matchesTxnSearch(t) {
    var q = txnSearch.trim().toLowerCase()
    if (!q || t._isMarker) return true
    var qNum = q.replace(/[,\s]/g, '').replace(/pts?$/, '')
    var isExp = (t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id
    var xp = isExp ? expenseRefs[t.reference_id] : null
    var text = [
      t.description,
      xp && xp.description,
      xp && xp.expense_types?.name,
      xp && xp.expense_sub_types?.name,
    ].concat((xp && xp.expense_allocations || []).map(function (a) {
      return (a.expense_types?.name || '') + ' ' + (a.expense_sub_types?.name || '')
    })).filter(Boolean).join(' ').toLowerCase()
    if (qNum && /^\d+(\.\d+)?$/.test(qNum)) {
      if (Math.round(parseFloat(qNum) * 100) === (t.amount_paise || 0)) return true
      return new RegExp('(^|[^\\d,.])' + qNum.replace('.', '\\.') + '([^\\d,.]|$)').test(text.replace(/(\d),(?=\d)/g, '$1'))
    }
    return text.indexOf(q) !== -1
  }

  function getExportRows(includeDeleted) {
    var visible = walletTxns.filter(function (t) {
      if (includeDeleted || showDeletedTxns) return true
      var isExpRow = (t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id
      var xp = isExpRow ? expenseRefs[t.reference_id] : null
      return !(xp && xp.deleted_at)
    })
    var merged = mergeExpenseWalletRows(visible)
    var rows = merged.filter(matchesTxnSearch)
    // "Wallet Matched" checkpoints belong in the exported statement too --
    // that's the whole point of one (a reviewer re-matching this wallet
    // later shouldn't have to redo everything above a point someone already
    // confirmed). No amount/balance of their own, so both exports' gap/
    // continuity checks must skip them the same way they already skip a
    // merged row (see _isMarker checks in exportWalletPDF).
    var result = rows.concat(walletMarkers.map(function (m) {
      return {
        _isMarker: true,
        id: 'marker_' + m.id,
        created_at: m.created_at,
        _sortAt: m.created_at,
        type: 'credit',
        amount_paise: 0,
        balance_after_paise: null,
        description: 'All wallet balance matched',
        performed_by: m.created_by,
        reference_type: 'wallet_matched',
        reference_id: m.id,
      }
    }))
    // .filter() and .concat() above each return a brand-new array, so the
    // _trailingEdits marker mergeExpenseWalletRows stashed directly on its
    // result (not a second return value -- see its own comment) never
    // survives either call. Without it, exportWalletPDF's gap check always
    // reads an empty list and prints a false "balance moved" warning on
    // every row with a real, already-accounted-for trailing edit nearby.
    result._trailingEdits = merged._trailingEdits
    return result
  }

  // A transfer is logged (both sides) only once the recipient confirms it,
  // days after it was actually sent -- but it still carries the date the
  // sender meant it for (transfer_date, set once at send time). The on-screen
  // list already shows that date instead of the real logging time; these
  // exports didn't, so a statement for either wallet showed the acceptance
  // date instead of the date the money was actually sent for. Position and
  // balance_after_paise stay anchored to the real created_at (that's when the
  // balance actually moved) -- only this displayed date changes.
  function displayDateFor(t) {
    var tr = t.reference_type === 'transfer' && t.reference_id ? transferParties[t.reference_id] : null
    if (tr && tr.transfer_date && tr.transfer_date !== String(t.created_at).slice(0, 10)) return tr.transfer_date
    // A credit confirmed later than it was issued (confirm_wallet_receive
    // updates received_at, not created_at) sorts by received_at (see the
    // chrono sort above and in exportWalletPDF/sortedTxns) but printed
    // created_at here -- rows looked chronologically out of order on the
    // statement even though the sort itself was correct. received_at
    // equals created_at for every row that hasn't been confirmed later
    // (collections, debits, already-confirmed credits), so this only
    // changes anything for the pending-then-confirmed case.
    return t.received_at || t.created_at
  }

  // Swapping commas for semicolons (the old approach) still breaks on a
  // description containing a literal quote or a pasted newline. Proper
  // RFC4180 quoting: wrap in quotes (doubling any embedded quote) whenever
  // the field itself has a comma, quote, or newline -- otherwise leave it
  // bare, so the common case stays readable.
  function csvField(v) {
    var s = String(v == null ? '' : v)
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"'
    return s
  }

  function exportWalletCSV() {
    if (!walletTxns.length || !selectedWallet) return
    var userName = walletProfiles[selectedWallet.user_id]?.name || 'user'
    var headers = ['Date', 'Type', 'Amount (pts)', 'Balance After (pts)', 'Description', 'Performed By', 'Deleted']
    // getExportRows merges each expense's rows into one, but the merge
    // appends those merged rows by reference_id order (an implementation
    // detail of how it groups them), not by time -- same as the on-screen
    // list and the PDF, this needs its own sort by _sortAt afterward, newest
    // first to match the raw query order these rows would otherwise be in.
    var rows = getExportRows().sort(function (a, b) {
      return new Date(b._sortAt || b.received_at || b.created_at) - new Date(a._sortAt || a.received_at || a.created_at)
    }).map(function (t) {
      if (t._isMarker) {
        return [
          String(t.created_at).split('T')[0],
          'checkpoint',
          '', '',
          t.description + ' (by ' + (walletProfiles[t.performed_by]?.name || '—') + ')',
          walletProfiles[t.performed_by]?.name || '—',
          '',
        ].map(csvField).join(',')
      }
      var isExpRow = (t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id
      var isDeletedExp = isExpRow && !!expenseRefs[t.reference_id] && !!expenseRefs[t.reference_id].deleted_at
      var dd = displayDateFor(t)
      return [
        dd ? String(dd).split('T')[0] : '',
        t.type || '',
        t.amount_paise ? (t.amount_paise / 100) : 0,
        t.balance_after_paise ? (t.balance_after_paise / 100) : 0,
        t.description || '',
        walletProfiles[t.performed_by]?.name || '—',
        isDeletedExp ? 'Yes' : '',
      ].map(csvField).join(',')
    })
    var csv = '\uFEFF' + headers.map(csvField).join(',') + '\n' + rows.join('\n')
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'wallet_' + userName + '_' + new Date().toISOString().split('T')[0] + '.csv'; a.click()
  }

  async function exportWalletPDF() {
    if (!walletTxns.length || !selectedWallet || pdfBusy) return
    setPdfBusy(true)
    try {
      var jsPDFmod = await import('jspdf')
      var jsPDF = jsPDFmod.default || jsPDFmod.jsPDF
      var autoTableMod = await import('jspdf-autotable')
      var autoTable = autoTableMod.default || autoTableMod

      var doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })
      var fontOk = await registerPdfFont(doc)
      var FONT = fontOk ? 'NotoSans' : 'helvetica'
      var pageW = doc.internal.pageSize.getWidth()
      var pageH = doc.internal.pageSize.getHeight()

      // Chronological (oldest → newest) for bank-statement feel. Opening/
      // Closing/Total Credits/Total Debits are computed off the raw,
      // unfiltered history (same as the on-screen stat tiles) — a hidden
      // deleted expense's debit already happened and moved the real balance,
      // so it has to stay in these totals even though it's left out of the
      // row-by-row breakdown below.
      // Same fix as the on-screen stats tile: a pending credit's created_at is
      // when it was requested, not when the balance actually moved -- that
      // only happens at confirm_wallet_receive time (received_at), which can
      // be days later. Sorting by bare created_at understated "closing" by
      // exactly the pending amount whenever one was still outstanding.
      var rawChrono = walletTxns.slice().sort(function (a, b) {
        return new Date(a.received_at || a.created_at).getTime() - new Date(b.received_at || b.created_at).getTime()
      })

      var totalCr = 0, totalDb = 0
      rawChrono.forEach(function (t) {
        // A 'pending' credit hasn't touched the balance yet (see the stats
        // tile fix above) -- counting it here would overstate Total Credits
        // against a Closing Balance that hasn't actually moved for it.
        if (t.status === 'pending') return
        if (t.type === 'credit') totalCr += (t.amount_paise || 0)
        else totalDb += (t.amount_paise || 0)
      })
      var oldest = rawChrono[0]
      var newest = rawChrono[rawChrono.length - 1]
      var opening = oldest ? ((oldest.balance_after_paise || 0) - (oldest.type === 'credit' ? (oldest.amount_paise || 0) : -(oldest.amount_paise || 0))) : 0
      var closing = newest ? (newest.balance_after_paise || 0) : 0

      // The row-by-row breakdown mirrors what's on screen except for one
      // deliberate difference: deleted expenses print here always, on-screen
      // "Show deleted expenses" toggle or not — a statement that quietly
      // drops rows (and the refunds tied to them) is how a correct balance
      // ends up looking wrong to whoever reads it later.
      var chrono = getExportRows(true).sort(function (a, b) {
        return new Date(a._sortAt || a.received_at || a.created_at).getTime() - new Date(b._sortAt || b.received_at || b.created_at).getTime()
      })

      var userName = walletProfiles[selectedWallet.user_id]?.name || 'User'
      var userEmail = walletProfiles[selectedWallet.user_id]?.email || selectedWallet.email || ''
      var mm = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
      function fmtD(iso) {
        if (!iso) return '—'
        var d = new Date(iso.length === 10 ? iso + 'T00:00:00' : iso)
        return String(d.getDate()).padStart(2, '0') + '-' + mm[d.getMonth()] + '-' + d.getFullYear()
      }
      function fmtN(paise) {
        return ((paise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
      }
      // Structured Particulars lines for the hand-drawn column: a bold header (the
      // linked expense's type > sub-type when there is one, else the transaction's
      // own ref kind), the description, then whatever context that reference type
      // offers — sub-type fields, a per-allocation breakdown with right-pinned
      // amounts, event name, counterparty, payment mode, etc.
      function particularsLinesFor(t) {
        if (t._isMarker) {
          return [
            { kind: 'header', text: 'WALLET MATCHED' },
            { kind: 'desc', text: t.description },
            { kind: 'chip', text: 'by ' + (walletProfiles[t.performed_by]?.name || '—') },
          ]
        }
        var refLabel = REF_TYPE_LABELS[t.reference_type] || (t.reference_type || '')
        var refNo = t.reference_id ? String(t.reference_id).slice(0, 10) : ''
        var e = (t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id
          ? expenseRefs[t.reference_id] : null
        var tn = (e && e.expense_types?.name) || ''
        var stn = (e && e.expense_sub_types?.name) || ''

        var lines = [{ kind: 'header', text: tn ? (tn + (stn ? ' > ' + stn : '')) : (refLabel + (refNo ? ' #' + refNo : '')) }]
        // The debit already happened and stays in this statement for audit even
        // after the expense is deleted (see getExportRows/showDeletedTxns) —
        // without this line it prints identically to a live expense.
        if (e && e.deleted_at) lines.push({ kind: 'status', text: 'DELETED EXPENSE' })
        lines.push({ kind: 'desc', text: t.description || '—' })

        if (e) {
          // Sub-type custom fields (vendor, employee, casual type, slip no, etc.), resolving
          // lookup fields to their display names — mirrors the on-screen transaction list.
          var subFields = (e.expense_sub_types && e.expense_sub_types.extra_fields) || []
          var meta = e.metadata || {}
          var fieldBits = []
          subFields.forEach(function (f) {
            var val = meta[f.key]
            if (val == null || val === '') return
            var display = val
            if (f.type === 'lookup' && f.source) display = expLookupLabels[f.source + ':' + String(val)] || val
            fieldBits.push((f.label || f.key) + ': ' + display)
          })
          if (e.vendor_name && !fieldBits.some(function (b) { return b.slice(b.indexOf(': ') + 2) === e.vendor_name })) {
            fieldBits.unshift('Vendor: ' + e.vendor_name)
          }
          if (fieldBits.length > 0) lines.push({ kind: 'chip', text: fieldBits.join('   ·   ') })

          var allocs = e.expense_allocations || []
          if (allocs.length > 1) {
            allocs.forEach(function (a) {
              var atn = a.expense_types?.name || ''
              var astn = a.expense_sub_types?.name || ''
              var differs = atn && (atn !== tn || astn !== stn)
              var typeLabel = differs ? (' [' + atn + (astn ? ' > ' + astn : '') + ']') : ''
              lines.push({ kind: 'alloc', text: (a.department || 'Unassigned') + typeLabel, amount: fmtN(a.amount_paise) })
            })
          } else if (allocs.length === 1 && allocs[0].department) {
            lines.push({ kind: 'chip', text: allocs[0].department })
          }
          if (e._event_name) lines.push({ kind: 'tag', text: e._event_name })
          if (e.expense_date) lines.push({ kind: 'chip', text: 'Expense date: ' + fmtD(e.expense_date) })
        } else if (t.reference_type === 'transfer' && t.reference_id) {
          var tr = transferParties[t.reference_id]
          if (tr) {
            var cpId = t.type === 'debit' ? tr.to_user_id : tr.from_user_id
            var cpName = walletProfiles[cpId]?.name
            if (cpName) lines.push({ kind: 'chip', text: (t.type === 'debit' ? '→ ' : '← ') + cpName })
          }
        } else if (t.reference_type === 'collection' || t.reference_type === 'other_income') {
          var bits = []
          if (t.payment_mode) bits.push(t.payment_mode)
          if (t.receipt_no) bits.push('Receipt #' + t.receipt_no)
          if (bits.length) lines.push({ kind: 'chip', text: bits.join('   ·   ') })
        } else if (t.reference_type === 'issued') {
          lines.push({ kind: 'chip', text: 'Issued by admin' })
        } else if (t.reference_type === 'deducted') {
          lines.push({ kind: 'chip', text: 'Deducted by admin' })
        } else if (t.reference_type === 'opening') {
          lines.push({ kind: 'chip', text: 'Opening balance' })
        }
        return lines
      }

      var periodFrom = txnFrom || (oldest ? oldest.created_at.split('T')[0] : '')
      var periodTo = txnTo || (newest ? newest.created_at.split('T')[0] : '')

      // Header
      doc.setFont(FONT, 'bold'); doc.setFontSize(14)
      doc.text('WALLET STATEMENT', 10, 14)
      doc.setFont(FONT, 'normal'); doc.setFontSize(8); doc.setTextColor(120)
      doc.text('Generated ' + new Date().toLocaleString('en-IN'), pageW - 10, 14, { align: 'right' })
      doc.setTextColor(0)

      doc.setFontSize(9)
      var y = 22
      doc.setFont(FONT, 'bold'); doc.text('Account:', 10, y)
      doc.setFont(FONT, 'normal'); doc.text(userName + (userEmail ? '  (' + userEmail + ')' : ''), 28, y)
      y += 5
      doc.setFont(FONT, 'bold'); doc.text('Period:', 10, y)
      var chronoTxnCount = chrono.filter(function (t) { return !t._isMarker }).length
      var chronoMarkerCount = chrono.length - chronoTxnCount
      doc.setFont(FONT, 'normal'); doc.text(fmtD(periodFrom) + '  to  ' + fmtD(periodTo) + '     (' + chronoTxnCount + ' transactions' + (chronoMarkerCount > 0 ? ', ' + chronoMarkerCount + ' matched checkpoint' + (chronoMarkerCount > 1 ? 's' : '') : '') + ')', 28, y)
      y += 5
      // The summary strip below totals the WHOLE period regardless of the
      // search box (same reason a hidden deleted expense still counts: the
      // money already moved either way) -- the table only lists rows that
      // matched. Printed explicitly so a search left active when exporting
      // doesn't read as the totals not matching the table.
      if (txnSearch.trim()) {
        doc.setFontSize(7.5); doc.setTextColor(150)
        doc.text('Totals below are for the whole period above -- "' + txnSearch.trim() + '" only filters which rows the table lists.', 10, y)
        doc.setTextColor(0); doc.setFontSize(9)
        y += 4
      }
      y += 2

      // Summary strip
      autoTable(doc, {
        startY: y,
        head: [['Opening Balance', 'Total Credits', 'Total Debits', 'Closing Balance']],
        body: [[
          fmtN(opening),
          '+' + fmtN(totalCr),
          '-' + fmtN(totalDb),
          fmtN(closing),
        ]],
        styles: { font: FONT, fontSize: 9, halign: 'right', cellPadding: 2 },
        headStyles: { font: FONT, fillColor: [50, 50, 50], textColor: 255, fontStyle: 'bold', halign: 'right', fontSize: 8 },
        columnStyles: {
          0: { cellWidth: 47.5 },
          1: { cellWidth: 47.5, textColor: [16, 128, 60] },
          2: { cellWidth: 47.5, textColor: [180, 30, 30] },
          3: { cellWidth: 47.5, fontStyle: 'bold' },
        },
        margin: { left: 10, right: 10 },
      })

      // Main ledger
      var dateMeta = []
      var particularsMeta = []
      var body = chrono.map(function (t, idx) {
        var dt = t.created_at ? new Date(t.created_at) : null
        var ddFor = displayDateFor(t)
        var isBackdated = dt && String(ddFor).slice(0, 10) !== String(t.created_at).slice(0, 10)
        // A backdated transfer's TIME label would otherwise pair the real
        // logging time with the business date shown above it -- e.g.
        // "01-Oct / 14:32" when 14:32 was actually three days later. Printing
        // the real date alongside its own time instead keeps the pair true.
        var dm = {
          top: dt ? fmtD(String(ddFor).split('T')[0]) : '—',
          bottom: !dt ? '' : (isBackdated ? fmtD(t.created_at.split('T')[0]) + ' ' + dt.toTimeString().slice(0, 5) : dt.toTimeString().slice(0, 5)),
        }
        dateMeta.push(dm)
        var pLines = particularsLinesFor(t)
        // chrono is oldest -> newest, so idx-1 is the row right before this one
        // on the page. If this row's own balance doesn't follow from that row
        // plus this row's own amount, something not printed here (a filtered-
        // out type, or "Show deleted expenses" being off — which hides a
        // deleted expense's debit AND the refund reversing it together)
        // moved it in between. Called out instead of left for someone to
        // notice the numbers don't add up and go digging.
        var prevRow = chrono[idx - 1]
        // A merged (edited) row's own amount/balance pair was never one atomic
        // step -- it can legitimately span other unrelated rows in between --
        // so neither it nor a merged neighbor can be checked this way (mirrors
        // the on-screen gap check in renderTxnRow).
        if (prevRow && !t._isMerged && !t._isMarker && !prevRow._isMerged && !prevRow._isMarker) {
          var expectedBal = (prevRow.balance_after_paise || 0) + (t.type === 'credit' ? (t.amount_paise || 0) : -(t.amount_paise || 0))
          var balGap = (t.balance_after_paise || 0) - expectedBal
          if (Math.abs(balGap) >= 100) {
            // Net out any trailing edit (an amendment to some OTHER expense)
            // whose own real timestamp falls strictly between these two rows --
            // a known, accounted-for amount, not a missing one.
            var _tTime = new Date(t._sortAt || t.received_at || t.created_at).getTime()
            var _pTime = new Date(prevRow._sortAt || prevRow.received_at || prevRow.created_at).getTime()
            var _lo = Math.min(_tTime, _pTime), _hi = Math.max(_tTime, _pTime)
            var _explained = (chrono._trailingEdits || []).reduce(function (s, e) {
              var et = new Date(e.created_at).getTime()
              if (et <= _lo || et >= _hi) return s
              return s + (e.type === 'credit' ? (e.amount_paise || 0) : -(e.amount_paise || 0))
            }, 0)
            var _residual = balGap - _explained
            if (Math.abs(_residual) >= 100) {
              pLines.push({ kind: 'warn', text: (_residual > 0 ? '+' : '−') + fmtN(Math.abs(_residual)) + ' moved the balance from activity not in this statement' })
            }
          }
        }
        particularsMeta.push(pLines)
        if (t._isMarker) {
          return [plainDateLines(dm, ''), plainParticularsLines(pLines).join('\n'), '', '', '']
        }
        var isCredit = t.type === 'credit'
        var amt = fmtN(t.amount_paise || 0)
        return [
          plainDateLines(dm, ''),
          plainParticularsLines(pLines).join('\n'),
          isCredit ? '' : amt,
          isCredit ? amt : '',
          fmtN(t.balance_after_paise || 0),
        ]
      })

      var statementHooks = makeStatementCellHooks(doc, FONT, {
        dateCol: 0, particularsCol: 1, dateMeta: dateMeta, particularsMeta: particularsMeta,
        topLabel: 'DATE', bottomLabel: 'TIME',
      })

      autoTable(doc, {
        startY: doc.lastAutoTable.finalY + 6,
        // columnStyles' halign only ever reaches body cells (jspdf-autotable applies it
        // exclusively to sectionName === 'body'), so Debit/Credit/Balance need their own
        // per-cell halign here to land over the right-aligned figures below.
        head: [['Date', 'Particulars',
          { content: 'Debit', styles: { halign: 'right' } },
          { content: 'Credit', styles: { halign: 'right' } },
          { content: 'Balance', styles: { halign: 'right' } }]],
        body: body,
        styles: { font: FONT, fontSize: 8, cellPadding: 1.5, overflow: 'linebreak', valign: 'top' },
        headStyles: { font: FONT, fillColor: [50, 50, 50], textColor: 255, fontStyle: 'bold' },
        columnStyles: {
          0: { cellWidth: 26, fontSize: 7 },
          1: { cellWidth: 'auto' },
          2: { cellWidth: 22, halign: 'right', textColor: [180, 30, 30] },
          3: { cellWidth: 22, halign: 'right', textColor: [16, 128, 60] },
          4: { cellWidth: 24, halign: 'right', fontStyle: 'bold' },
        },
        // bottom margin reserves real clearance before the page edge, so a
        // page breaks before content gets as close as didDrawPage's fixed-
        // position footer (see pdfStatementTable.js's 'tag' kind comment).
        margin: { left: 10, right: 10, bottom: 18 },
        didParseCell: statementHooks.didParseCell,
        willDrawCell: statementHooks.willDrawCell,
        didDrawCell: statementHooks.didDrawCell,
        didDrawPage: function () {
          doc.setFontSize(7); doc.setTextColor(120)
          doc.text('Page ' + doc.internal.getCurrentPageInfo().pageNumber, pageW - 10, pageH - 6, { align: 'right' })
          doc.text('Ambria Ops · Wallet statement for ' + userName, 10, pageH - 6)
          doc.setTextColor(0)
        },
      })

      await openOrSharePdf(doc, 'wallet_' + userName.replace(/[^a-z0-9]+/gi, '_') + '_' + new Date().toISOString().slice(0, 10) + '.pdf')
      try { await logActivity('WALLET_PDF_EXPORT', userName + ' | ' + chrono.length + ' txns') } catch (_) {}
    } catch (err) {
      alert('PDF export failed: ' + (err.message || err))
    } finally {
      setPdfBusy(false)
    }
  }

  // ═══════════════════════════════════════════════
  // MODAL HELPERS — Shared across dashboard / wallets / transactions views
  // ═══════════════════════════════════════════════
  function renderIssueModal() {
    if (!issueModal) return null
    return (
      <BottomSheet open={true} onClose={function () { setIssueModal(null); setIssueImage(null) }} title={issueType === 'debit' ? 'Deduct Points' : 'Issue Points'}>
        <div className="space-y-4">
          {/* What this does, before anything that depends on it. */}
          <div className="flex items-center bg-slate-100 rounded-xl p-1">
            {[['credit', '+ Credit', 'text-emerald-700'], ['debit', '− Debit', 'text-red-700']].map(function (opt) {
              var on = issueType === opt[0]
              return (
                <button key={opt[0]} type="button" onClick={function () { setIssueType(opt[0]) }}
                  aria-pressed={on}
                  className={"flex-1 h-9 text-[13px] font-bold rounded-lg transition-colors " +
                    (on ? "bg-white shadow-sm " + opt[2] : "text-slate-500 hover:text-slate-800")}>
                  {opt[1]}
                </button>
              )
            })}
          </div>

          {(function () {
            var who = walletProfiles[issueModal.user_id] || {}
            var bal = issueModal.balance_paise || 0
            return (
              <div className="flex items-center gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200">
                <span className={"shrink-0 w-11 h-11 rounded-full inline-flex items-center justify-center text-[16px] font-bold " + avatarTint(who.name)}>
                  {(who.name || '?').charAt(0).toUpperCase()}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px] font-bold text-slate-900 truncate">{who.name || '—'}</span>
                  <span className="block text-[12px] text-slate-500">Current balance</span>
                </span>
                <span className={"shrink-0 px-3 py-1.5 rounded-full text-[13px] font-bold tabular-nums " +
                  (bal < 0 ? "bg-red-100 text-red-700" : bal === 0 ? "bg-slate-200 text-slate-600" : "bg-emerald-100 text-emerald-700")}
                  data-notranslate>{formatPoints(bal)}</span>
              </div>
            )
          })()}

          <div>
            <label htmlFor="issue-amount" className="flex items-center gap-2 text-[13px] font-bold text-slate-800 mb-1.5">
              <Icon name="rupee" size={15} className="shrink-0 text-slate-400" />
              Amount (Points)
              <span className="text-red-500">*</span>
            </label>
            <input id="issue-amount" type="number" min="1" step="any" inputMode="decimal" value={issueAmount}
              onChange={function (e) { setIssueAmount(e.target.value) }}
              placeholder="0"
              className="w-full h-[52px] px-3.5 bg-white border border-slate-200 rounded-xl text-[20px] font-bold text-slate-900 tabular-nums placeholder:font-normal placeholder:text-slate-300 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow"
              style={{ fontSize: '20px' }} />
          </div>

          <div>
            <label className="flex items-center gap-2 text-[13px] font-bold text-slate-800 mb-1.5">
              <Icon name="fileText" size={15} className="shrink-0 text-slate-400" />
              Description
            </label>
            <VoiceInput type="text" value={issueDesc} onChange={function (e) { setIssueDesc(e.target.value) }}
              placeholder="e.g. Weekly allowance, Reimbursement..."
              maxLength="300"
              className="w-full px-3.5 py-3 bg-white border border-slate-200 rounded-xl text-[14px] text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow"
              style={{ fontSize: '16px' }} />
          </div>

          <div>
            <label className="flex items-center gap-2 text-[13px] font-bold text-slate-800 mb-1.5">
              <Icon name="camera" size={15} className="shrink-0 text-slate-400" />
              Cash Photo
            </label>
            {issueImage ? (
              <div className="flex items-center gap-2.5 px-3 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200">
                <Icon name="checkCircle" size={16} className="shrink-0 text-emerald-600" />
                <span className="flex-1 min-w-0 text-[13px] font-medium text-emerald-800 truncate">{issueImage.name}</span>
                <button type="button" onClick={function () { setIssueImage(null) }}
                  aria-label="Remove photo"
                  className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-lg text-red-600 hover:bg-red-100 transition-colors">
                  <Icon name="close" size={14} />
                </button>
              </div>
            ) : (
              <button type="button" onClick={function () { setCameraFor('issue') }}
                className="flex flex-col items-center justify-center gap-1 w-full py-5 rounded-xl border-2 border-dashed border-slate-300 bg-white text-center hover:border-indigo-400 hover:bg-indigo-50/40 transition-colors">
                <span className="text-indigo-500"><Icon name="camera" size={20} /></span>
                <span className="text-[13px] font-semibold text-indigo-600">Tap to attach photo</span>
                <span className="text-[11px] text-slate-400">Proof of the cash handed over</span>
              </button>
            )}
          </div>

          <div className="flex gap-3 pt-1">
            <button type="button" onClick={function () { setIssueModal(null); setIssueImage(null) }}
              className="flex-1 h-12 rounded-xl text-[14px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 active:scale-[0.98] transition-all">
              Cancel
            </button>
            {(function () {
              // Disabled until there is an amount, and it says so by being flat
              // grey rather than a washed-out version of the live button — a pale
              // purple button reads as "loading", not as "not yet".
              var ready = !issueSaving && issueAmount && Number(issueAmount) > 0
              var debit = issueType === 'debit'
              return (
                <button type="button" onClick={issuePoints} disabled={!ready}
                  className={"flex-1 h-12 inline-flex items-center justify-center gap-1.5 rounded-xl text-[14px] font-bold text-white transition-all " +
                    (!ready ? "bg-slate-300 cursor-not-allowed"
                      : debit
                        ? "bg-gradient-to-b from-red-500 to-red-600 shadow-[0_2px_8px_rgba(220,38,38,0.30)] hover:from-red-600 hover:to-red-700 active:scale-[0.98]"
                        : "bg-gradient-to-b from-indigo-500 to-indigo-600 shadow-[0_2px_8px_rgba(79,70,229,0.30)] hover:from-indigo-600 hover:to-indigo-700 active:scale-[0.98]")}>
                  {issueSaving
                    ? (debit ? 'Deducting…' : 'Issuing…')
                    : (
                      <>
                        {debit ? 'Deduct' : 'Issue'}
                        {ready && <span className="tabular-nums" data-notranslate>{Number(issueAmount).toLocaleString('en-IN') + ' pts'}</span>}
                      </>
                    )}
                </button>
              )
            })()}
          </div>
        </div>
        {cameraFor === 'issue' && (
          <CameraCapture onCapture={function (file) { setIssueImage(file); setCameraFor(null) }} onClose={function () { setCameraFor(null) }} />
        )}
      </BottomSheet>
    )
  }

  function renderReceiveModal() {
    if (!receiveModal) return null
    return (
      <BottomSheet open={true} onClose={function () { setReceiveModal(null); setReceiveImage(null) }} title="Confirm Cash Received">
        <div className="space-y-4">
          <p className="text-sm text-gray-500">Amount: <span className="font-bold text-green-700">{formatPoints(Math.abs(receiveModal.amount_paise))}</span></p>
          <p className="text-xs text-gray-400">{receiveModal.description || '—'}</p>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">📷 Receipt Photo</label>
            {receiveImage ? (
              <div className="flex items-center gap-2">
                <span className="text-xs text-green-600 font-medium truncate flex-1">✓ {receiveImage.name}</span>
                <button onClick={function () { setReceiveImage(null) }}
                  className="text-xs text-red-500 font-bold hover:text-red-700">✕</button>
              </div>
            ) : (
              <button type="button" onClick={function () { setCameraFor('receive') }}
                className="block w-full py-3 text-center text-sm text-amber-700 border-2 border-dashed border-amber-300 rounded-lg hover:bg-amber-50 transition-colors font-medium">
                📷 Take photo of cash received
              </button>
            )}
          </div>
          <div className="flex gap-3 pt-2">
            <button onClick={function () { setReceiveModal(null); setReceiveImage(null) }}
              className="flex-1 py-3 text-sm text-gray-600 bg-gray-100 rounded-xl hover:bg-gray-200 transition-colors font-semibold">Cancel</button>
            <button onClick={confirmReceive} disabled={receiveSaving}
              className="flex-1 py-3 text-sm text-white bg-green-600 rounded-xl hover:bg-green-700 disabled:opacity-50 transition-colors font-semibold">
              {receiveSaving ? 'Confirming...' : '✓ Confirm Received'}
            </button>
          </div>
        </div>
        {cameraFor === 'receive' && (
          <CameraCapture onCapture={function (file) { setReceiveImage(file); setCameraFor(null) }} onClose={function () { setCameraFor(null) }} />
        )}
      </BottomSheet>
    )
  }

  function renderCollectModal() {
    if (!collectModal) return null
    var pendCashP = collectBalance ? Number(collectBalance.pending_cash_paise || 0) : 0
    var pendBankP = collectBalance ? Number(collectBalance.pending_bank_paise || 0) : 0
    var pendTaxP = collectBalance ? Number(collectBalance.pending_tax_paise || 0) : 0
    var agrCashP = collectBalance ? Number(collectBalance.agreed_cash_paise || 0) : 0
    var agrBankP = collectBalance ? Number(collectBalance.agreed_bank_paise || 0) : 0
    var colCashP = collectBalance ? Number(collectBalance.collected_cash_paise || 0) : 0
    var colBankP = collectBalance ? Number(collectBalance.collected_bank_paise || 0) : 0
    var taxP = collectBalance ? Number(collectBalance.tax_amount_paise || 0) : 0
    var canSubmit = collectEventId && collectMode && collectAmount && Number(collectAmount) > 0 && collectTxnDate && (collectMode === 'cash' || collectImage) && (collectMode === 'cash' || collectBankPaymentType) && !collectSaving
    return (
      <BottomSheet open={true} onClose={function () { setCollectModal(false) }} title="Collect Payment">
        <div className="space-y-4">
          <div className={"grid gap-2 " + (canRestroCollection ? "grid-cols-3" : "grid-cols-2")}>
            {[{ v: 'event', label: 'Event Collection' }, { v: 'other_income', label: 'Other Income' }, { v: 'restro', label: 'Restro Collection' }].filter(function (opt) {
              return opt.v !== 'restro' || canRestroCollection
            }).map(function (opt) {
              var active = collectKind === opt.v
              return (
                <button key={opt.v} type="button" aria-pressed={active}
                  onClick={function () { setCollectKind(opt.v) }}
                  className={"h-11 rounded-xl border text-[11.5px] font-bold leading-tight px-1 transition-colors " +
                    (active ? "bg-indigo-600 border-indigo-600 text-white" : "bg-white border-slate-300 text-slate-700")}>
                  {opt.label}
                </button>
              )
            })}
          </div>

          {collectKind === 'event' && (
          <>
          <EventDatePicker label="1. Event Date" value={collectDate} collapsible
            onChange={function (dateStr) { loadFunctionsForDate(dateStr) }} />

          {collectDate && (
            <div>
              <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em] mb-2">2. Select Function</label>
              {collectFunctionsLoading && <p className="text-xs text-gray-400">Loading...</p>}
              {!collectFunctionsLoading && collectEvents.length === 0 && (
                <p className="text-xs text-gray-400 mb-2">No functions on this date</p>
              )}
              {!collectFunctionsLoading && canCreateTentativeEvent && (
                <button type="button" onClick={openTentativeModal}
                  className="w-full mb-2 py-2 text-xs font-semibold text-indigo-600 border border-dashed border-indigo-300 rounded-lg hover:bg-indigo-50 transition-colors">
                  + Booking not in the list? Create tentative event
                </button>
              )}
              {collectAllEventRows.length > 0 && (function () {
                var buckets = buildDeptContractBuckets(collectAllEventRows)
                function renderFunctionCard(ev, showDate) {
                  var selected = String(ev.id) === collectEventId
                  return (
                    <div key={ev.id} role="button" tabIndex={0}
                      onClick={function () { selectCollectFunction(String(ev.id)) }}
                      onKeyDown={function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectCollectFunction(String(ev.id)) } }}
                      className={"w-full text-left px-3 py-2.5 rounded-xl border transition-colors cursor-pointer " +
                        (selected ? "border-indigo-500 ring-1 ring-indigo-500 bg-indigo-50" : "border-slate-200 hover:border-slate-300 bg-white")}>
                      <div className={"text-[13px] font-bold " + (selected ? "text-indigo-900" : "text-slate-900")}>
                        {ev.event_name + (ev.client_name ? ' — ' + ev.client_name : '')}
                      </div>
                      <div className={"text-[12px] " + (selected ? "text-indigo-700" : "text-slate-500")}>
                        {[showDate ? formatDate(ev.function_date) : null, ev.venue_name, ev.location].filter(Boolean).join(' · ')}{ev.session ? ' · ' + ev.session : ''}
                      </div>
                      {(ev.department || ev.contract_no) && (
                        <div className="flex items-center gap-1.5 mt-1">
                          <DeptChip name={ev.department} />
                          {ev.contract_no && (
                            <span className="text-[10px] font-mono text-gray-500">#{ev.contract_no}</span>
                          )}
                        </div>
                      )}
                      {ev.created_user_name && (
                        <div className={"text-[11px] mt-0.5 " + (selected ? "text-blue-600" : "text-gray-400")}>
                          Contract by {ev.created_user_name}
                        </div>
                      )}
                      {(ev.contact_number || ev.secondary_contact) && (
                        <div className="flex flex-wrap items-center gap-2 mt-1.5 text-xs">
                          {ev.contact_person && <span className="text-gray-500">{ev.contact_person}:</span>}
                          {ev.contact_number && (
                            <a href={"tel:" + String(ev.contact_number).replace(/[^0-9+]/g, '')}
                              onClick={function (e) { e.stopPropagation() }}
                              className="inline-flex items-center gap-1 text-indigo-600 hover:text-indigo-800 font-medium">
                              <Icon name="phone" size={13} className="shrink-0" />
                              {ev.contact_number}
                            </a>
                          )}
                          {ev.secondary_contact && (
                            <a href={"tel:" + String(ev.secondary_contact).replace(/[^0-9+]/g, '')}
                              onClick={function (e) { e.stopPropagation() }}
                              className="inline-flex items-center gap-1 text-indigo-600 hover:text-indigo-800">
                              <Icon name="phone" size={13} className="shrink-0" />
                              {ev.secondary_contact}
                            </a>
                          )}
                        </div>
                      )}
                    </div>
                  )
                }
                // A contract is selectable in one tap, same as a plain
                // function — collecting against it doesn't need the guest's
                // specific date, since the balance shown is already the
                // whole contract's (see selectCollectFunction). It anchors
                // to the earliest function in the pool; which one just
                // names the collection in the receipt description, nothing
                // financial depends on it.
                return (
                  <div className="space-y-1.5">
                    {buckets.map(function (b) {
                      if (!b.isContract) return renderFunctionCard(b.functions[0], false)
                      var anchorId = String(b.functions[0].id)
                      var selected = b.functions.some(function (f) { return String(f.id) === collectEventId })
                      return (
                        <div key={b.key} role="button" tabIndex={0}
                          onClick={function () { selectCollectFunction(anchorId) }}
                          onKeyDown={function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectCollectFunction(anchorId) } }}
                          className={"w-full text-left px-3 py-2.5 rounded-xl border transition-colors cursor-pointer " +
                            (selected ? "border-indigo-500 ring-1 ring-indigo-500 bg-indigo-50" : "border-slate-200 hover:border-slate-300 bg-white")}>
                          <div className="flex items-start justify-between gap-1.5">
                            <div className={"text-[13px] font-bold " + (selected ? "text-indigo-900" : "text-slate-900")}>{b.clientName}</div>
                            <span className="shrink-0 text-[9px] font-extrabold uppercase tracking-[0.05em] leading-none px-1.5 py-[3px] rounded bg-indigo-100 text-indigo-600">
                              {b.functions.length} dates
                            </span>
                          </div>
                          <div className={"text-[12px] " + (selected ? "text-indigo-700" : "text-slate-500")}>{b.venueName}</div>
                          <div className="flex items-center gap-1.5 mt-1">
                            <DeptChip name={b.department} />
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )
              })()}
            </div>
          )}

          {collectJustSaved && (
            <div className="flex items-center gap-2 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-lg px-3 py-2 text-[12px] font-semibold">
              <Icon name="check" size={14} className="shrink-0" />
              Collected — balance below is updated. Log another, or close when done.
            </div>
          )}

          {collectEventId && (
            <div ref={collectBalanceRef} className="bg-gray-50 rounded-lg px-3 py-2.5 scroll-mt-3">
              {collectBalanceLoading ? (
                <p className="text-xs text-gray-400">Loading balance...</p>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-3 mb-2">
                    <div className="text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em]">Pending Balance</div>
                    {/* Cash ×10. A faint dot, not a labelled button. */}
                    <button type="button" aria-hidden="true" tabIndex={-1}
                      onClick={function () { setShowActualCash(!showActualCash) }}
                      className="shrink-0 p-1.5 -m-1.5">
                      <span className="block w-2.5 h-2.5 rounded-full bg-slate-200 opacity-25" />
                    </button>
                  </div>
                  {/* Nil is slate, owed is red, settled is emerald. Three states,
                      three answers — a dash in green used to mean both "nothing
                      to collect" and "nothing here at all". */}
                  <div className="flex flex-wrap gap-x-6 gap-y-3">
                    <div>
                      <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                        <Icon name="banknote" size={13} className="shrink-0 text-slate-400" />
                        Cash
                      </div>
                      <div className={"mt-0.5 text-[15px] font-bold tabular-nums whitespace-nowrap " +
                        (pendCashP > 0 ? "text-red-600" : (agrCashP > 0 || colCashP > 0) ? "text-emerald-600" : "text-slate-400")}
                        data-notranslate>
                        {agrCashP > 0 ? formatPoints(pendCashP * (showActualCash ? 10 : 1)) : (colCashP > 0 ? formatPoints(colCashP * (showActualCash ? 10 : 1)) + ' collected' : '—')}
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                        <Icon name="bank" size={13} className="shrink-0 text-slate-400" />
                        Bank
                      </div>
                      <div className={"mt-0.5 text-[15px] font-bold tabular-nums whitespace-nowrap " +
                        (pendBankP > 0 ? "text-red-600" : (agrBankP > 0 || colBankP > 0) ? "text-emerald-600" : "text-slate-400")}
                        data-notranslate>
                        {agrBankP > 0 ? formatPoints(pendBankP) : (colBankP > 0 ? formatPoints(colBankP) + ' collected' : '—')}
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                        <Icon name="receipt" size={13} className="shrink-0 text-slate-400" />
                        Tax
                      </div>
                      <div className={"mt-0.5 text-[15px] font-bold tabular-nums whitespace-nowrap " +
                        (pendTaxP > 0 ? "text-red-600" : taxP > 0 ? "text-emerald-600" : "text-slate-400")}
                        data-notranslate>
                        {taxP > 0 ? formatPoints(pendTaxP) : '—'}
                      </div>
                    </div>
                  </div>
                  {agrCashP === 0 && agrBankP === 0 && taxP === 0 && (
                    <div className="text-xs text-gray-400 mt-1.5">No agreed split set from LMS</div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Every collection against this contract, LMS and Ambria Ops
              together — same merged history Event Financials shows, so
              whoever's collecting can see what's already come in before
              asking for more, not just what the Pending Balance above nets
              out to. */}
          {collectEventId && (
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <button type="button" onClick={function () { setCollectHistoryOpen(!collectHistoryOpen) }}
                className="w-full flex items-center justify-between gap-2 px-3 py-2 bg-white hover:bg-slate-50 transition-colors">
                <span className="flex items-center gap-1.5 text-[11.5px] font-bold text-slate-600">
                  <Icon name="receipt" size={13} className="text-slate-400" />
                  Contract collection history
                  {collectHistory && collectHistory.length > 0 && (
                    <span className="inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full bg-slate-100 text-slate-500 text-[10px] font-bold">
                      {collectHistory.length}
                    </span>
                  )}
                </span>
                <Icon name={collectHistoryOpen ? 'chevronDown' : 'chevronRight'} size={13} className="text-slate-400" />
              </button>
              {collectHistoryOpen && (
                <div className="px-3 py-2 border-t border-slate-100 bg-slate-50/60">
                  {collectHistoryLoading ? (
                    <p className="text-xs text-gray-400">Loading collection history...</p>
                  ) : collectHistoryError ? (
                    <p className="text-xs text-red-600">{collectHistoryError}</p>
                  ) : !collectHistory || collectHistory.length === 0 ? (
                    <p className="text-xs text-gray-400">No collections on record for this contract yet.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {collectHistory.map(function (p) {
                        return (
                          <div key={p.key} className={'flex items-start justify-between gap-2 text-[11.5px] bg-white border border-slate-100 rounded-lg px-2.5 py-2' + (p.isCancelled ? ' opacity-40 line-through' : '')}>
                            <div className="min-w-0">
                              <div className="font-semibold text-slate-800">
                                {p.date ? formatDate(p.date) : '—'}
                                {' · '}{p.isCash ? 'Cash' : 'Bank'}
                                {' · '}
                                <span className={p.source === 'lms' ? 'text-amber-700' : 'text-emerald-700'}>
                                  {p.source === 'lms' ? 'LMS' : 'Ambria Ops'}
                                </span>
                                {p.direction === 'out' && (
                                  <span className="ml-1.5 inline-flex items-center px-1.5 rounded text-[10px] font-bold uppercase bg-rose-100 text-rose-700">
                                    Reversal
                                  </span>
                                )}
                                {p.isCancelled && (
                                  <span title={p.cancelRemarks || (p.source === 'lms' ? 'Cancelled in LMS' : 'Cancelled')} className="ml-1.5 inline-flex items-center px-1.5 rounded text-[10px] font-bold uppercase bg-rose-100 text-rose-700">
                                    Cancelled
                                  </span>
                                )}
                              </div>
                              <DescriptionNote text={p.description} label="Remarks" className="mt-1" />
                              <div className="text-slate-400 mt-0.5 flex items-center gap-2">
                                <span>
                                  {p.enteredBy ? 'Entered by ' + p.enteredBy : ''}
                                  {/* LMS's own order/contract number on this specific
                                      payment row — shown so a mismatch against the
                                      contract you're viewing is visible at a glance,
                                      since contract_no collides across departments. */}
                                  {p.orderNo && p.orderNo !== collectAllEventRows.find(function (e) { return String(e.id) === String(collectEventId) })?.contract_no && (
                                    <span className="text-amber-600 font-semibold"> · order #{p.orderNo} ⚠</span>
                                  )}
                                </span>
                                {p.receiptUrl && (
                                  <a href={p.receiptUrl} target="_blank" rel="noreferrer"
                                    onClick={function (ev) { ev.stopPropagation() }}
                                    className="text-indigo-600 hover:text-indigo-800 font-semibold shrink-0">
                                    View receipt ↗
                                  </a>
                                )}
                              </div>
                            </div>
                            <div className={'shrink-0 font-bold tabular-nums ' + (p.direction === 'out' ? 'text-rose-700' : 'text-slate-800')} data-notranslate>
                              {/* LMS reports cash at 1/10th the real amount (the same
                                  quirk the Pending Balance "Cash ×10" dot works
                                  around) — Ambria Ops' own rows already carry the
                                  real wallet amount (see loadOpsCollections), so
                                  they're never re-scaled here regardless of mode. */}
                              {p.direction === 'out' ? '−' : ''}
                              {formatPoints(p.amount_paise * (p.source === 'lms' && p.isCash && showActualCash ? 10 : 1))}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {collectEventId && (
            <div>
              <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em] mb-2">3. Payment Mode</label>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" onClick={function () { setCollectMode('cash'); setCollectBankPaymentType('') }}
                  aria-pressed={collectMode === 'cash'}
                  className={"h-12 inline-flex items-center justify-center gap-2 rounded-xl border text-[14px] font-bold transition-colors " +
                    (collectMode === 'cash' ? "border-indigo-500 ring-1 ring-indigo-500 bg-indigo-50 text-indigo-900" : "border-slate-200 bg-white text-slate-600 hover:border-slate-300")}>
                  <Icon name="banknote" size={16} />
                  Cash
                </button>
                <button type="button" onClick={function () { setCollectMode('bank') }}
                  aria-pressed={collectMode === 'bank'}
                  className={"h-12 inline-flex items-center justify-center gap-2 rounded-xl border text-[14px] font-bold transition-colors " +
                    (collectMode === 'bank' ? "border-indigo-500 ring-1 ring-indigo-500 bg-indigo-50 text-indigo-900" : "border-slate-200 bg-white text-slate-600 hover:border-slate-300")}>
                  <Icon name="bank" size={16} />
                  Bank
                </button>
              </div>
            </div>
          )}

          {collectEventId && collectMode && (function () {
            var today = toYMD(new Date())
            var minDate = toYMD(new Date(Date.now() - 3 * 86400000))
            return (
              <div>
                <label htmlFor="collect-txn-date" className="block text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em] mb-2">4. Collection Date</label>
                <input id="collect-txn-date" type="date" value={collectTxnDate} min={minDate} max={today}
                  onChange={function (e) {
                    var v = e.target.value
                    if (v && v < minDate) { setCollectTxnDate(minDate); return }
                    if (v && v > today) { setCollectTxnDate(today); return }
                    setCollectTxnDate(v)
                  }}
                  className="w-full px-3 py-2.5 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  style={{ fontSize: '16px' }} />
                <p className="text-[10px] text-slate-500 mt-1">When the cash or bank transfer actually happened — today or up to 3 days back.</p>
              </div>
            )
          })()}

          {collectEventId && collectMode === 'bank' && (
            <div>
              <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em] mb-2">5. Payment Type</label>
              <SmartSelect value={collectBankPaymentType} onChange={function (e) { setCollectBankPaymentType(e.target.value) }}
                className="w-full px-3 py-2.5 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                style={{ fontSize: '16px' }}>
                <option value="">Select…</option>
                {BANK_PAYMENT_TYPES.map(function (t) { return <option key={t} value={t}>{t}</option> })}
              </SmartSelect>
            </div>
          )}

          {collectEventId && (
            <div>
              <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em] mb-2">{collectMode === 'bank' ? '6' : '5'}. Amount Received</label>
              <input type="number" min="1" step="any" inputMode="decimal" value={collectAmount}
                onChange={function (e) { setCollectAmount(e.target.value) }}
                placeholder="0" className="w-full px-3 py-2.5 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                style={{ fontSize: '16px' }} />
            </div>
          )}

          {collectEventId && (
            <div>
              <label className="block text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em] mb-2">{collectMode === 'bank' ? '7' : '6'}. Description</label>
              <VoiceInput type="text" value={collectDesc} onChange={function (e) { setCollectDesc(e.target.value) }}
                placeholder="e.g. Advance payment, Final settlement..."
                maxLength="300" className="w-full px-3 py-2.5 bg-white border border-slate-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
            </div>
          )}

          {collectEventId && (
            <div>
              <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">{collectMode === 'bank' ? '8' : '7'}. Receipt Photo {collectMode === 'bank' && <span className="text-red-500">*</span>}{collectMode === 'cash' && <span className="text-gray-400 normal-case">(optional)</span>}</label>
              {collectImage ? (
                <div className="flex items-center gap-2 px-3 py-2.5 border border-green-300 bg-green-50 rounded-lg">
                  <Icon name="checkCircle" size={16} className="shrink-0 text-emerald-600" />
                  <span className="flex-1 min-w-0 text-[13px] font-medium text-emerald-800 truncate">{collectImage.name}</span>
                  <button type="button" onClick={function () { setCollectImage(null) }} aria-label="Remove photo"
                    className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-lg text-red-600 hover:bg-red-100 transition-colors">
                    <Icon name="close" size={14} />
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  <button type="button" onClick={function () { setCameraFor('collect') }}
                    className="h-12 inline-flex items-center justify-center gap-2 text-[13px] font-bold text-slate-700 border border-slate-200 bg-white rounded-xl hover:border-indigo-400 hover:text-indigo-600 transition-colors">
                    <Icon name="camera" size={16} />
                    Camera
                  </button>
                  <label className="h-12 inline-flex items-center justify-center gap-2 text-[13px] font-bold text-slate-700 border border-slate-200 bg-white rounded-xl cursor-pointer hover:border-indigo-400 hover:text-indigo-600 transition-colors">
                    <Icon name="gallery" size={16} />
                    Gallery
                    <input type="file" accept="image/*" className="sr-only"
                      onChange={function (e) { if (e.target.files?.[0]) setCollectImage(e.target.files[0]); e.target.value = '' }} />
                  </label>
                </div>
              )}
            </div>
          )}
          </>
          )}

          {collectKind === 'other_income' && (
          <>
          <div>
            <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">1. Entry Date</label>
            <EventDatePicker value={otherIncomeDate} collapsible includePast
              onChange={function (v) { setOtherIncomeDate(v) }} />
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">2. Type of Income</label>
            <div className="relative">
              <SmartSelect value={otherIncomeTypeId} onChange={function (e) { setOtherIncomeTypeId(e.target.value) }}
                className="w-full h-11 px-3 bg-white border border-slate-300 rounded-xl text-[13px] text-slate-900 appearance-none focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                style={{ fontSize: '16px' }}>
                <option value="">Select…</option>
                {incomeTypes.map(function (t) {
                  return <option key={t.id} value={t.id}>{t.name}</option>
                })}
              </SmartSelect>
            </div>
            {incomeTypes.length === 0 && (
              <p className="mt-1 text-[11.5px] text-slate-400">No income types set up yet — add them under Categories &gt; Income Types.</p>
            )}
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">3. Amount (pts)</label>
            <input type="number" inputMode="decimal" value={otherIncomeAmount}
              onChange={function (e) { setOtherIncomeAmount(e.target.value) }}
              placeholder="0" min="0" step="any"
              className="w-full h-11 px-3 bg-white border border-slate-300 rounded-xl text-[13px] text-slate-900 tabular-nums focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
              style={{ fontSize: '16px' }} />
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">4. Description</label>
            <VoiceInput type="text" value={otherIncomeDesc}
              onChange={function (e) { setOtherIncomeDesc(e.target.value) }}
              placeholder="Details (optional)"
              className="w-full h-11 px-3 bg-white border border-slate-300 rounded-xl text-[13px] text-slate-900 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" />
          </div>

          <div>
            <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">5. Payment Mode</label>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={function () { setOtherIncomeMode('cash'); setOtherIncomeBankPaymentType('') }}
                aria-pressed={otherIncomeMode === 'cash'}
                className={"h-12 inline-flex items-center justify-center gap-2 rounded-xl border text-[14px] font-bold transition-colors " +
                  (otherIncomeMode === 'cash' ? "bg-indigo-600 border-indigo-600 text-white" : "bg-white border-slate-300 text-slate-700")}>
                Cash
              </button>
              <button type="button" onClick={function () { setOtherIncomeMode('bank') }}
                aria-pressed={otherIncomeMode === 'bank'}
                className={"h-12 inline-flex items-center justify-center gap-2 rounded-xl border text-[14px] font-bold transition-colors " +
                  (otherIncomeMode === 'bank' ? "bg-indigo-600 border-indigo-600 text-white" : "bg-white border-slate-300 text-slate-700")}>
                Bank
              </button>
            </div>
          </div>

          {otherIncomeMode === 'bank' && (
            <div>
              <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">6. Bank Payment Type</label>
              <SmartSelect value={otherIncomeBankPaymentType} onChange={function (e) { setOtherIncomeBankPaymentType(e.target.value) }}
                className="w-full h-11 px-3 bg-white border border-slate-300 rounded-xl text-[13px] text-slate-900 appearance-none focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                style={{ fontSize: '16px' }}>
                <option value="">Select…</option>
                {BANK_PAYMENT_TYPES.map(function (t) { return <option key={t} value={t}>{t}</option> })}
              </SmartSelect>
            </div>
          )}

          {otherIncomeMode && (function () {
            // An expense type belongs to a department either directly or by
            // way of a sub_department — same resolution ExpenseForm.jsx uses
            // when it resolves an entry's department for its own allocation.
            var deptExpTypes = oiExpenseTypes.filter(function (t) {
              if (!otherIncomeDeptId) return false
              if (t.department_id != null) return String(t.department_id) === String(otherIncomeDeptId)
              if (t.sub_department_id != null) {
                var sd = oiSubDepartments.find(function (s) { return s.id === t.sub_department_id })
                return sd && String(sd.department_id) === String(otherIncomeDeptId)
              }
              return false
            })
            return (
              <div>
                <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
                  7. Department &amp; Expense Type {otherIncomeMode === 'bank' && <span className="text-red-500">*</span>}
                  {otherIncomeMode === 'cash' && <span className="text-gray-400 normal-case">(optional)</span>}
                </label>
                <p className="-mt-1 mb-2 text-[11.5px] text-slate-500">Credits this amount against that expense type's own ledger.</p>
                <div className="grid grid-cols-2 gap-2">
                  <SmartSelect value={otherIncomeDeptId}
                    onChange={function (e) { setOtherIncomeDeptId(e.target.value); setOtherIncomeExpTypeId('') }}
                    className="h-11 px-3 bg-white border border-slate-300 rounded-xl text-[13px] text-slate-900 appearance-none focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                    style={{ fontSize: '16px' }}>
                    <option value="">Department…</option>
                    {oiDepartments.map(function (d) { return <option key={d.id} value={d.id}>{d.name}</option> })}
                  </SmartSelect>
                  <SmartSelect value={otherIncomeExpTypeId} onChange={function (e) { setOtherIncomeExpTypeId(e.target.value) }}
                    disabled={!otherIncomeDeptId}
                    className="h-11 px-3 bg-white border border-slate-300 rounded-xl text-[13px] text-slate-900 appearance-none focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 disabled:opacity-50"
                    style={{ fontSize: '16px' }}>
                    <option value="">Expense type…</option>
                    {deptExpTypes.map(function (t) { return <option key={t.id} value={t.id}>{t.name}</option> })}
                  </SmartSelect>
                </div>
              </div>
            )
          })()}

          <div>
            <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
              {otherIncomeMode === 'bank' ? '8' : '7'}. Receipt Photo <span className="text-red-500">*</span>
            </label>
            {otherIncomeImage ? (
              <div className="flex items-center gap-2 px-3 py-2.5 border border-green-300 bg-green-50 rounded-lg">
                <Icon name="checkCircle" size={16} className="shrink-0 text-emerald-600" />
                <span className="flex-1 min-w-0 text-[13px] font-medium text-emerald-800 truncate">{otherIncomeImage.name}</span>
                <button type="button" onClick={function () { setOtherIncomeImage(null) }} aria-label="Remove photo"
                  className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-lg text-red-600 hover:bg-red-100 transition-colors">
                  <Icon name="close" size={14} />
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <button type="button" onClick={function () { setCameraFor('other_income') }}
                  className="h-12 inline-flex items-center justify-center gap-2 text-[13px] font-bold text-slate-700 border border-slate-200 bg-white rounded-xl hover:border-indigo-400 hover:text-indigo-600 transition-colors">
                  <Icon name="camera" size={16} />
                  Camera
                </button>
                <label className="h-12 inline-flex items-center justify-center gap-2 text-[13px] font-bold text-slate-700 border border-slate-200 bg-white rounded-xl cursor-pointer hover:border-indigo-400 hover:text-indigo-600 transition-colors">
                  <Icon name="gallery" size={16} />
                  Gallery
                  <input type="file" accept="image/*" className="sr-only"
                    onChange={function (e) { if (e.target.files?.[0]) setOtherIncomeImage(e.target.files[0]); e.target.value = '' }} />
                </label>
              </div>
            )}
          </div>

          {otherIncomeError && (
            <p className="flex items-start gap-2 px-3 py-2.5 rounded-xl bg-rose-50 border border-rose-200 text-[12.5px] font-semibold text-rose-700">
              {otherIncomeError}
            </p>
          )}
          {otherIncomeMsg && (
            <p className="flex items-start gap-2 px-3 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-[12.5px] font-semibold text-emerald-700">
              {otherIncomeMsg}
            </p>
          )}
          </>
          )}

          {collectKind === 'restro' && (function () {
            var restroTotalPaise = restroFormTotalPaise()
            function amtField(label, dest, value, onChange) {
              return (
                <div className="flex items-center gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="text-[13px] font-bold text-slate-900">{label}</div>
                    <div className={"text-[10.5px] font-bold " + (dest === 'wallet' ? "text-indigo-700" : "text-emerald-700")}>
                      {dest === 'wallet' ? '→ credited to your wallet' : '→ ledger income'}
                    </div>
                  </div>
                  <div className="relative w-32 shrink-0">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[13px] text-slate-400 font-semibold">₹</span>
                    <input type="number" inputMode="decimal" value={value} onChange={function (e) { onChange(e.target.value) }}
                      placeholder="0" min="0" step="any"
                      className="w-full h-11 pl-6 pr-3 bg-white border border-slate-300 rounded-xl text-[13.5px] text-right text-slate-900 tabular-nums focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                      style={{ fontSize: '16px' }} />
                  </div>
                </div>
              )
            }
            return (
            <>
            <div>
              <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">1. Collection Date</label>
              <EventDatePicker value={restroDate} collapsible includePast
                onChange={function (v) { setRestroDate(v) }} />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">2. Location</label>
              <div className="grid grid-cols-2 gap-2">
                {RESTRO_LOCATIONS.map(function (loc) {
                  var active = restroLocation === loc.v
                  return (
                    <button key={loc.v} type="button" aria-pressed={active} onClick={function () { setRestroLocation(loc.v) }}
                      className={"h-[46px] rounded-xl border text-[12.5px] font-bold leading-tight px-2 transition-colors " +
                        (active ? "bg-indigo-600 border-indigo-600 text-white" : "bg-white border-slate-300 text-slate-700")}>
                      {loc.label}
                    </button>
                  )
                })}
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">3. Collection Breakdown</label>
              <div className="space-y-2.5">
                {amtField('Cash Collection', 'wallet', restroCash, setRestroCash)}
                {amtField('Card Collection', 'ledger', restroCard, setRestroCard)}
                {amtField('UPI Collection', 'ledger', restroUpi, setRestroUpi)}
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-3">
              <div className="flex items-center justify-between mb-2.5">
                <div className="flex items-center gap-2 text-[13px] font-bold text-slate-900">
                  <span className="w-5 h-5 rounded-md bg-[#cb202d] text-white text-[10px] font-extrabold flex items-center justify-center">Z</span>
                  Zomato
                </div>
                <span className="text-[9.5px] font-extrabold uppercase tracking-wide text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full">Ledger income</span>
              </div>
              <div className="space-y-2.5">
                {amtField('Zomato Online', 'ledger', restroZomatoOnline, setRestroZomatoOnline)}
                {amtField('Zomato District', 'ledger', restroZomatoDistrict, setRestroZomatoDistrict)}
              </div>
            </div>

            <div className="rounded-2xl border border-slate-200 bg-white p-3">
              <div className="flex items-center justify-between mb-2.5">
                <div className="flex items-center gap-2 text-[13px] font-bold text-slate-900">
                  <span className="w-5 h-5 rounded-md bg-[#fc8019] text-white text-[10px] font-extrabold flex items-center justify-center">S</span>
                  Swiggy
                </div>
                <span className="text-[9.5px] font-extrabold uppercase tracking-wide text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded-full">Ledger income</span>
              </div>
              <div className="space-y-2.5">
                {amtField('Swiggy Online', 'ledger', restroSwiggyOnline, setRestroSwiggyOnline)}
                {amtField('Swiggy Dineout', 'ledger', restroSwiggyDineout, setRestroSwiggyDineout)}
              </div>
            </div>

            <div className="flex items-center justify-between rounded-xl px-3.5 py-3 bg-indigo-50 border border-indigo-100">
              <span className="text-xs font-extrabold uppercase tracking-wide text-indigo-900">Total Collection</span>
              <span className="text-lg font-extrabold text-indigo-900 tabular-nums" data-notranslate>{formatPaise(restroTotalPaise)}</span>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">4. Description</label>
              <VoiceInput as="textarea" rows={2} value={restroDesc} onChange={function (e) { setRestroDesc(e.target.value) }}
                placeholder="Details (optional)"
                className="w-full px-3 py-2.5 bg-white border border-slate-300 rounded-xl text-[13px] text-slate-900 resize-none focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" />
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">5. Receipt Photo <span className="text-gray-400 normal-case">(optional)</span></label>
              {restroImage ? (
                <div className="flex items-center gap-2 px-3 py-2.5 border border-green-300 bg-green-50 rounded-lg">
                  <Icon name="checkCircle" size={16} className="shrink-0 text-emerald-600" />
                  <span className="flex-1 min-w-0 text-[13px] font-medium text-emerald-800 truncate">{restroImage.name}</span>
                  <button type="button" onClick={function () { setRestroImage(null) }} aria-label="Remove photo"
                    className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-lg text-red-600 hover:bg-red-100 transition-colors">
                    <Icon name="close" size={14} />
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  <button type="button" onClick={function () { setCameraFor('restro') }}
                    className="h-12 inline-flex items-center justify-center gap-2 text-[13px] font-bold text-slate-700 border border-slate-200 bg-white rounded-xl hover:border-indigo-400 hover:text-indigo-600 transition-colors">
                    <Icon name="camera" size={16} />
                    Camera
                  </button>
                  <label className="h-12 inline-flex items-center justify-center gap-2 text-[13px] font-bold text-slate-700 border border-slate-200 bg-white rounded-xl cursor-pointer hover:border-indigo-400 hover:text-indigo-600 transition-colors">
                    <Icon name="gallery" size={16} />
                    Gallery
                    <input type="file" accept="image/*" className="sr-only"
                      onChange={function (e) { if (e.target.files?.[0]) setRestroImage(e.target.files[0]); e.target.value = '' }} />
                  </label>
                </div>
              )}
            </div>

            {restroError && (
              <p className="flex items-start gap-2 px-3 py-2.5 rounded-xl bg-rose-50 border border-rose-200 text-[12.5px] font-semibold text-rose-700">
                {restroError}
              </p>
            )}
            </>
            )
          })()}

          <div className="flex gap-3 pt-1">
            <button type="button" onClick={function () { setCollectModal(false) }}
              className="flex-1 h-12 rounded-xl text-[14px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 active:scale-[0.98] transition-all">
              Cancel
            </button>
            {collectKind === 'event' ? (
              <button type="button" onClick={submitCollection} disabled={!canSubmit}
                className={"flex-1 h-12 inline-flex items-center justify-center gap-1.5 rounded-xl text-[14px] font-bold text-white transition-all " +
                  (canSubmit
                    ? "bg-gradient-to-b from-indigo-500 to-indigo-600 shadow-[0_2px_8px_rgba(79,70,229,0.30)] hover:from-indigo-600 hover:to-indigo-700 active:scale-[0.98]"
                    : "bg-slate-300 cursor-not-allowed")}>
                {collectSaving
                  ? 'Saving…'
                  : (
                    <>
                      Collect
                      {collectAmount && Number(collectAmount) > 0 && (
                        <span className="tabular-nums" data-notranslate>{Number(collectAmount).toLocaleString('en-IN') + ' pts'}</span>
                      )}
                    </>
                  )}
              </button>
            ) : collectKind === 'other_income' ? (
              (function () {
                var canSubmitOI = otherIncomeTypeId && otherIncomeAmount && Number(otherIncomeAmount) > 0 && otherIncomeDate &&
                  otherIncomeMode && (otherIncomeMode === 'cash' || otherIncomeBankPaymentType) &&
                  (otherIncomeMode === 'cash' || (otherIncomeDeptId && otherIncomeExpTypeId)) &&
                  otherIncomeImage && !otherIncomeSaving
                return (
                  <button type="button" onClick={submitOtherIncome} disabled={!canSubmitOI}
                    className={"flex-1 h-12 inline-flex items-center justify-center gap-1.5 rounded-xl text-[14px] font-bold text-white transition-all " +
                      (canSubmitOI
                        ? "bg-gradient-to-b from-indigo-500 to-indigo-600 shadow-[0_2px_8px_rgba(79,70,229,0.30)] hover:from-indigo-600 hover:to-indigo-700 active:scale-[0.98]"
                        : "bg-slate-300 cursor-not-allowed")}>
                    {otherIncomeSaving
                      ? 'Saving…'
                      : (
                        <>
                          Collect
                          {otherIncomeAmount && Number(otherIncomeAmount) > 0 && (
                            <span className="tabular-nums" data-notranslate>{Number(otherIncomeAmount).toLocaleString('en-IN') + ' pts'}</span>
                          )}
                        </>
                      )}
                  </button>
                )
              })()
            ) : (
              (function () {
                var restroTotalPaise2 = restroFormTotalPaise()
                var canSubmitRestro = restroLocation && restroDate && restroTotalPaise2 > 0 && !restroSaving
                return (
                  <button type="button" onClick={submitRestroCollection} disabled={!canSubmitRestro}
                    className={"flex-1 h-12 inline-flex items-center justify-center gap-1.5 rounded-xl text-[14px] font-bold text-white transition-all " +
                      (canSubmitRestro
                        ? "bg-gradient-to-b from-indigo-500 to-indigo-600 shadow-[0_2px_8px_rgba(79,70,229,0.30)] hover:from-indigo-600 hover:to-indigo-700 active:scale-[0.98]"
                        : "bg-slate-300 cursor-not-allowed")}>
                    {restroSaving
                      ? 'Saving…'
                      : (
                        <>
                          Collect
                          {restroTotalPaise2 > 0 && (
                            <span className="tabular-nums" data-notranslate>{formatPoints(restroTotalPaise2)}</span>
                          )}
                        </>
                      )}
                  </button>
                )
              })()
            )}
          </div>
        </div>
        {cameraFor === 'collect' && (
          <CameraCapture onCapture={function (file) { setCollectImage(file); setCameraFor(null) }} onClose={function () { setCameraFor(null) }} />
        )}
        {cameraFor === 'other_income' && (
          <CameraCapture onCapture={function (file) { setOtherIncomeImage(file); setCameraFor(null) }} onClose={function () { setCameraFor(null) }} />
        )}
        {cameraFor === 'restro' && (
          <CameraCapture onCapture={function (file) { setRestroImage(file); setCameraFor(null) }} onClose={function () { setCameraFor(null) }} />
        )}
      </BottomSheet>
    )
  }

  function renderTentativeModal() {
    if (!tentativeModal) return null
    var tentativeVenueIsOther = tentativeVenue === '__other__'
    var canSubmitTentative = !tentativeSaving && tentativeGuestName.trim() && tentativeFunctionType &&
      (tentativeVenueIsOther ? tentativeVenueOther.trim() : tentativeVenue)
    return (
      <BottomSheet open={true} onClose={function () { setTentativeModal(false) }} title="Create Tentative Event">
        <div className="space-y-4">
          <p className="text-xs text-gray-500">
            For a booking that hasn't been contracted in LMS yet. It'll get its own ledger right away —
            once the real LMS event syncs in, an admin can merge this into it.
          </p>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Guest Name</label>
            <input type="text" value={tentativeGuestName}
              onChange={function (e) { setTentativeGuestName(e.target.value) }}
              placeholder="e.g. Himanshu Vats"
              className="w-full px-3 py-2.5 bg-white border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
              style={{ fontSize: '16px' }} />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Venue</label>
            <SmartSelect value={tentativeVenue} onChange={function (e) { setTentativeVenue(e.target.value) }}
              className="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              style={{ fontSize: '16px' }}>
              <option value="">Select venue...</option>
              {activeVenues.map(function (v) { return <option key={v.id} value={v.id}>{(v.code ? v.code + ' — ' : '') + v.name}</option> })}
              <option value="__other__">Others</option>
            </SmartSelect>
            {tentativeVenueIsOther && (
              <input type="text" value={tentativeVenueOther}
                onChange={function (e) { setTentativeVenueOther(e.target.value) }}
                placeholder="Enter venue name"
                className="w-full mt-2 px-3 py-2.5 bg-white border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                style={{ fontSize: '16px' }} />
            )}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Pax</label>
              <input type="number" min="0" inputMode="numeric" value={tentativePax}
                onChange={function (e) { setTentativePax(e.target.value) }}
                placeholder="0"
                className="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                style={{ fontSize: '16px' }} />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Function Type</label>
              <SmartSelect value={tentativeFunctionType} onChange={function (e) { setTentativeFunctionType(e.target.value) }}
                className="w-full px-3 py-2.5 border border-gray-300 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                style={{ fontSize: '16px' }}>
                <option value="">Select...</option>
                {eventTypeOptions.map(function (t, i) { return <option key={t.label + i} value={t.label}>{(t.icon && !/^[a-z]+$/i.test(t.icon) ? t.icon + ' ' : '') + t.label}</option> })}
              </SmartSelect>
            </div>
          </div>
          <p className="text-xs text-gray-400">Function date: {formatDate(collectDate)}</p>
          <div className="flex gap-3 pt-2">
            <button onClick={function () { setTentativeModal(false) }}
              className="flex-1 py-3 text-sm text-gray-600 bg-gray-100 rounded-xl hover:bg-gray-200 transition-colors font-semibold">Cancel</button>
            <button onClick={submitTentativeEvent} disabled={!canSubmitTentative}
              className="flex-1 py-3 text-sm text-white bg-indigo-600 rounded-xl hover:bg-indigo-700 disabled:opacity-50 transition-colors font-semibold">
              {tentativeSaving ? 'Creating...' : 'Create Event'}
            </button>
          </div>
        </div>
      </BottomSheet>
    )
  }

  function renderTransferModal() {
    if (!transferModal) return null
    function closeTransfer() { setTransferModal(false); transferRec.cancel() }
    return (
      <BottomSheet open={true} onClose={closeTransfer} title="Transfer Cash">
        <div className="space-y-4">
          <div>
            <label className="flex items-center gap-2 text-[13px] font-bold text-slate-800 mb-1.5">
              <Icon name="user" size={15} className="shrink-0 text-slate-400" />
              Send to
              <span className="text-red-500">*</span>
            </label>
            <SearchDropdown
              items={transferUsers.map(function (u) { return { label: u.name, value: u.id } })}
              value={transferTo}
              onChange={function (val) { setTransferTo(val) }}
              placeholder="Search user..." />
            {transferTo && (
              <p className="mt-1.5 text-[12px] text-slate-500">
                Balance:{' '}
                {transferToBalance === undefined ? (
                  '…'
                ) : (
                  <span className={"font-bold tabular-nums " + (transferToBalance < 0 ? "text-red-600" : "text-slate-700")} data-notranslate>
                    {formatPoints(transferToBalance)}
                  </span>
                )}
              </p>
            )}
          </div>

          {/* Bounded to today − 3 days, same as expense date: a transfer is
              cash that already changed hands, and this records when. */}
          {(function () {
            var today = toYMD(new Date())
            var minDate = toYMD(new Date(Date.now() - 3 * 86400000))
            return (
              <div>
                <label htmlFor="transfer-date" className="flex items-center gap-2 text-[13px] font-bold text-slate-800 mb-1.5">
                  <Icon name="calendar" size={15} className="shrink-0 text-slate-400" />
                  Transfer Date
                  <span className="text-red-500">*</span>
                </label>
                <input id="transfer-date" type="date" value={transferDate} min={minDate} max={today}
                  onChange={function (e) {
                    var v = e.target.value
                    if (v && v < minDate) { setTransferDate(minDate); return }
                    if (v && v > today) { setTransferDate(today); return }
                    setTransferDate(v)
                  }}
                  className="w-full px-3.5 py-3 bg-white border border-slate-200 rounded-xl text-[14px] text-slate-900 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow"
                  style={{ fontSize: '16px' }} />
                <p className="text-[10px] text-slate-500 mt-1">Today or up to 3 days back.</p>
              </div>
            )
          })()}

          <div>
            <label htmlFor="transfer-amount" className="flex items-center gap-2 text-[13px] font-bold text-slate-800 mb-1.5">
              <Icon name="rupee" size={15} className="shrink-0 text-slate-400" />
              Amount (Points)
              <span className="text-red-500">*</span>
            </label>
            <input id="transfer-amount" type="number" min="1" step="any" inputMode="decimal" value={transferAmount}
              onChange={function (e) { setTransferAmount(e.target.value) }}
              placeholder="0"
              className="w-full h-[52px] px-3.5 bg-white border border-slate-200 rounded-xl text-[20px] font-bold text-slate-900 tabular-nums placeholder:font-normal placeholder:text-slate-300 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow"
              style={{ fontSize: '20px' }} />
            {transferAmount && Number(transferAmount) > 0 && Math.round(Number(transferAmount) * 100) > walletBalance && (
              <div className="mt-2 flex items-start gap-2 p-2.5 rounded-xl bg-amber-50 border border-amber-200">
                <Icon name="alert" size={15} className="shrink-0 mt-px text-amber-600" />
                <p className="text-[12px] text-amber-800 leading-snug">
                  This takes your wallet negative. You have
                  <span className="font-bold tabular-nums" data-notranslate>{' ' + formatPoints(walletBalance)}</span>.
                </p>
              </div>
            )}
          </div>

          <div>
            <label className="flex items-center gap-2 text-[13px] font-bold text-slate-800 mb-1.5">
              <Icon name="fileText" size={15} className="shrink-0 text-slate-400" />
              Description
            </label>
            <VoiceInput type="text" value={transferDesc} onChange={function (e) { setTransferDesc(e.target.value) }}
              placeholder="e.g. Repayment, Lunch money..." maxLength="300"
              className="w-full px-3.5 py-3 bg-white border border-slate-200 rounded-xl text-[14px] text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow"
              style={{ fontSize: '16px' }} />
          </div>

          <div>
            <label className="flex items-center gap-2 text-[13px] font-bold text-slate-800 mb-1.5">
              <Icon name="camera" size={15} className="shrink-0 text-slate-400" />
              Cash proof
            </label>
            {transferImage ? (
              <div className="flex items-center gap-2.5 px-3 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200">
                <Icon name="checkCircle" size={16} className="shrink-0 text-emerald-600" />
                <span className="flex-1 min-w-0 text-[13px] font-medium text-emerald-800 truncate">{transferImage.name}</span>
                <button type="button" onClick={function () { setTransferImage(null) }} aria-label="Remove photo"
                  className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-lg text-red-600 hover:bg-red-100 transition-colors">
                  <Icon name="close" size={14} />
                </button>
              </div>
            ) : transferRec.url ? (
              <div className="flex items-center gap-2.5 px-3 py-2.5 rounded-xl bg-white border border-slate-200">
                <audio src={transferRec.url} controls className="flex-1 min-w-0 h-8" />
                <button type="button" onClick={transferRec.remove} aria-label="Remove voice note"
                  className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-lg text-red-600 hover:bg-red-100 transition-colors">
                  <Icon name="trash" size={14} />
                </button>
              </div>
            ) : transferRec.recording ? (
              <button type="button" onClick={transferRec.stop}
                className="w-full h-12 inline-flex items-center justify-center gap-2 rounded-xl bg-red-500 text-[13px] font-bold text-white hover:bg-red-600 transition-colors">
                <span className="w-2.5 h-2.5 rounded-full bg-white animate-pulse" />
                Recording… tap to stop
              </button>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <button type="button" onClick={function () { setCameraFor('transfer') }}
                  className="h-12 inline-flex items-center justify-center gap-2 text-[13px] font-bold text-slate-700 border border-slate-200 bg-white rounded-xl hover:border-indigo-400 hover:text-indigo-600 transition-colors">
                  <Icon name="camera" size={16} />
                  Photo
                </button>
                <button type="button" onClick={transferRec.start}
                  className="h-12 inline-flex items-center justify-center gap-2 text-[13px] font-bold text-slate-700 border border-slate-200 bg-white rounded-xl hover:border-indigo-400 hover:text-indigo-600 transition-colors">
                  <Icon name="mic" size={16} />
                  Voice note
                </button>
              </div>
            )}
          </div>

          <div className="flex gap-3 pt-1">
            <button type="button" onClick={closeTransfer}
              className="flex-1 h-12 rounded-xl text-[14px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 active:scale-[0.98] transition-all">
              Cancel
            </button>
            {(function () {
              var ready = !transferSaving && transferTo && transferAmount && Number(transferAmount) > 0 && transferDate
              return (
                <button type="button" onClick={initiateTransfer} disabled={!ready}
                  className={"flex-1 h-12 inline-flex items-center justify-center gap-1.5 rounded-xl text-[14px] font-bold text-white transition-all " +
                    (ready
                      ? "bg-gradient-to-b from-indigo-500 to-indigo-600 shadow-[0_2px_8px_rgba(79,70,229,0.30)] hover:from-indigo-600 hover:to-indigo-700 active:scale-[0.98]"
                      : "bg-slate-300 cursor-not-allowed")}>
                  {transferSaving
                    ? 'Sending…'
                    : (
                      <>
                        Send
                        {transferAmount && Number(transferAmount) > 0 && (
                          <span className="tabular-nums" data-notranslate>{Number(transferAmount).toLocaleString('en-IN') + ' pts'}</span>
                        )}
                      </>
                    )}
                </button>
              )
            })()}
          </div>
        </div>
        {cameraFor === 'transfer' && (
          <CameraCapture onCapture={function (file) { setTransferImage(file); setCameraFor(null) }} onClose={function () { setCameraFor(null) }} />
        )}
      </BottomSheet>
    )
  }

  function renderTransferConfirmModal() {
    if (!transferConfirmModal) return null
    function closeConfirm() { setTransferConfirmModal(null); setTransferConfirmImage(null); transferConfirmRec.cancel() }
    return (
      <BottomSheet open={true} onClose={closeConfirm} title="Confirm Transfer Received">
        <div className="space-y-4">
          <p className="text-sm text-gray-500">From: <span className="font-bold text-gray-900">{transferConfirmModal._fromName}</span></p>
          <p className="text-sm text-gray-500">Amount: <span className="font-bold text-green-700">{formatPoints(transferConfirmModal.amount_paise)}</span></p>
          <p className="text-xs text-gray-400">{transferConfirmModal.description || '—'}</p>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Proof of receipt</label>
            {transferConfirmImage ? (
              <div className="flex items-center gap-2">
                <span className="text-xs text-green-600 font-medium truncate flex-1">✓ {transferConfirmImage.name}</span>
                <button onClick={function () { setTransferConfirmImage(null) }} className="text-xs text-red-500 font-bold hover:text-red-700">✕</button>
              </div>
            ) : transferConfirmRec.url ? (
              <div className="flex items-center gap-2 p-2 rounded-lg bg-blue-50 border border-blue-200">
                <audio src={transferConfirmRec.url} controls className="flex-1 h-8" />
                <button onClick={transferConfirmRec.remove} className="text-xs text-red-500 font-bold hover:text-red-700 flex-shrink-0">✕</button>
              </div>
            ) : transferConfirmRec.recording ? (
              <button type="button" onClick={transferConfirmRec.stop}
                className="w-full py-3 rounded-lg bg-red-500 text-white text-sm font-medium animate-pulse flex items-center justify-center gap-2">
                <span className="w-2.5 h-2.5 bg-white rounded-full" />Recording... Tap to stop
              </button>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <button type="button" onClick={function () { setCameraFor('transferConfirm') }}
                  className="py-3 text-center text-sm text-amber-700 border-2 border-dashed border-amber-300 rounded-lg hover:bg-amber-50 transition-colors font-medium">
                  📷 Photo
                </button>
                <button type="button" onClick={transferConfirmRec.start}
                  className="py-3 text-center text-sm text-amber-700 border-2 border-dashed border-amber-300 rounded-lg hover:bg-amber-50 transition-colors font-medium">
                  🎤 Voice note
                </button>
              </div>
            )}
          </div>
          <div className="flex gap-3 pt-2">
            <button onClick={closeConfirm}
              className="flex-1 py-3 text-sm text-gray-600 bg-gray-100 rounded-xl hover:bg-gray-200 transition-colors font-semibold">Cancel</button>
            <button onClick={confirmTransferReceive} disabled={transferConfirmSaving}
              className="flex-1 py-3 text-sm text-white bg-green-600 rounded-xl hover:bg-green-700 disabled:opacity-50 transition-colors font-semibold">
              {transferConfirmSaving ? 'Confirming...' : '✓ Confirm Received'}
            </button>
          </div>
        </div>
        {cameraFor === 'transferConfirm' && (
          <CameraCapture onCapture={function (file) { setTransferConfirmImage(file); setCameraFor(null) }} onClose={function () { setCameraFor(null) }} />
        )}
      </BottomSheet>
    )
  }

  function renderEnlargedImg() {
    if (!enlargedWalletImg) return null
    return createPortal((
      <div className="fixed inset-0 bg-black/80 z-[9998] flex items-center justify-center p-4" onClick={function () { setEnlargedWalletImg(null) }}>
        <img src={enlargedWalletImg} alt="" className="max-w-full max-h-[80vh] rounded-lg" />
      </div>
    ), document.body)
  }

  // ═══════════════════════════════════════════════
  // WALLET PIN LOCK — gates dashboard/transactions for a locked wallet
  // ═══════════════════════════════════════════════
  if (walletView === 'locked') {
    var lockInfo = lockStatusMap[lockedWalletId] || {}
    var lockOwnerId = lockInfo.user_id || (selectedWallet && selectedWallet.user_id)
    var lockOwner = walletProfiles[lockOwnerId] || {}
    return (
      <div className="@container">
        <div className="space-y-4 max-w-md mx-auto">
          <WalletBackdrop inAdmin={inAdmin} />
          {(isAdmin || isAuditor) && (
            <button type="button" onClick={handleBack}
              className="inline-flex items-center gap-1.5 h-8 -ml-1 px-2 rounded-lg text-[13px] font-bold text-indigo-600 hover:bg-indigo-50 transition-colors">
              <Icon name="arrowLeft" size={15} />
              Back
            </button>
          )}
          <div className="bg-white border border-slate-200 rounded-2xl shadow-sm px-6 py-10 flex flex-col items-center gap-4 text-center">
            <span className="w-14 h-14 rounded-full bg-slate-900 flex items-center justify-center">
              <Icon name="lock" size={24} className="text-white" />
            </span>
            <div>
              <h2 className="font-display text-[17px] font-bold text-slate-900">
                {(lockOwner.name ? lockOwner.name + "'s" : 'This') + ' wallet is locked'}
              </h2>
              <p className="text-[13px] text-slate-500 mt-1 max-w-xs">
                Enter the security PIN to view the balance and transaction history. It unlocks for 10 minutes.
              </p>
            </div>
            <input
              type="password" inputMode="numeric" autoFocus value={pinInput}
              onChange={function (e) { setPinInput(e.target.value); setPinError('') }}
              onKeyDown={function (e) { if (e.key === 'Enter') submitUnlockPin() }}
              placeholder="PIN"
              className="w-40 text-center tracking-[0.35em] text-lg font-bold px-4 py-3 rounded-xl border border-slate-300 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              style={{ fontSize: '16px' }} />
            {pinError && <p className="text-[13px] font-bold text-red-600">{pinError}</p>}
            <button type="button" disabled={pinBusy || !pinInput.trim()} onClick={submitUnlockPin}
              className="w-40 h-11 rounded-xl bg-indigo-600 text-white text-[14px] font-bold disabled:opacity-50 active:scale-[0.97] transition-all">
              {pinBusy ? 'Checking…' : 'Unlock'}
            </button>
          </div>
        </div>
      </div>
    )
  }

  // ═══════════════════════════════════════════════
  // WALLET DASHBOARD — Own wallet landing (mobile-first)
  // ═══════════════════════════════════════════════
  if (walletView === 'dashboard' && selectedWallet) {
    var bal = walletBalance != null ? walletBalance : (selectedWallet.balance_paise || 0)
    var balColor = bal < 0 ? 'text-red-700' : bal === 0 ? 'text-gray-500' : 'text-green-800'
    var balBg = bal < 0 ? 'bg-red-50 border-red-200' : bal === 0 ? 'bg-gray-50 border-gray-200' : 'bg-green-50 border-green-200'
    // walletTxns[0] trusted the query's own created_at ordering -- wrong the
    // moment a pending transfer confirms later than something else was
    // created, same issue as the stats tile below. Re-sort by the real
    // settle time before taking "the latest one."
    var lastTxn = walletTxns.length
      ? walletTxns.slice().sort(function (a, b) { return new Date(b.received_at || b.created_at) - new Date(a.received_at || a.created_at) })[0]
      : null
    var lastActivity = lastTxn ? formatDate(lastTxn.received_at || lastTxn.created_at) : 'none yet'
    var previewTxns = mergeExpenseWalletRows(walletTxns)
      .sort(function (a, b) { return new Date(b._sortAt || b.received_at || b.created_at) - new Date(a._sortAt || a.received_at || a.created_at) })
    var receiveCount = pendingIncoming.length + pendingIssues.length
    // Pending confirmations take priority over the Issue shortcut — otherwise an admin/
    // auditor's own incoming transfers never surface on their dashboard at all.
    // isAdmin here is hasPerm(finance.wallet.admin) (see Wallet.jsx), the
    // exact permission issue_money/deduct_money require server-side --
    // isAuditor can view this dashboard but was never granted that
    // permission, so including it here showed Issue/Deduct to an auditor
    // who would only get a permission-denied error after filling the form
    // and uploading a photo.
    var showIssueTile = isAdmin && receiveCount === 0
    return (
      <div className="@container">
      <div className="space-y-4 max-w-2xl mx-auto @3xl:max-w-none">
        <WalletBackdrop inAdmin={inAdmin} />
        <div className="space-y-2">
          {inAdmin && (
            <button type="button" onClick={handleBack}
              className="inline-flex items-center gap-1.5 h-8 -ml-1 px-2 rounded-lg text-[13px] font-bold text-indigo-600 hover:bg-indigo-50 transition-colors">
              <Icon name="arrowLeft" size={15} />
              Back
            </button>
          )}
          <div className="flex items-center gap-3">
            <span className={"shrink-0 w-11 h-11 rounded-full inline-flex items-center justify-center text-[16px] font-bold " + avatarTint(profile.name)}>
              {(profile.name || '?').charAt(0).toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="font-display text-[19px] font-bold text-slate-900 leading-snug truncate">{profile.name || '—'}</h2>
              <p className="text-[12px] text-slate-500">Your wallet</p>
            </div>
            {/* Shown on any admin/auditor own-wallet dashboard, not just the
                narrow-viewport landing case (see the landing-view effect
                above) -- also reachable via Back from 'transactions' on a
                desktop admin. Always goes to the same place either way. */}
            {(isAdmin || isAuditor) && (
              // handleBack()'s own 'dashboard' + isAdmin/isAuditor branch is
              // exactly this transition (wallets + clears selectedWallet/
              // walletTxns) -- reused here instead of a bare setWalletView
              // so this button and the back-gesture/Back-button path can
              // never drift out of sync with each other.
              <button type="button" onClick={handleBack}
                className="shrink-0 inline-flex items-center gap-1.5 h-9 px-3 rounded-xl text-[12.5px] font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 active:scale-[0.97] transition-all">
                <Icon name="users" size={14} />
                All Wallets
              </button>
            )}
          </div>
        </div>

        {/* items-stretch, not items-start: the right column held one short card
            and then stopped, leaving the page with a column of nothing beside a
            column of content. Stretched, the two sides are one block. */}
        <div className="space-y-4 @3xl:grid @3xl:grid-cols-12 @3xl:gap-5 @3xl:space-y-0 @3xl:items-stretch">
          <div className="@3xl:col-span-5">

        {/* The heading moves out of the card so that this column and the one
            beside it start their cards on the same line. Recent Transactions
            has always had its heading outside, and that one label was the whole
            reason the two columns began at different heights. */}
        <p className="text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em] mb-2">Balance</p>
        <div className="bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] p-5">
          <p className={"font-display text-[34px] font-extrabold tabular-nums leading-none " + balColor}
            data-notranslate>{formatPoints(bal)}</p>
          <p className="mt-2.5 text-[12px] text-slate-500">Last activity — {lastActivity}</p>
        </div>

        {/* Two up on a phone, four across once the page splits into columns.
            At that point this column is about 600px and the tiles were sitting
            two to a row at 300px each — a 40px glyph and one word in the middle
            of a card wide enough for a sentence. */}
        <div className="mt-4 grid grid-cols-2 @3xl:grid-cols-4 gap-3">
          <button type="button" onClick={openCollectModal} className="relative py-4 bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:border-slate-300 active:scale-[0.98] transition-all flex flex-col items-center justify-center gap-2">
            <span className="w-10 h-10 rounded-full bg-blue-50 text-blue-600 inline-flex items-center justify-center">
              <Icon name="download" size={18} />
            </span>
            <span className="text-[13px] font-bold text-slate-800">Collect</span>
          </button>
          <button type="button" onClick={openTransferModal} className="relative py-4 bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:border-slate-300 active:scale-[0.98] transition-all flex flex-col items-center justify-center gap-2">
            <span className="w-10 h-10 rounded-full bg-emerald-50 text-emerald-600 inline-flex items-center justify-center">
              <Icon name="transfer" size={18} />
            </span>
            <span className="text-[13px] font-bold text-slate-800">Transfer</span>
          </button>
          <button type="button" onClick={function () { setWalletView('transactions'); openWalletTxns(selectedWallet) }} className="relative py-4 bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:border-slate-300 active:scale-[0.98] transition-all flex flex-col items-center justify-center gap-2">
            <span className="w-10 h-10 rounded-full bg-slate-100 text-slate-600 inline-flex items-center justify-center">
              <Icon name="clock" size={18} />
            </span>
            <span className="text-[13px] font-bold text-slate-800">History</span>
          </button>
          {showIssueTile ? (
            <button type="button" onClick={function () { setIssueModal(selectedWallet); setIssueAmount(''); setIssueDesc(''); setIssueType('credit') }} className="relative py-4 bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:border-slate-300 active:scale-[0.98] transition-all flex flex-col items-center justify-center gap-2">
      <span className="w-10 h-10 rounded-full bg-indigo-50 text-indigo-600 inline-flex items-center justify-center">
        <Icon name="plus" size={18} />
      </span>
      <span className="text-[13px] font-bold text-slate-800">Issue</span>
            </button>
          ) : receiveCount > 0 ? (
            <button type="button" onClick={function () { setWalletView('transactions'); openWalletTxns(selectedWallet) }} className="relative py-4 bg-white border border-slate-200 rounded-2xl shadow-[0_1px_2px_rgba(15,23,42,0.04)] hover:border-slate-300 active:scale-[0.98] transition-all flex flex-col items-center justify-center gap-2">
              <span className="w-10 h-10 rounded-full bg-amber-50 text-amber-600 inline-flex items-center justify-center">
                <Icon name="inbox" size={18} />
              </span>
              <span className="text-[13px] font-bold text-slate-800">Receive</span>
              <span className="absolute top-2 right-2 min-w-[20px] h-5 px-1.5 bg-red-500 text-white text-[10px] font-bold rounded-full inline-flex items-center justify-center tabular-nums">{receiveCount}</span>
            </button>
          ) : (
            /* An empty slot, not a button that does nothing. Dashed and quiet,
               so the grid keeps its shape without offering a fourth action. */
            <div className="py-4 border border-dashed border-slate-200 rounded-2xl flex items-center justify-center">
              <span className="text-[12px] text-slate-400">No pending</span>
            </div>
          )}
        </div>
          </div>

          <div className="@3xl:col-span-7 @3xl:flex @3xl:flex-col">
        {/* Recent transactions */}
        <div className="@3xl:flex-1 @3xl:flex @3xl:flex-col @3xl:min-h-0">
          {/* The heading carries the way to the rest of them. It listed five and
             said nothing about there being more, so History was the only route
             and it was two tiles away. */}
          <div className="flex items-baseline justify-between gap-3 mb-2">
            <p className="text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em]">Recent Transactions</p>
            {previewTxns.length > 5 && (
              <button type="button" onClick={function () { setWalletView('transactions'); openWalletTxns(selectedWallet) }}
                className="text-[12px] font-bold text-indigo-600 hover:text-indigo-800 transition-colors">
                View all
              </button>
            )}
          </div>
          {previewTxns.length === 0 ? (
            /* Says what would be here and how it gets here, rather than only
               that there is nothing. */
            <div className="py-8 px-4 text-center bg-white border border-slate-200 rounded-2xl @3xl:flex-1 @3xl:flex @3xl:flex-col @3xl:items-center @3xl:justify-center">
              <span className="inline-flex w-11 h-11 rounded-full bg-slate-100 text-slate-400 items-center justify-center">
                <Icon name="receipt" size={19} />
              </span>
              <p className="mt-2.5 text-[13px] font-bold text-slate-700">No transactions yet</p>
              <p className="mt-1 text-[12px] text-slate-500 leading-snug">Collecting cash or receiving a transfer will show up here.</p>
            </div>
          ) : (
            <div className="space-y-2">
              {previewTxns.slice(0, 5).map(function (t) {
                var isCredit = t.type === 'credit'
                // See renderTxnRow's own copy of this for why -- a merged
                // delete+refund's amount_paise/type stay net-based (0) for
                // the balance math, with the actual refund surfaced here
                // display-only via _zeroNetRefundPaise.
                var hasZeroNetRefund = t._zeroNetRefundPaise != null
                var displayCredit = hasZeroNetRefund ? true : isCredit
                var displayAmountPaise = hasZeroNetRefund ? t._zeroNetRefundPaise : Math.abs(t.amount_paise)
                var isExpKind = t.reference_type === 'expense' || t.reference_type === 'expense_refund'
                var xp = isExpKind && t.reference_id ? expenseRefs[t.reference_id] : null
                var tr = t.reference_type === 'transfer' && t.reference_id ? transferParties[t.reference_id] : null
                var epcHit = epcRefs[t.id] || null
                var isEpc = !!epcHit && !epcHit.isCancel
                var isEpcCancel = !!epcHit && epcHit.isCancel
                var isCancelled = t.status === 'cancelled'
                var cpName = null
                if (tr) {
                  var cpId = t.type === 'debit' ? tr.to_user_id : tr.from_user_id
                  cpName = walletProfiles[cpId]?.name
                }
                var enrichLine = null
                if (isExpKind) {
                  var typeName = xp?.expense_types?.name || ''
                  var subTypeName = xp?.expense_sub_types?.name || ''
                  var alloc = (xp?.expense_allocations && xp.expense_allocations[0]) || null
                  var dept = alloc?.department || ''
                  var parts = []
                  if (typeName) parts.push((xp.expense_types?.icon ? xp.expense_types.icon + ' ' : '') + typeName + (subTypeName ? ' › ' + subTypeName : ''))
                  if (dept) parts.push(dept)
                  if (t.reference_type === 'expense_refund' && xp?.amount_paise) parts.push('orig ' + formatPoints(xp.amount_paise))
                  if (parts.length > 0) enrichLine = <p className="text-[11px] text-indigo-600 truncate">{parts.join(' · ')}</p>
                  else enrichLine = <p className="text-[11px] text-gray-400 italic truncate">No type / dept set</p>
                } else if (t.reference_type === 'collection') {
                  enrichLine = <p className="text-[11px] text-emerald-600 truncate">🎉 Event Collection{t.payment_mode ? ' · ' + t.payment_mode : ''}</p>
                } else if (t.reference_type === 'collection_cancel') {
                  enrichLine = <p className="text-[11px] text-rose-600 truncate">🔁 Cancellation reversal</p>
                } else if (t.reference_type === 'other_income') {
                  enrichLine = <p className="text-[11px] text-emerald-600 truncate">💰 Other Income{t.payment_mode ? ' · ' + t.payment_mode : ''}</p>
                } else if (t.reference_type === 'other_income_cancel') {
                  enrichLine = <p className="text-[11px] text-rose-600 truncate">🔁 Cancellation reversal</p>
                } else if (t.reference_type === 'restro_collection') {
                  enrichLine = <p className="text-[11px] text-teal-600 truncate">🍽 Restro Collection{t.payment_mode ? ' · ' + t.payment_mode : ''}</p>
                } else if (t.reference_type === 'restro_collection_cancel') {
                  enrichLine = <p className="text-[11px] text-rose-600 truncate">🔁 Cancellation reversal</p>
                } else if (isEpc) {
                  enrichLine = <p className="text-[11px] text-emerald-600 truncate">🍽 Extra Plates · {epcHit.epc.extras_charged}{epcHit.epc.payment_mode ? ' · ' + epcHit.epc.payment_mode : ''}</p>
                } else if (isEpcCancel) {
                  enrichLine = <p className="text-[11px] text-rose-600 truncate">🔁 Extra Plate cancel</p>
                } else if (t.reference_type === 'issued') {
                  enrichLine = <p className="text-[11px] text-purple-600 truncate">Issued by admin</p>
                } else if (t.reference_type === 'deducted') {
                  enrichLine = <p className="text-[11px] text-orange-600 truncate">Deducted by admin</p>
                } else if (t.reference_type === 'opening') {
                  enrichLine = <p className="text-[11px] text-gray-500 truncate">Opening balance</p>
                }
                var epcCancellable = isEpc && epcHit.epc.status !== 'cancelled' && (isAdmin || epcHit.epc.collected_by === profile.id)
                var collCancellable = t.reference_type === 'collection' && !isCancelled && (isAdmin || t.performed_by === profile.id)
                var oiCancellable = t.reference_type === 'other_income' && !isCancelled && (isAdmin || t.performed_by === profile.id)
                var restroCancellable = t.reference_type === 'restro_collection' && !isCancelled && (isAdmin || t.performed_by === profile.id)
                var transferCancellable = t.reference_type === 'transfer' && !isCancelled && canCancelTransfer
                var isExpRow = (t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id
                var isPayRow = PAYMENT_REF_TYPES.indexOf(t.reference_type) !== -1
                var rowIsClickable = isExpRow || t.reference_type === 'collection' || isEpc || isPayRow
                function handleRowClick() {
                  if (!rowIsClickable) return
                  if (isExpRow) {
                    if (onOpenExpense) onOpenExpense(t.reference_id)
                    else openExpenseDetail(t.reference_id)
                  } else if (t.reference_type === 'collection') {
                    openCollectionDetail(t, 'collection')
                  } else if (isEpc) {
                    openCollectionDetail(t, 'epc')
                  } else if (isPayRow) {
                    openPaymentDetail(t)
                  }
                }
                return (
                  <div key={t.id}
                    onClick={handleRowClick}
                    className={"flex items-center gap-3 p-3 bg-white border rounded-xl " + (isCancelled ? "border-gray-200 opacity-50" : "border-gray-200") + (rowIsClickable ? " cursor-pointer hover:border-indigo-300 hover:bg-indigo-50/30 transition-colors" : "")}>
                    <div className={"w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 " + (displayCredit ? "bg-green-50 text-green-600" : "bg-red-50 text-red-600")}>
                      <span className="text-sm font-bold">{displayCredit ? '+' : '−'}</span>
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5">
                        {t.reference_type && (
                          <span className={CHIP + (REF_TYPE_TONES[t.reference_type] || CHIP_NEUTRAL) + " flex-shrink-0"}>
                            {REF_TYPE_LABELS[t.reference_type] || t.reference_type}
                          </span>
                        )}
                        <p className={"text-sm font-bold text-gray-800 truncate " + (isCancelled ? "line-through" : "")}>{t.description || (displayCredit ? 'Credit' : 'Debit')}</p>
                        {t.status === 'pending' && <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 bg-amber-100 text-amber-700 rounded flex-shrink-0">Pending</span>}
                        {isCancelled && <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 bg-rose-100 text-rose-700 rounded flex-shrink-0">Cancelled</span>}
                      </div>
                      {enrichLine}
                      {isCancelled && t.cancelled_reason && (
                        <p className="text-[10px] text-rose-600 italic truncate">Reason: {t.cancelled_reason}</p>
                      )}
                      <p className="text-[11px] text-slate-500">
                        {tr && tr.transfer_date && tr.transfer_date !== String(t.created_at).slice(0, 10)
                          ? formatDate(tr.transfer_date)
                          : formatDate(t.created_at)}
                        {/* An admin-issued credit sits pending (created_at = when it
                            was issued) until the recipient confirms it, which can be
                            days later (received_at) -- the row sorts by received_at
                            by then, so without this it would show an old date while
                            sitting among much newer rows. */}
                        {t.received_at && String(t.received_at).slice(0, 10) !== String(t.created_at).slice(0, 10) && (
                          <span className="text-emerald-600 font-semibold"> · Confirmed {formatDate(t.received_at)}</span>
                        )}
                      </p>
                      <div className="flex gap-1 flex-wrap mt-1" onClick={function (ev) { ev.stopPropagation() }}>
                        {t.reference_type === 'collection' && t.receipt_no && (
                          <button onClick={function (ev) { ev.stopPropagation(); printReceipt(t) }}
                            className="px-2 py-1 text-[10px] font-bold text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 transition-colors">
                            🖨 #{t.receipt_no}
                          </button>
                        )}
                        {collCancellable && (
                          <button onClick={function (ev) { ev.stopPropagation(); openCancel(t, 'collection') }}
                            className="px-2 py-1 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded hover:bg-red-100 transition-colors">
                            🚫 Cancel
                          </button>
                        )}
                        {oiCancellable && (
                          <button onClick={function (ev) { ev.stopPropagation(); openCancel(t, 'other_income') }}
                            className="px-2 py-1 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded hover:bg-red-100 transition-colors">
                            🚫 Cancel
                          </button>
                        )}
                        {restroCancellable && (
                          <button onClick={function (ev) { ev.stopPropagation(); openCancel(t, 'restro') }}
                            className="px-2 py-1 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded hover:bg-red-100 transition-colors">
                            🚫 Cancel
                          </button>
                        )}
                        {epcCancellable && (
                          <button onClick={function (ev) { ev.stopPropagation(); openCancel(t, 'epc') }}
                            className="px-2 py-1 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded hover:bg-red-100 transition-colors">
                            🚫 Cancel
                          </button>
                        )}
                        {transferCancellable && (
                          <button onClick={function (ev) { ev.stopPropagation(); openCancel(Object.assign({}, t, { _cpName: cpName }), 'transfer') }}
                            className="px-2 py-1 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded hover:bg-red-100 transition-colors">
                            🚫 Cancel
                          </button>
                        )}
                      </div>
                    </div>
                    <span className="flex-shrink-0 text-right">
                      <span className={"block text-sm font-bold " + (displayCredit ? "text-green-600" : "text-red-600")}>
                        {displayCredit ? '+' : '−'}{formatPoints(displayAmountPaise)}
                      </span>
                      {hasZeroNetRefund && (
                        <span className="block text-[10px] font-semibold text-slate-400">Refunded, balance unchanged</span>
                      )}
                      {/* The verdict goes with the figure rather than the
                          description, here as everywhere else. */}
                      {(function () {
                        if (isCancelled) return null
                        var chk = isExpRow ? xp : t
                        if (!chk) return null
                        var showSecondCheck = !isExpRow && (t.reference_type === 'transfer' || t.reference_type === 'vendor_payment') && (canMarkChecked2 || t.checked2_by)
                        if ((!canMarkChecked && !chk.checked_by) && (!canMarkEntered && !chk.tally_entered_by) && !showSecondCheck) return null
                        return (
                          <span className="mt-1 flex items-center justify-end gap-1.5" onClick={function (ev) { ev.stopPropagation() }}>
                            <EnteredMark
                              entered={!!chk.tally_entered_by}
                              enteredByName={chk.tally_entered_by && walletProfiles[chk.tally_entered_by] ? walletProfiles[chk.tally_entered_by].name : null}
                              enteredAt={chk.tally_entered_at}
                              canToggle={canMarkEntered}
                              canUnenter={chk.tally_entered_by === profile.id || isAdmin || isAuditor}
                              busy={isExpRow ? enteringExpId === t.reference_id : enteringTxnId === t.id}
                              onToggle={function () { if (isExpRow) toggleExpenseEntered(t.reference_id); else toggleWalletEntered(t) }}
                            />
                            <CheckedStamp
                              variant="stamp"
                              checked={!!chk.checked_by}
                              checkerName={chk.checked_by && walletProfiles[chk.checked_by] ? walletProfiles[chk.checked_by].name : null}
                              checkedAt={chk.checked_at}
                              canToggle={canMarkChecked}
                              canUncheck={chk.checked_by === profile.id || isAdmin || isAuditor}
                              busy={isExpRow ? checkingExpId === t.reference_id : checkingTxnId === t.id}
                              onToggle={function () { if (isExpRow) toggleExpenseCheck(t.reference_id); else toggleWalletCheck(t) }}
                            />
                            {showSecondCheck && (
                              <CheckedStamp
                                tone="violet"
                                label={t.checked2_by ? 'Checked 2' : '2nd check'}
                                checked={!!t.checked2_by}
                                checkerName={t.checked2_by && walletProfiles[t.checked2_by] ? walletProfiles[t.checked2_by].name : null}
                                checkedAt={t.checked2_at}
                                canToggle={canMarkChecked2}
                                canUncheck={t.checked2_by === profile.id || isAdmin || isAuditor}
                                busy={checking2TxnId === t.id}
                                onToggle={function () { toggleWalletCheck2(t) }}
                              />
                            )}
                          </span>
                        )
                      })()}
                    </span>
                  </div>
                )
              })}
              {walletTxns.length >= 5 && (
                <button onClick={function () { setWalletView('transactions'); openWalletTxns(selectedWallet) }}
                  className="w-full py-2 text-xs font-bold text-indigo-600 hover:text-indigo-800 transition-colors">
                  View all →
                </button>
              )}
            </div>
          )}
        </div>
          </div>
        </div>

        {renderCollectModal()}
        {renderTentativeModal()}
        {renderTransferModal()}
        {renderIssueModal()}
        {renderReceiveModal()}
        {renderTransferConfirmModal()}
        {renderCancelModal()}
        {renderCollectionDetailModal()}
        {renderPaymentDetailModal()}
        {renderExpenseDetailModal()}
        {renderGVModal()}
        {renderEnlargedImg()}
      </div>
      </div>
    )
  }

  // ═══════════════════════════════════════════════
  // WALLET ADMIN — All balances
  // ═══════════════════════════════════════════════
  if (walletView === 'wallets') {
    var wSearchLower = walletSearch.toLowerCase()
    var uniqueRoles = {}
    ;(allWallets || []).forEach(function (w) {
      var p = walletProfiles[w.user_id]
      if (p && p.role) uniqueRoles[p.role] = true
    })
    var roleOptions = Object.keys(uniqueRoles).sort()

    var filteredWallets = allWallets.filter(function (w) {
      var p = walletProfiles[w.user_id]
      if (walletSearch) {
        var matches = (p?.name || '').toLowerCase().indexOf(wSearchLower) !== -1 ||
          (p?.email || '').toLowerCase().indexOf(wSearchLower) !== -1 ||
          (p?.role || '').toLowerCase().indexOf(wSearchLower) !== -1
        if (!matches) return false
      }
      if (walletRoleFilter && (p?.role || '') !== walletRoleFilter) return false
      var bal = w.balance_paise || 0
      if (walletBalanceState === 'positive' && bal <= 0) return false
      if (walletBalanceState === 'zero' && bal !== 0) return false
      if (walletBalanceState === 'negative' && bal >= 0) return false
      if (walletPendingOnly && !(w._pendingCount > 0)) return false
      return true
    })

    if (walletSort === 'balance_desc') {
      filteredWallets = filteredWallets.slice().sort(function (a, b) { return (b.balance_paise || 0) - (a.balance_paise || 0) })
    } else if (walletSort === 'balance_asc') {
      filteredWallets = filteredWallets.slice().sort(function (a, b) { return (a.balance_paise || 0) - (b.balance_paise || 0) })
    } else if (walletSort === 'pending') {
      filteredWallets = filteredWallets.slice().sort(function (a, b) { return (b._pendingCount || 0) - (a._pendingCount || 0) })
    } else if (walletSort === 'activity') {
      filteredWallets = filteredWallets.slice().sort(function (a, b) {
        var ta = a.updated_at ? new Date(a.updated_at).getTime() : 0
        var tb = b.updated_at ? new Date(b.updated_at).getTime() : 0
        return tb - ta
      })
    }

    var wTotalPages = Math.max(1, Math.ceil(filteredWallets.length / walletPageSize))
    var wPageNow = Math.min(walletPage, wTotalPages - 1)
    var pagedWallets = filteredWallets.slice(wPageNow * walletPageSize, (wPageNow + 1) * walletPageSize)
    var wFirstShown = filteredWallets.length === 0 ? 0 : wPageNow * walletPageSize + 1
    var wLastShown = Math.min((wPageNow + 1) * walletPageSize, filteredWallets.length)

    var wPageButtons = []
    for (var wpb = 0; wpb < wTotalPages; wpb++) {
      if (wpb === 0 || wpb === wTotalPages - 1 || (wpb >= wPageNow - 1 && wpb <= wPageNow + 1)) wPageButtons.push(wpb)
      else if (wPageButtons[wPageButtons.length - 1] !== '…') wPageButtons.push('…')
    }

    function goWalletPage(n) {
      setWalletPage(n)
      scrollToTopOf(walletListRef.current)
    }

    // Names are scanned, not looked up by page number, so the search above is
    // still the real way to find somebody. This is here so ninety cards are
    // not all built at once, and so the foot of the list says where you are.
    function renderWalletPager() {
      if (filteredWallets.length === 0) return null
      return (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-white border border-slate-200 rounded-2xl">
          <p className="text-[12px] font-semibold text-slate-500" data-notranslate>
            Showing {wFirstShown}–{wLastShown} of {filteredWallets.length}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {wTotalPages > 1 && (
              <div className="flex items-center gap-1">
                <button type="button" disabled={wPageNow === 0} onClick={function () { goWalletPage(wPageNow - 1) }}
                  aria-label="Previous page"
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:bg-slate-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} className="rotate-180" />
                </button>
                {wPageButtons.map(function (b, i) {
                  if (b === '…') return <span key={'wg' + i} className="px-1 text-[12px] font-bold text-slate-300">…</span>
                  return (
                    <button key={b} type="button" onClick={function () { goWalletPage(b) }}
                      className={'min-w-8 h-8 px-2 rounded-lg text-[12px] font-bold tabular-nums transition-colors ' +
                        (b === wPageNow ? 'bg-indigo-600 text-white' : 'border border-slate-300 bg-white text-slate-600 hover:bg-slate-100')}
                      data-notranslate>{b + 1}</button>
                  )
                })}
                <button type="button" disabled={wPageNow >= wTotalPages - 1} onClick={function () { goWalletPage(wPageNow + 1) }}
                  aria-label="Next page"
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:bg-slate-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} />
                </button>
              </div>
            )}
            <SmartSelect value={walletPageSize}
              onChange={function (e) { setWalletPageSize(Number(e.target.value)); setWalletPage(0); scrollToTopOf(walletListRef.current) }}
              aria-label="Wallets per page"
              style={{ fontSize: '13px' }}
              className="h-8 px-2 rounded-lg border border-slate-300 bg-white text-[12px] font-bold text-slate-700 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20">
              {WALLET_PAGE_SIZES.map(function (n) { return <option key={n} value={n}>{n} / page</option> })}
            </SmartSelect>
          </div>
        </div>
      )
    }

    // The five controls over this list. The desktop lays them along one
    // toolbar; the phone keeps the search and folds the other four into the
    // pill row further down.
    function renderWalletSearch() {
      return (
        <div className="relative flex-1 min-w-[220px]">
          <span className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none">
            <Icon name="search" size={19} />
          </span>
          <input type="text" value={walletSearch}
            onChange={function (e) { setWalletSearch(e.target.value) }}
            placeholder="Search name, email, role..."
            className="w-full h-[52px] pl-12 pr-4 bg-white border border-slate-200 rounded-2xl text-[14px] text-slate-900 placeholder:text-slate-400 shadow-[0_1px_2px_rgba(15,23,42,0.04)] focus:outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/15 transition-shadow"
            style={{ fontSize: '16px' }} />
        </div>
      )
    }

    function renderRoleSelect() {
      return (
        <div className="relative shrink-0">
          <SmartSelect value={walletRoleFilter} onChange={function (e) { setWalletRoleFilter(e.target.value) }}
            aria-label="Filter by role"
            className="appearance-none w-[9.5rem] h-[52px] pl-4 pr-9 bg-white border border-slate-200 rounded-2xl text-[14px] font-medium text-slate-700 shadow-[0_1px_2px_rgba(15,23,42,0.04)] focus:outline-none focus:border-indigo-400"
            style={{ fontSize: '16px' }}>
            <option value="">All Roles</option>
            {roleOptions.map(function (r) { return <option key={r} value={r}>{r}</option> })}
          </SmartSelect>
          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none">
            <Icon name="chevronDown" size={16} />
          </span>
        </div>
      )
    }

    // Four words. On a phone they divide the row between them; on a desktop
    // that row is 1500px wide and each word was sitting alone in the middle of
    // 340px of nothing, so there they take the width they need.
    function renderBalanceTabs() {
      return (
        <div className={"flex items-center h-[52px] bg-indigo-50/70 rounded-2xl p-1 " + (inAdmin ? "shrink-0" : "flex-1 min-w-0")}>
          {[['all', 'All'], ['positive', '+ve'], ['zero', 'Zero'], ['negative', '−ve']].map(function (opt) {
            var active = walletBalanceState === opt[0]
            return (
              <button key={opt[0]} type="button" onClick={function () { setWalletBalanceState(opt[0]) }}
                aria-pressed={active}
                /* An inactive segment shows what it would become: the same
                   white pill, at less than full strength. Darkening the text
                   alone left the four of them looking like labels rather than
                   like something you press. The active one does not answer the
                   pointer, because pressing it again does nothing. */
                className={(inAdmin ? "px-5 " : "flex-1 min-w-0 px-1 ") + "h-full text-[13px] font-bold rounded-xl transition-all duration-150 " +
                  (active
                    ? "bg-white text-indigo-700 shadow-[0_1px_3px_rgba(15,23,42,0.10)]"
                    : "text-slate-500 hover:text-slate-900 hover:bg-white/70 hover:shadow-[0_1px_3px_rgba(15,23,42,0.06)]")}>
                {opt[1]}
              </button>
            )
          })}
        </div>
      )
    }

    function renderPendingToggle() {
      return (
        <label className="inline-flex items-center gap-2.5 shrink-0 text-[14px] font-medium text-slate-600 cursor-pointer select-none">
          <input type="checkbox" checked={walletPendingOnly}
            onChange={function (e) { setWalletPendingOnly(e.target.checked) }}
            className="w-5 h-5 rounded-md border-slate-300 accent-indigo-600" />
          Pending only
        </label>
      )
    }

    function renderWalletSort() {
      return (
        <span className="inline-flex items-center gap-1.5 text-[14px] text-slate-500 shrink-0">
          Sort by:
          <span className="relative inline-flex items-center gap-1 font-bold text-slate-900">
            <span data-notranslate>{SORT_LABELS[walletSort] || SORT_LABELS.name}</span>
            <Icon name="chevronDown" size={15} className="text-slate-400" />
            {/* The real control, invisible and exactly over the text it
                describes — so the tap target is the whole thing and the
                native picker still opens. */}
            <SmartSelect value={walletSort} onChange={function (e) { setWalletSort(e.target.value) }}
              aria-label="Sort by"
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
              style={{ fontSize: '16px' }}>
              <option value="name">Name</option>
              <option value="balance_desc">Balance high → low</option>
              <option value="balance_asc">Balance low → high</option>
              <option value="pending">Most pending</option>
              <option value="activity">Recent activity</option>
            </SmartSelect>
          </span>
        </span>
      )
    }

    // The phone's filter row: role, balance, pending and sort as four pills on
    // one line. Stacked they took two rows under the search box — a select
    // beside four segments, then a checkbox beside the sort — before the first
    // wallet. Each pill names its current value and is tinted while it is
    // doing something, so what is filtering the list reads at a glance.
    //
    // The real <SmartSelect> rides invisibly over each pill, the same trick the
    // desktop's sort uses, so the tap target is the whole pill and the phone's
    // own picker opens.
    var PILL = 'relative min-w-0 h-10 px-2.5 inline-flex items-center justify-center gap-1 rounded-full border text-[13px] font-semibold transition-colors '
    var PILL_IDLE = 'bg-white border-slate-200 text-slate-700'
    var PILL_ON = 'bg-indigo-50 border-indigo-200 text-indigo-700'
    var BALANCE_SHORT = { all: '± All', positive: '+ve', zero: 'Zero', negative: '−ve' }
    var SORT_SHORT = { name: 'Name', balance_desc: 'High ↓', balance_asc: 'Low ↑', pending: 'Pending', activity: 'Recent' }

    function renderPhoneFilters() {
      var roleOn = !!walletRoleFilter
      var balOn = walletBalanceState !== 'all'
      var sortOn = walletSort && walletSort !== 'name'
      return (
        <div className="flex items-center gap-1.5">
          <span className={PILL + 'flex-1 ' + (roleOn ? PILL_ON : PILL_IDLE)}>
            <span className="truncate">{roleOn ? walletRoleFilter : 'Role'}</span>
            <Icon name="chevronDown" size={14} className="shrink-0 opacity-60" />
            <SmartSelect value={walletRoleFilter} onChange={function (e) { setWalletRoleFilter(e.target.value) }}
              aria-label="Filter by role"
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer" style={{ fontSize: '16px' }}>
              <option value="">All Roles</option>
              {roleOptions.map(function (r) { return <option key={r} value={r}>{r}</option> })}
            </SmartSelect>
          </span>

          <span className={PILL + 'flex-1 ' + (balOn ? PILL_ON : PILL_IDLE)}>
            <span className="truncate">{BALANCE_SHORT[walletBalanceState] || '± All'}</span>
            <Icon name="chevronDown" size={14} className="shrink-0 opacity-60" />
            <SmartSelect value={walletBalanceState} onChange={function (e) { setWalletBalanceState(e.target.value) }}
              aria-label="Filter by balance"
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer" style={{ fontSize: '16px' }}>
              <option value="all">All balances</option>
              <option value="positive">Positive (+ve)</option>
              <option value="zero">Zero</option>
              <option value="negative">Negative (−ve)</option>
            </SmartSelect>
          </span>

          <button type="button" onClick={function () { setWalletPendingOnly(!walletPendingOnly) }}
            aria-pressed={walletPendingOnly}
            className={PILL + 'shrink-0 ' + (walletPendingOnly ? PILL_ON : PILL_IDLE)}>
            {walletPendingOnly && <Icon name="check" size={14} className="shrink-0" />}
            Pending
          </button>

          <span className={PILL + 'flex-1 ' + (sortOn ? PILL_ON : PILL_IDLE)}>
            <Icon name="filter" size={13} className="shrink-0 opacity-60" />
            <span className="truncate" data-notranslate>{SORT_SHORT[walletSort] || 'Name'}</span>
            <SmartSelect value={walletSort} onChange={function (e) { setWalletSort(e.target.value) }}
              aria-label="Sort by"
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer" style={{ fontSize: '16px' }}>
              <option value="name">Sort: Name</option>
              <option value="balance_desc">Balance high → low</option>
              <option value="balance_asc">Balance low → high</option>
              <option value="pending">Most pending</option>
              <option value="activity">Recent activity</option>
            </SmartSelect>
          </span>
        </div>
      )
    }

    // The wallet chip and Bulk Issue. On a desktop they belong beside the page
    // title, where the actions for a page live; on a phone they are a row of
    // their own because the title has no spare width.
    function renderWalletActions() {
      return (
        <div className="flex items-center gap-2">
          {myWallet && (
            <button type="button" onClick={function () {
              setWalletProfiles(function (prev) { var n = Object.assign({}, prev); n[profile.id] = profile; return n })
              var w = Object.assign({}, myWallet, { balance_paise: walletBalance })
              setSelectedWallet(w)
              setWalletView('dashboard')
              loadRecentTxns(w)
              loadTransfers()
            }}
              aria-label={'My wallet, ' + formatPoints(walletBalance)}
              className={"inline-flex items-center gap-1.5 h-9 pl-3 pr-2.5 rounded-full border text-[13px] font-bold tabular-nums active:scale-95 transition-all " +
                (walletBalance < 0
                  ? "bg-red-50 border-red-200 text-red-700 hover:bg-red-100"
                  : "bg-emerald-50 border-emerald-200 text-emerald-800 hover:bg-emerald-100")}>
              <Icon name="wallet" size={15} />
              <span data-notranslate>{formatPoints(walletBalance)}</span>
              {pendingIncoming.length > 0 && (
                <span className="min-w-[17px] h-[17px] px-1 rounded-full bg-amber-500 text-white text-[10px] font-bold inline-flex items-center justify-center">
                  {pendingIncoming.length}
                </span>
              )}
              <Icon name="chevronRight" size={14} className="opacity-60" />
            </button>
          )}
          {isAdmin && !bulkMode && (
            <button type="button" onClick={function () { setBulkMode(true); setBulkSelected({}) }}
              className="inline-flex items-center gap-1.5 h-9 px-3 rounded-full border border-indigo-200 bg-indigo-50 text-indigo-700 text-[13px] font-bold hover:bg-indigo-100 active:scale-95 transition-all">
              <Icon name="users" size={15} />
              Bulk Issue
            </button>
          )}
        </div>
      )
    }

    return (
      <div className="space-y-4">

        {/* The artwork is the whole screen behind the list, not a strip behind
            the title: the illustration sits at the top of a 977x1609 image and
            the leaves run down both sides, so cropping it to a 280px band threw
            away everything but the empty middle.

            fixed, so it stays put while ninety rows scroll over it. -z-10 works
            because the phone shell root is relative + isolate — without that
            stacking context it would fall behind the body and vanish.

            bg-top keeps the wallet anchored: cover on a portrait image in a
            narrower portrait viewport crops the sides, and centring it would
            push the illustration off the top on a short screen. */}
        <WalletBackdrop inAdmin={inAdmin} />

        <div className="relative -mx-4 px-4 pt-3 pb-5">

          {/* On a desktop the page actions belong beside the title, which is
              where the actions for a page live. A phone gives them a row of
              their own because the title has no spare width. */}
          <div className={inAdmin ? "relative flex items-start justify-between gap-4" : "relative"}>
            <div className="min-w-0">
              {/* The phone heading takes the vendor ledger's face, the way
                  that screen and the expense ledger already do. font-bold
                  rather than extrabold because Cormorant Garamond has no
                  800 — asking for one gets a synthesised weight, which on a
                  face with strokes this fine smears them.

                  32 rather than 30: the same word in a display serif reads
                  smaller than in Jakarta at the same size, and this is the
                  largest thing on the screen.

                  Admin keeps Jakarta. There the wallet is one page of a
                  console whose other pages all head in that face. */}
              <h1 className={"text-slate-900 leading-none tracking-[-0.03em] " +
                (inAdmin ? "font-display text-[30px] font-extrabold" : "font-serif text-[32px] font-bold")}>Wallet</h1>
              <p className="mt-2 text-[14px] font-medium text-slate-500">Manage and track wallet balances</p>
            </div>
            {inAdmin && <div className="shrink-0">{renderWalletActions()}</div>}
          </div>

          {inAdmin ? (
            /* A wide page can answer more than two questions, and the two it
               was answering had a third of the row each and nothing in the
               middle. Deficit and pending are the two that decide whether
               anybody has to do something today. */
            (function () {
              var total = filteredWallets.reduce(function (s, w) { return s + (w.balance_paise || 0) }, 0)
              var lockedCount = filteredWallets.filter(function (w) { return w._locked }).length
              return (
                <div className="relative mt-5 grid grid-cols-2 gap-3">
                  <StatTile icon="users" tone="bg-indigo-50 text-indigo-600" label="Wallets"
                    value={String(filteredWallets.length)} valueClass="text-slate-900" />
                  <StatTile icon="banknote" tone={total < 0 ? "bg-red-50 text-red-600" : "bg-emerald-50 text-emerald-600"}
                    label="Total Points" value={formatPoints(total)}
                    valueClass={total < 0 ? "text-red-700" : "text-slate-900"} />
                  {lockedCount > 0 && (
                    <p className="col-span-2 text-[11px] text-slate-400 -mt-1">
                      Excludes {lockedCount} PIN-locked wallet{lockedCount > 1 ? 's' : ''} you haven't unlocked
                    </p>
                  )}
                </div>
              )
            })()
          ) : (
            <>
            {/* Two figures about the list as a whole, split down the middle. */}
            <div className="relative mt-5 bg-white/85 backdrop-blur-sm border border-white/70 rounded-2xl shadow-[0_2px_10px_rgba(15,23,42,0.06)] px-4 py-3.5 flex items-center">
              <button type="button" onClick={function () { setWalletRoleFilter(''); setWalletBalanceState('all'); setWalletPendingOnly(false) }}
                className="flex-1 min-w-0 flex items-center gap-3 text-left">
                <span className="shrink-0 w-10 h-10 rounded-2xl bg-indigo-100 text-indigo-600 inline-flex items-center justify-center">
                  <Icon name="wallet" size={19} />
                </span>
                <span className="min-w-0">
                  <span className="block font-display text-[17px] font-bold text-slate-900 leading-snug truncate">All Wallets</span>
                  <span className="block text-[13px] font-medium text-slate-500 tabular-nums truncate" data-notranslate>
                    {filteredWallets.length} wallets
                  </span>
                </span>
              </button>

              <span aria-hidden="true" className="shrink-0 w-px h-10 bg-slate-200 mx-2" />

              {(function () {
                // The sum of what is on screen, not of every wallet in the table:
                // filter to one role and this has to follow, or it is answering a
                // question nobody asked.
                var total = filteredWallets.reduce(function (s, w) { return s + (w.balance_paise || 0) }, 0)
                return (
                  // Not flex-1. Split half and half, the figure's box came to
                  // 102px on a 390px phone and "32,14,588.4 pts" measures 128,
                  // so with whitespace-nowrap it ran straight out of the card.
                  // Sized to its content instead, with the left half giving way
                  // and truncating — a clipped word inside the card beats a
                  // number outside it.
                  <div className="shrink-0 flex items-center gap-3">
                    <span className={"shrink-0 w-10 h-10 rounded-2xl inline-flex items-center justify-center " +
                      (total < 0 ? "bg-red-100 text-red-600" : "bg-emerald-100 text-emerald-600")}>
                      <Icon name="banknote" size={19} />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[13px] font-medium text-slate-500 leading-snug">Total Points</span>
                      <span className={"block font-display text-[16px] font-bold tabular-nums leading-snug whitespace-nowrap " +
                        (total < 0 ? "text-red-700" : "text-slate-900")} data-notranslate>{formatPointsPlain(total)}</span>
                    </span>
                  </div>
                )
              })()}
            </div>
            </>
          )}
        </div>

        {inAdmin ? (
          /* One toolbar. Stacked, these five took four rows and most of a
             screen before a single wallet appeared. */
          <div className="bg-white/75 border border-slate-200 rounded-2xl px-4 py-3.5 flex flex-wrap items-center gap-3">
            {renderWalletSearch()}
            {renderRoleSelect()}
            {renderBalanceTabs()}
            <span aria-hidden="true" className="hidden xl:block w-px h-8 bg-slate-200" />
            {renderPendingToggle()}
            {renderWalletSort()}
          </div>
        ) : (
          <>
            {renderWalletActions()}
            {renderWalletSearch()}
            {renderPhoneFilters()}
          </>
        )}

        {/* One column unless we are actually on the dashboard. md: measures the
            viewport and the phone shell is a 540px column inside it, so a bare
            md:grid-cols-2 gave the phone two 160px cards. */}
        {/* What the filters came back with, above the thing they filtered. One
            figure, for the filter that is actually on: which tab you picked is
            already shown by the tab, and printing the other three beside it was
            answering questions nobody had asked yet. */}
        <p className="text-[12px] text-slate-500">
          Showing
          <span className="mx-1 font-bold text-slate-900 tabular-nums" data-notranslate>{filteredWallets.length}</span>
          wallets
        </p>

        <div ref={walletListRef} className={"scroll-mt-24 space-y-2" + (inAdmin ? " md:space-y-0 md:grid md:grid-cols-2 xl:grid-cols-3 md:gap-2.5" : "")}>
          {pagedWallets.map(function (w) {
            var p = walletProfiles[w.user_id] || {}
            return (
              /* The whole row opens the wallet, so the whole row answers the
                 pointer: it lifts a pixel, its edge takes the accent, and the
                 translucent card goes solid white, which on the ruled ground is
                 what reads as coming forward. transform-gpu keeps the lift on
                 the compositor — ninety of these animating their own layout
                 would not be free. */
              <div key={w.id} className={"group relative border rounded-2xl px-3.5 py-2.5 flex items-center gap-3 transform-gpu transition-all duration-150 shadow-[0_1px_2px_rgba(15,23,42,0.04)] border-slate-200 hover:border-indigo-300 hover:bg-white hover:-translate-y-px hover:shadow-[0_6px_18px_rgba(79,70,229,0.10)] " +
                (inAdmin ? "bg-white/75" : "bg-white")}>
                {/* issue_money (00270) hard-rejects p_user_id = auth.uid() — a bulk
                    issue picking up the admin's own row (directly, or via Select
                    All sweeping every filteredWallets row) would fail for that one
                    recipient every single time with no way to fix it from the
                    retry flow, since it's never a valid target to begin with. */}
                {bulkMode && w.user_id !== profile.id && (
                  <input type="checkbox" checked={!!bulkSelected[w.user_id]}
                    onChange={function () { setBulkSelected(function (prev) { var n = Object.assign({}, prev); n[w.user_id] = !n[w.user_id]; return n }) }}
                    className="w-5 h-5 shrink-0 rounded border-slate-300 accent-indigo-600" />
                )}
                {/* No initial here. On a list you scan by name it was a 52px disc
                    repeating the first letter of the word beside it — and it took
                    the width that forced the balance and the action onto separate
                    lines. */}
                <div className="flex-1 min-w-0 cursor-pointer" onClick={function () {
                  if (bulkMode) return
                  if (w._locked) { setLockedWalletId(w.id); setSelectedWallet(w); setWalletView('locked'); return }
                  openWalletTxns(w)
                }}>
                  <span className="min-w-0 block">
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span className="text-[15px] font-bold text-slate-900 truncate transition-colors group-hover:text-indigo-700">{p.name || '—'}</span>
                      {w._pendingCount > 0 && (
                        <span className="shrink-0 min-w-[18px] h-[18px] px-1 rounded-full bg-amber-500 text-white text-[10px] font-bold inline-flex items-center justify-center tabular-nums"
                          title={w._pendingCount + ' pending'}>{w._pendingCount}</span>
                      )}
                    </span>
                    <span className="block text-[13px] text-slate-500 truncate">{p.role || '—'}</span>
                  </span>
                </div>

                <div className="shrink-0 flex items-center gap-2">
                  {w._locked ? (
                    <span className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-[13px] font-bold bg-slate-800 text-white" title="PIN-locked — open to unlock">
                      <Icon name="lock" size={12} />
                      Locked
                    </span>
                  ) : (
                    <span className={"px-3 py-1.5 rounded-full text-[13px] font-bold tabular-nums " +
                      ((w.balance_paise || 0) < 0 ? "bg-red-100 text-red-700"
                        : (w.balance_paise || 0) === 0 ? "bg-slate-100 text-slate-500"
                        : "bg-emerald-100 text-emerald-700")}
                      data-notranslate>{formatPoints(w.balance_paise)}</span>
                  )}
                  <button onClick={function () { setIssueModal(w); setIssueAmount(''); setIssueDesc(''); setIssueType('credit') }}
                    className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-xl text-[13px] font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 active:scale-[0.97] transition-all">
                    <Icon name="plus" size={14} strokeWidth={2.6} />
                    Issue
                  </button>
                </div>

              </div>
            )
          })}
        </div>
        {renderWalletPager()}
        {bulkMode && (
          <div className="sticky bottom-0 bg-white border-t border-gray-200 rounded-xl p-4 shadow-lg space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-sm font-bold text-gray-900">
                {Object.values(bulkSelected).filter(Boolean).length} selected
              </p>
              <div className="flex gap-2">
                <button onClick={function () { var all = {}; filteredWallets.forEach(function (w) { if (w.user_id !== profile.id) all[w.user_id] = true }); setBulkSelected(all) }}
                  className="text-[10px] font-bold text-indigo-600 hover:bg-indigo-50 px-2.5 py-1.5 rounded-lg transition-colors">Select All</button>
                <button onClick={function () { setBulkSelected({}) }}
                  className="text-[10px] font-bold text-gray-500 hover:bg-gray-100 px-2.5 py-1.5 rounded-lg transition-colors">Clear</button>
              </div>
            </div>
            <div className="flex gap-2">
              <input type="number" min="1" step="any" inputMode="decimal" value={bulkAmount}
                onChange={function (e) { setBulkAmount(e.target.value) }}
                placeholder="Amount (pts)" className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                style={{ fontSize: '16px' }} />
              <VoiceInput type="text" value={bulkDesc} onChange={function (e) { setBulkDesc(e.target.value) }}
                placeholder="Description" maxLength="300" className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
            </div>
            {/* The single-Issue flow requires this same photo for a credit --
                bulk issue is the same action to several people at once, so it
                gets the same requirement, one shared photo for the batch. */}
            {bulkImage ? (
              <div className="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200">
                <Icon name="checkCircle" size={16} className="shrink-0 text-emerald-600" />
                <span className="flex-1 min-w-0 text-[13px] font-medium text-emerald-800 truncate">{bulkImage.name}</span>
                <button type="button" onClick={function () { setBulkImage(null) }}
                  aria-label="Remove photo"
                  className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-lg text-red-600 hover:bg-red-100 transition-colors">
                  <Icon name="close" size={14} />
                </button>
              </div>
            ) : (
              <button type="button" onClick={function () { setCameraFor('bulk') }}
                className="w-full inline-flex items-center justify-center gap-2 py-2.5 rounded-lg border-2 border-dashed border-slate-300 bg-white text-[13px] font-semibold text-indigo-600 hover:border-indigo-400 hover:bg-indigo-50/40 transition-colors">
                <Icon name="camera" size={15} />
                Cash Photo (required)
              </button>
            )}
            <div className="flex gap-2">
              <button onClick={function () { setBulkMode(false); setBulkSelected({}); setBulkAmount(''); setBulkDesc(''); setBulkImage(null) }}
                className="flex-1 py-2.5 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200 transition-colors font-medium">Cancel</button>
              {/* The same button as the single Issue: the indigo gradient and
                  its glow when it can go, flat grey when it cannot — so one
                  action looks like one action in both places. */}
              <button onClick={runBulkIssue}
                disabled={bulkSaving || !bulkAmount || Number(bulkAmount) <= 0 || Object.values(bulkSelected).filter(Boolean).length === 0 || !bulkImage}
                className="flex-1 h-12 inline-flex items-center justify-center rounded-xl text-[14px] font-bold text-white transition-all bg-gradient-to-b from-indigo-500 to-indigo-600 shadow-[0_2px_8px_rgba(79,70,229,0.30)] hover:from-indigo-600 hover:to-indigo-700 active:scale-[0.98] disabled:from-slate-300 disabled:to-slate-300 disabled:shadow-none disabled:cursor-not-allowed disabled:active:scale-100">
                {bulkSaving ? 'Issuing...' : 'Issue to ' + Object.values(bulkSelected).filter(Boolean).length + ' users'}
              </button>
            </div>
          </div>
        )}
        {cameraFor === 'bulk' && (
          <CameraCapture onCapture={function (file) { setBulkImage(file); setCameraFor(null) }} onClose={function () { setCameraFor(null) }} />
        )}
        {renderIssueModal()}
      </div>
    )
  }

  // ═══════════════════════════════════════════════
  // WALLET TRANSACTIONS — Per-user drill-down
  // ═══════════════════════════════════════════════
  if (walletView === 'transactions' && selectedWallet) {
    var txnUser = walletProfiles[selectedWallet.user_id] || {}
    // A marker never goes through renderTxnRow below — it has none of the
    // shape (amount, balance, reference_type) that function's logic keys
    // off, so it gets its own small row instead of threading _isMarker
    // checks through 240 lines built for real transactions.
    function renderMarkerRow(m) {
      var who = (walletProfiles[m.created_by] && walletProfiles[m.created_by].name) || '—'
      return (
        <div key={m.id} className="flex items-center gap-3 px-3.5 py-2.5 bg-emerald-50/60 border border-emerald-200 rounded-xl">
          <span aria-hidden="true" className="shrink-0 w-8 h-8 rounded-lg bg-emerald-100 text-emerald-700 inline-flex items-center justify-center">
            <Icon name="checkCircle" size={16} />
          </span>
          <div className="flex-1 min-w-0">
            <p className="text-[13px] font-bold text-emerald-800">All wallet balance matched</p>
            <p className="text-[11.5px] text-emerald-600">by {who} · {formatDate(m.created_at)}</p>
          </div>
          {canMarkMatched && (
            <button type="button" onClick={function (ev) { ev.stopPropagation(); deleteWalletMatchedMarker(m) }}
              aria-label="Remove marker"
              className="shrink-0 w-7 h-7 inline-flex items-center justify-center rounded-lg text-emerald-500 hover:bg-emerald-100 hover:text-emerald-800 transition-colors">
              <Icon name="close" size={13} />
            </button>
          )}
        </div>
      )
    }
    // One row, drawn the same whichever layout asks for it. It was written
    // inline in the list; the desktop layout needs the same row inside a
    // different card, and 240 lines is not something to keep two copies of.
    function renderTxnRow(t) {
    var isCredit = t.type === 'credit'
    // A merged delete+refund nets to zero (amount_paise/type stay net-based
    // for the balance/gap-check math above) but still carries the actual
    // refund amount here for display, so the card doesn't read as "nothing
    // happened" — see mergeExpenseWalletRows's _zeroNetRefundPaise.
    var hasZeroNetRefund = t._zeroNetRefundPaise != null
    var displayCredit = hasZeroNetRefund ? true : isCredit
    var displayAmountPaise = hasZeroNetRefund ? t._zeroNetRefundPaise : Math.abs(t.amount_paise)
    var issuedPath = t.issued_image_path || null
    var receivedPath = t.received_image_path || null
    var transferRow = t.reference_type === 'transfer' && t.reference_id ? transferParties[t.reference_id] : null
    if (transferRow) {
      var transferSenderPath = transferRow.sender_image_path
      var transferReceiverPath = transferRow.receiver_image_path || transferRow.received_image_path
      if (transferSenderPath) issuedPath = transferSenderPath
      if (transferReceiverPath) receivedPath = transferReceiverPath
    }
    var issuedUrl = getReceiptUrl(issuedPath)
    var receivedUrl = getReceiptUrl(receivedPath)
    var issuedIsVoice = isVoiceNotePath(issuedPath)
    var receivedIsVoice = isVoiceNotePath(receivedPath)
    var isOwnWallet = selectedWallet && selectedWallet.user_id === profile.id
    var canConfirm = isCredit && t.status === 'pending' && isOwnWallet
    var epcHit = epcRefs[t.id] || null
    var isEpc = !!epcHit && !epcHit.isCancel
    var isEpcCancel = !!epcHit && epcHit.isCancel
    var isCancelled = t.status === 'cancelled'
    var epcCancellable = isEpc && epcHit.epc.status !== 'cancelled' && (isAdmin || epcHit.epc.collected_by === profile.id)
    var collCancellable = t.reference_type === 'collection' && !isCancelled && (isAdmin || t.performed_by === profile.id)
    var oiCancellable = t.reference_type === 'other_income' && !isCancelled && (isAdmin || t.performed_by === profile.id)
    var restroCancellable = t.reference_type === 'restro_collection' && !isCancelled && (isAdmin || t.performed_by === profile.id)
    var fullListTr = t.reference_type === 'transfer' && t.reference_id ? transferParties[t.reference_id] : null
    var fullListCpName = fullListTr ? walletProfiles[t.type === 'debit' ? fullListTr.to_user_id : fullListTr.from_user_id]?.name : null
    var transferCancellable = t.reference_type === 'transfer' && !isCancelled && canCancelTransfer
    var isExpRow = (t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id
    var isDeletedExp = isExpRow && !!expenseRefs[t.reference_id] && !!expenseRefs[t.reference_id].deleted_at
    var isPayRow = PAYMENT_REF_TYPES.indexOf(t.reference_type) !== -1
    var rowIsClickable = isExpRow || t.reference_type === 'collection' || isEpc || isPayRow

    // ── Title line, per type — promoted up from what used to be shown
    // further down the card, since the "Transfer"/"Expense" badge already
    // says what kind of row this is; repeating it (or the raw description)
    // as the title too was the redundant part.
    var isTransferRow = t.reference_type === 'transfer'
    var transferFromName = isTransferRow ? (t.type === 'debit' ? txnUser.name : fullListCpName) : null
    var transferToName = isTransferRow ? (t.type === 'debit' ? fullListCpName : txnUser.name) : null
    // Older transfers had the recipient's name baked straight into the
    // stored description at send time ("Transfer: pc at gd → Amar Kumar") —
    // stripped back out here for display only (the DB value is untouched)
    // so the demoted description line doesn't just repeat the new title.
    var transferCleanDesc = t.description || ''
    if (isTransferRow) {
      var _prefixM = transferCleanDesc.match(/^Transfer from .+?: /) || transferCleanDesc.match(/^Transfer: /)
      if (_prefixM) transferCleanDesc = transferCleanDesc.slice(_prefixM[0].length)
      var _suffixName = t.type === 'debit' ? fullListCpName : txnUser.name
      if (_suffixName) {
        var _suffix = ' → ' + _suffixName
        if (transferCleanDesc.slice(-_suffix.length) === _suffix) transferCleanDesc = transferCleanDesc.slice(0, -_suffix.length)
      }
    }
    var expRowForTitle = isExpRow ? expenseRefs[t.reference_id] : null
    var expTypeNameForTitle = expRowForTitle ? (expRowForTitle.expense_types?.name || '') : ''
    var expSubTypeNameForTitle = expRowForTitle ? (expRowForTitle.expense_sub_types?.name || '') : ''
    var collRowForTitle = t.reference_type === 'collection' && t.reference_id ? collectionEventRefs[t.reference_id] : null
    var collTitleBits = collRowForTitle
      ? [collRowForTitle.function_date ? formatDate(collRowForTitle.function_date) : null, collRowForTitle.client_name, venueLabelWithCode(collRowForTitle.venue_name), collRowForTitle.location, collRowForTitle.session].filter(Boolean)
      : []
    function handleRowClick() {
      if (!rowIsClickable) return
      if (isExpRow) {
        if (onOpenExpense) onOpenExpense(t.reference_id)
        else openExpenseDetail(t.reference_id)
      } else if (t.reference_type === 'collection') {
        openCollectionDetail(t, 'collection')
      } else if (isEpc) {
        openCollectionDetail(t, 'epc')
      } else if (isPayRow) {
        openPaymentDetail(t)
      }
    }
    var rowBorderClass = isCancelled
      ? "border-gray-200 opacity-50"
      : (t.status === 'pending' ? "border-amber-300 bg-amber-50/30" : "border-gray-200")
    // A notification's deep link names the transfer it's about, not this
    // specific wallet_transactions row — the sender's debit and the
    // recipient's credit are two different rows sharing one reference_id,
    // so either side's own row matches and gets the same visual landing spot.
    var isDeepLinkTarget = t.reference_type === 'transfer' && deepLinkTransferId && t.reference_id === deepLinkTransferId
    return (
      <div key={t.id}
        ref={isDeepLinkTarget ? function (el) { if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' }) } : null}
        onClick={handleRowClick}
        className={"bg-white border rounded-xl px-3.5 py-3 " + (isDeepLinkTarget ? "border-indigo-400 ring-2 ring-indigo-200 bg-indigo-50/40" : rowBorderClass) + (rowIsClickable ? " cursor-pointer hover:border-indigo-300 hover:bg-indigo-50/30 transition-colors" : "")}>
        {/* justify-between was never doing the split — the left column is
            flex-1 and already pushes the figures right — so the row can simply
            gain a third child at the front. */}
        <div className="flex items-start gap-3">
          {inAdmin && REF_TYPE_MARKS[t.reference_type] && (
            /* The tile is what you scan down a long ledger; the chip beside the
               title is what you read once you have stopped. On a phone there is
               no room to say it twice. */
            <span aria-hidden="true"
              className={"shrink-0 w-10 h-10 rounded-xl inline-flex items-center justify-center " + REF_TYPE_MARKS[t.reference_type].tone}>
              <Icon name={REF_TYPE_MARKS[t.reference_type].icon} size={18} />
            </span>
          )}
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              {t.reference_type && (
                <span className={CHIP + (REF_TYPE_TONES[t.reference_type] || CHIP_NEUTRAL)}>
                  {REF_TYPE_LABELS[t.reference_type] || t.reference_type}
                </span>
              )}
              {isEpc && (
                <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded border bg-emerald-50 text-emerald-700 border-emerald-200">
                  Extra Plates
                </span>
              )}
              {isEpcCancel && (
                <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded border bg-rose-50 text-rose-700 border-rose-200">
                  EP Cancel
                </span>
              )}
              <p className={"text-[14px] font-bold text-slate-900 leading-snug " + (isCancelled ? "line-through" : "")}>
                {isTransferRow ? (
                  <>{transferFromName || '—'} <span className="text-slate-400 font-semibold">→</span> {transferToName || '—'}</>
                ) : isExpRow && expTypeNameForTitle ? (
                  <>{expTypeNameForTitle}{expSubTypeNameForTitle ? <span className="text-slate-400"> › {expSubTypeNameForTitle}</span> : null}</>
                ) : collTitleBits.length > 0 ? (
                  collTitleBits.join(' · ')
                ) : (t.description || '—')}
                {isEpc && ' · ' + epcHit.epc.extras_charged + ' extras'}
              </p>
              {t.reference_type === 'collection' && t.payment_mode && (
                <span className="text-[11.5px] font-bold uppercase px-2 py-1 rounded bg-emerald-100 text-emerald-700 border border-emerald-200">
                  {t.payment_mode}{t.bank_payment_type ? ' · ' + t.bank_payment_type : ''}
                </span>
              )}
              {t.status === 'pending' && (
                <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 bg-amber-100 text-amber-700 rounded">Pending</span>
              )}
              {isCancelled && (
                <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 bg-rose-100 text-rose-700 rounded">Cancelled</span>
              )}
              {/* The debit already happened and stays in the ledger for audit even
                  after the expense itself is deleted (see the showDeletedTxns filter
                  above) — without this it's indistinguishable from a live expense. */}
              {isDeletedExp && (
                <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 bg-slate-700 text-white rounded">Deleted</span>
              )}
              {(t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id && expenseRefs[t.reference_id] && expenseRefs[t.reference_id].status && (
                <span className={"text-[10px] font-bold uppercase px-1.5 py-0.5 rounded " + (EXP_STATUS_COLORS[expenseRefs[t.reference_id].status] || 'bg-gray-100 text-gray-600')}>
                  {EXP_STATUS_LABELS[expenseRefs[t.reference_id].status] || expenseRefs[t.reference_id].status}
                </span>
              )}
            </div>
            {/* Demoted description — whatever the title promoted in its
                place (From → To, the type › sub-type, or the function
                details) already carries the structured facts; this is just
                whatever free text came with it. */}
            {isTransferRow && <DescriptionNote text={transferCleanDesc} className="mt-1" />}
            {isExpRow && expTypeNameForTitle && <DescriptionNote text={t.description} className="mt-1" />}
            {collTitleBits.length > 0 && <DescriptionNote text={t.description} className="mt-1" />}
            {isCancelled && t.cancelled_reason && (
              <p className="text-[10px] text-rose-600 italic mt-0.5">Reason: {t.cancelled_reason}</p>
            )}
            {(t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id && expenseRefs[t.reference_id]
              && expenseRefs[t.reference_id].status === 'acknowledged' && expenseRefs[t.reference_id].acknowledged_by && (
              <p className="text-[11px] text-slate-500 mt-0.5">
                Acknowledged by <span className="font-semibold text-slate-700">{walletProfiles[expenseRefs[t.reference_id].acknowledged_by]?.name || '—'}</span>
                {expenseRefs[t.reference_id].acknowledged_at ? ' · ' + formatDate(expenseRefs[t.reference_id].acknowledged_at) : ''}
              </p>
            )}
            {isDeletedExp && expenseRefs[t.reference_id].deleted_by && (
              <p className="text-[11px] text-slate-500 mt-0.5">
                Deleted by <span className="font-semibold text-slate-700">{walletProfiles[expenseRefs[t.reference_id].deleted_by]?.name || '—'}</span>
                {expenseRefs[t.reference_id].deleted_at ? ' · ' + formatDate(expenseRefs[t.reference_id].deleted_at) : ''}
                {expenseRefs[t.reference_id].delete_reason ? ' — ' + expenseRefs[t.reference_id].delete_reason : ''}
              </p>
            )}
            {/* The whole reason this needs a fix — shown right here, not only
                after opening the detail modal, so the person it's for knows
                what to change without a second tap. */}
            {(t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id && expenseRefs[t.reference_id]
              && expenseRefs[t.reference_id].status === 'flagged' && expenseRefs[t.reference_id].flag_reason && (
              <p className="mt-1.5 flex items-start gap-1.5 text-[11.5px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                <Icon name="alert" size={13} className="shrink-0 mt-px" />
                <span className="min-w-0">
                  {expenseRefs[t.reference_id].flag_reason}
                  <span className="block font-medium text-amber-600 mt-0.5">
                    By {walletProfiles[expenseRefs[t.reference_id].reviewed_by]?.name || '—'}
                    {expenseRefs[t.reference_id].reviewed_at ? ' · ' + formatDate(expenseRefs[t.reference_id].reviewed_at) : ''}
                  </span>
                </span>
              </p>
            )}
            {/* Enrichment: expense/refund → type › sub-type · event · vendor · extra fields · (refund amount + date) · per-allocation breakdown */}
            {(t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id && expenseRefs[t.reference_id] && (function () {
              var e = expenseRefs[t.reference_id]
              var allocs = e.expense_allocations || []
              var parts = []
              var pairs = []
              var subFields = (e.expense_sub_types && e.expense_sub_types.extra_fields) || []
              var meta = e.metadata || {}
              var extraFieldValues = []
              subFields.forEach(function (f) {
                var val = meta[f.key]
                if (val == null || val === '') return
                var display = val
                if (f.type === 'lookup' && f.source) display = expLookupLabels[f.source + ':' + String(val)] || val
                pairs.push({ label: f.label || f.key, value: String(display) })
                extraFieldValues.push(String(display))
              })
              // The plain vendor_name column is a fallback shown to the same
              // value a sub-type "vendor" lookup field already surfaces — skip
              // it here when that's the case so the vendor name isn't repeated.
              if (e.vendor_name && extraFieldValues.indexOf(e.vendor_name) === -1) pairs.unshift({ label: 'Vendor', value: e.vendor_name })
              if (t.reference_type === 'expense_refund' && e.amount_paise) parts.push('orig ' + formatPoints(e.amount_paise) + ' on ' + formatDate(e.expense_date))
              var sourceReceipts = Array.isArray(e.receipt_paths) && e.receipt_paths.length > 0
                ? e.receipt_paths
                : (e.receipt_path ? [e.receipt_path] : [])
              return (
                <>
                  {/* One rhythm down the row. Five lines at four pixels apart,
                      every one of them grey and roughly the same size, is why
                      this read as a block rather than as facts — nothing told
                      the eye where one thing ended and the next began. */}
                  {/* typeName/subTypeName moved up to the title — only the
                      event-name chip still lives here. A colored pill, not
                      plain grey text, same as VendorLedger's equivalent --
                      which function this belongs to is an identifying fact,
                      not one more grey sentence to read through. */}
                  {e._event_name && (
                    <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="min-w-0 max-w-full inline-flex items-center gap-1.5 px-2.5 h-6 rounded-md bg-indigo-50 text-[10px] font-bold text-indigo-700" title={e._event_name}>
                        <Icon name="tag" size={11} className="shrink-0" />
                        <span className="truncate">{e._event_name}</span>
                      </span>
                    </p>
                  )}
                  {/* Each field as its own unit, not one sentence with middots
                      in it. Strung together, "Expense Details: Odc hk expense ·
                      Vendor Name: Venue rental" is a line you have to read
                      through to find the break in; stacked label over value,
                      with real space between the pairs, the breaks are where
                      the eye already is. */}
                  {pairs.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {pairs.map(function (pr, pi) {
                        return (
                          <span key={pi} className="inline-flex min-w-0 items-center gap-2.5 px-3 py-2 rounded-xl bg-slate-50 border border-slate-100">
                            <Icon name={glyphForLabel(pr.label)} size={15} className="shrink-0 text-slate-400" />
                            <span className="inline-flex min-w-0 flex-col gap-1">
                              <span className="text-[10px] font-bold uppercase tracking-[0.06em] text-slate-400 leading-none">{pr.label}</span>
                              <span className="text-[12.5px] font-semibold text-slate-800 leading-none truncate">{pr.value}</span>
                            </span>
                          </span>
                        )
                      })}
                    </div>
                  )}
                  {parts.length > 0 && <p className="mt-2 text-[11px] text-slate-500 leading-relaxed">{parts.join(' · ')}</p>}
                  {sourceReceipts.length > 0 && (
                    <div onClick={function (ev) { ev.stopPropagation() }}>
                      <LedgerSourceMedia paths={sourceReceipts} />
                    </div>
                  )}
                  {(allocs.length > 0 || (e.payment_credit_paise || 0) > 0) && !expandAllTxns && (
                    <button type="button" onClick={function (ev) { toggleTxnExpanded(t.id, ev) }}
                      // 12.5px against the 12px allocation rows it opens: the
                      // control that reveals a section should not be smaller
                      // than the section. At 10.5 it was the smallest thing on
                      // the card and read as a footnote.
                      className="mt-2 inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-indigo-600 hover:text-indigo-800">
                      <Icon name={isTxnExpanded(t.id) ? 'chevronDown' : 'chevronRight'} size={13} />
                      {isTxnExpanded(t.id) ? 'Hide allocation details' : 'Allocation details'}
                    </button>
                  )}
                  {/* Under a rule, and indented off it. The breakdown and the
                      footer below it were two grey lines of much the same size,
                      each led by a small grey glyph, so neither said what kind
                      of thing it was — one is a division of the amount, the
                      other is when it happened and who did it. The rule makes
                      the breakdown read as belonging to the expense above it
                      rather than as one more line in a grey stack. */}
                  {allocs.length > 0 && isTxnExpanded(t.id) && (function () {
                    // "Decor" on every line, when every line is Decor, is 48px
                    // a row spent repeating the one thing they have in common —
                    // and it was 48px the chain needed to finish spelling
                    // itself out. Said once at the head of the list instead,
                    // and only when they really do all share it; where the
                    // departments differ each line keeps its own.
                    var depts = []
                    allocs.forEach(function (a) {
                      var d = a.department || 'Unassigned'
                      if (depts.indexOf(d) === -1) depts.push(d)
                    })
                    var oneDept = depts.length === 1 ? depts[0] : null
                    return (
                    <div className="mt-2 pl-3 border-l-2 border-indigo-100 space-y-1">
                      {oneDept && (
                        <p className="text-[11px] font-bold uppercase tracking-[0.06em] text-slate-400">{oneDept}</p>
                      )}
                      {allocs.map(function (a, ai) {
                        var allocType = a.expense_types?.name || ''
                        var allocSubType = a.expense_sub_types?.name || ''
                        return (
                          /* One chain of narrowing — department, type,
                             sub-type — so it reads with chevrons throughout
                             rather than a middot for the first step and a
                             chevron for the second. The figure is the point of
                             the line, so it is the part that is not grey. */
                          /* The figures share a column. Trailing the label with
                             a dash put each one wherever its own label happened
                             to end, so four allocations made four different
                             margins and the amounts could not be compared down
                             the list — which is the only reason to print them
                             one under another. The label takes the room that is
                             left, the figure is pinned right, and tabular-nums
                             lines the digits up inside it. */
                          <p key={ai} className="flex items-center gap-2 sm:gap-3 text-[12px] leading-relaxed">
                            {/* The label sizes to its own text rather than
                                taking the whole row, so there is something left
                                for the leader to fill. It still shrinks and
                                truncates when the text is longer than the room.
                                The tag glyph went with the rule that replaced
                                it: a small grey icon at the head of a grey line
                                is exactly what the footer below already does. */}
                            {/* Measured: this panel sits inside the row's
                                description block, which on a phone leaves it
                                about 194px. "Decor › Food › Snacks" and its
                                figure want 189 — so it fits on one line, but
                                only once the leader is out of the way. That is
                                what was taking the room and forcing "Decor ›
                                F…". A run of dots exists to carry the eye
                                across a gap, and at this width there is no gap
                                to carry it across.

                                truncate stays as the last resort, for a chain
                                longer than this one. */}
                            <span className="min-w-0 flex-1 truncate sm:flex-none text-slate-500">
                              {oneDept ? (
                                <span className="font-semibold text-slate-700">
                                  {allocType ? allocType + (allocSubType ? ' › ' + allocSubType : '') : '—'}
                                </span>
                              ) : (
                                <>
                                  <span className="font-semibold text-slate-700">{a.department || 'Unassigned'}</span>
                                  {allocType ? ' › ' + allocType + (allocSubType ? ' › ' + allocSubType : '') : ''}
                                </>
                              )}
                            </span>
                            {/* The leader, drawn rather than bordered. A dotted
                                border only grows by growing its width, so a
                                bigger dot is also a thicker rule and the browser
                                decides the spacing; a repeated radial gradient
                                sets the dot and the gap independently. */}
                            <span aria-hidden="true" className="hidden sm:block flex-1 min-w-[1.5rem] self-center h-[2px]"
                              style={{
                                backgroundImage: 'radial-gradient(circle, rgb(203 213 225) 1px, transparent 1.1px)',
                                backgroundSize: '7px 2px',
                                backgroundRepeat: 'repeat-x',
                                backgroundPosition: 'center',
                              }} />
                            <span className="shrink-0 font-bold text-slate-800 tabular-nums" data-notranslate>{formatPoints(a.amount_paise)}</span>
                          </p>
                        )
                      })}
                    </div>
                    )
                  })()}
                  {/* Split-payment purchases put part of the bill on vendor
                      credit rather than debiting the wallet in full — the
                      wallet balance change above only ever reflects the cash
                      leg, so without this the remainder is invisible here. */}
                  {isTxnExpanded(t.id) && (e.payment_credit_paise || 0) > 0 && (
                    <div className="mt-2 pl-3 border-l-2 border-amber-100 space-y-1">
                      <p className="flex items-center justify-between gap-2 text-[12px]">
                        <span className="text-emerald-600">Paid now (cash)</span>
                        <span className="font-bold text-emerald-700 tabular-nums" data-notranslate>{formatPoints(e.payment_cash_paise || 0)}</span>
                      </p>
                      <p className="flex items-center justify-between gap-2 text-[12px]">
                        <span className="text-amber-600">On vendor credit</span>
                        <span className="font-bold text-amber-700 tabular-nums" data-notranslate>{formatPoints(e.payment_credit_paise)}</span>
                      </p>
                    </div>
                  )}
                </>
              )
            })()}
            {(function () {
              var d = new Date(t.created_at)
              var time = isNaN(d) ? '' : String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
              var ref = t.reference_type
                ? (REF_TYPE_LABELS[t.reference_type] || t.reference_type) + (t.reference_id ? ' #' + String(t.reference_id).slice(0, 8) : '')
                : ''
              var who = t.performed_by && walletProfiles[t.performed_by] ? walletProfiles[t.performed_by].name : ''
              // Date and time are one fact, so they are one item rather than two
              // separated as though they were unrelated.
              var when = formatDate(t.created_at) + (time ? ', ' + time : '')
              // A backdated transfer carries its own date, distinct from when it
              // was logged — same split as an expense's expense_date vs created_at.
              var backdated = transferRow && transferRow.transfer_date && transferRow.transfer_date !== String(t.created_at).slice(0, 10)
              var facts = [
                backdated ? { icon: 'calendar', text: 'For ' + formatDate(transferRow.transfer_date) } : null,
                { icon: backdated ? 'clock' : 'calendar', text: (backdated ? 'Logged ' : '') + when },
                ref ? { icon: 'receipt', text: ref } : null,
                who ? { icon: 'user', text: who, lead: 'by ' } : null,
              ].filter(Boolean)
              // A rule above, not just a wider gap: everything before this says
              // what the row is, and this says when it happened and who did it.
              // A gap alone left it looking like one more line of the same grey
              // material as the breakdown above — it is a footer, so it sits
              // below something. A glyph apiece and a rule between the three,
              // because three kinds of fact in one grey string separated by
              // middots is what made this row hard to read in the first place.
              return (
                <div className="mt-2.5 pt-2 border-t border-slate-100 flex flex-wrap items-center gap-y-1 text-[12px] font-semibold text-slate-500 leading-relaxed">
                  {facts.map(function (f, fi) {
                    return (
                      <span key={fi} className="inline-flex items-center whitespace-nowrap">
                        {fi > 0 && <span aria-hidden="true" className="mx-3 w-px h-3.5 bg-slate-200" />}
                        <Icon name={f.icon} size={13} className="shrink-0 mr-1.5 text-slate-400" />
                        {/* One span, not a bare "by " beside another element.
                            A text run on its own is an anonymous flex item, and
                            a flex item has its leading and trailing whitespace
                            trimmed — which is where the space in "by " went. */}
                        <span>
                          {f.lead}
                          {f.lead
                            ? <span className="font-bold text-slate-700">{f.text}</span>
                            : f.text}
                        </span>
                      </span>
                    )
                  })}
                </div>
              )
            })()}
            {t.received_at && (
              <p className="mt-1 flex items-center gap-1 text-[11px] font-semibold text-emerald-600">
                <Icon name="checkCircle" size={12} className="shrink-0" />
                Confirmed {formatDate(t.received_at)}
              </p>
            )}
            {/* wrap, because two players side by side on a phone each
                end up too narrow for the browser to draw a timeline
                in; stacked they each get the row. */}
            <div className="flex flex-wrap items-center gap-2 mt-1.5">
              {issuedUrl && (
                <ProofThumb url={issuedUrl} label="Sent" tone="bg-blue-600"
                  onOpen={function () { setEnlargedWalletImg(issuedUrl) }} />
              )}
              {receivedUrl && (
                <ProofThumb url={receivedUrl} label="Rcvd" tone="bg-emerald-600"
                  onOpen={function () { setEnlargedWalletImg(receivedUrl) }} />
              )}
            </div>
            {isPayRow && t.reference_id && paymentRefs[t.reference_id] && (
              <div onClick={function (ev) { ev.stopPropagation() }}>
                <PaymentProofThumbs meta={paymentRefs[t.reference_id].metadata} />
              </div>
            )}
          </div>
          <div className="text-right flex-shrink-0 ml-2">
            <p className={"text-[15px] font-bold tabular-nums " + (displayCredit ? "text-emerald-600" : "text-red-600")} data-notranslate>
              {displayCredit ? '+' : '−'}{formatPoints(displayAmountPaise)}
            </p>
            {/* A running balance is a figure someone reads, not a caption.
                At slate-400 it sat around 3:1 on the card and read as
                disabled beside the bold amount above it. */}
            <p className="text-[11.5px] text-slate-500 tabular-nums" data-notranslate>
              Balance: <span className="font-semibold text-slate-700">{formatPoints(t.balance_after_paise)}</span>
            </p>
            {hasZeroNetRefund && (
              <p className="text-[10px] font-semibold text-slate-400">Refunded, balance unchanged</p>
            )}
            {/* The finance check belongs under the figure it is a check on.
                Up in the title row it sat among the status chips, where
                "Mark checked" read as one more label describing the row rather
                than the one control on it that does something. */}
            {(function () {
              if (isCancelled) return null
              var chk = isExpRow ? (t.reference_id && expenseRefs[t.reference_id]) : t
              if (!chk) return null
              // Nothing is drawn for someone who cannot mark a row and is
              // looking at one nobody has marked — CheckedStamp returns null
              // there, and an empty wrapper would still spend its margin.
              var showSecondCheck2 = !isExpRow && (t.reference_type === 'transfer' || t.reference_type === 'vendor_payment') && (canMarkChecked2 || t.checked2_by)
              if ((!canMarkChecked && !chk.checked_by) && (!canMarkEntered && !chk.tally_entered_by) && !showSecondCheck2) return null
              return (
              /* The artwork, not the chip: a chip beside an amount reads as
                 one more label, and this is a verdict on the figure above it.
                 Unchecked it stays the small dashed prompt either way — a
                 160px empty circle asking to be pressed would be a lot of
                 furniture for an action most rows never take. */
              <div className="mt-2 flex items-center justify-end gap-2" onClick={function (ev) { ev.stopPropagation() }}>
                {isExpRow ? (
                  <>
                    <EnteredMark
                      entered={!!expenseRefs[t.reference_id].tally_entered_by}
                      enteredByName={expenseRefs[t.reference_id].tally_entered_by && walletProfiles[expenseRefs[t.reference_id].tally_entered_by] ? walletProfiles[expenseRefs[t.reference_id].tally_entered_by].name : null}
                      enteredAt={expenseRefs[t.reference_id].tally_entered_at}
                      canToggle={canMarkEntered}
                      canUnenter={expenseRefs[t.reference_id].tally_entered_by === profile.id || isAdmin || isAuditor}
                      busy={enteringExpId === t.reference_id}
                      onToggle={function (ev) { ev.stopPropagation(); toggleExpenseEntered(t.reference_id) }}
                    />
                    <CheckedStamp
                      variant="stamp"
                      checked={!!expenseRefs[t.reference_id].checked_by}
                      checkerName={expenseRefs[t.reference_id].checked_by && walletProfiles[expenseRefs[t.reference_id].checked_by] ? walletProfiles[expenseRefs[t.reference_id].checked_by].name : null}
                      checkedAt={expenseRefs[t.reference_id].checked_at}
                      canToggle={canMarkChecked}
                      canUncheck={expenseRefs[t.reference_id].checked_by === profile.id || isAdmin || isAuditor}
                      busy={checkingExpId === t.reference_id}
                      onToggle={function (ev) { ev.stopPropagation(); toggleExpenseCheck(t.reference_id) }}
                    />
                  </>
                ) : (
                  <>
                    <EnteredMark
                      entered={!!t.tally_entered_by}
                      enteredByName={t.tally_entered_by && walletProfiles[t.tally_entered_by] ? walletProfiles[t.tally_entered_by].name : null}
                      enteredAt={t.tally_entered_at}
                      canToggle={canMarkEntered}
                      canUnenter={t.tally_entered_by === profile.id || isAdmin || isAuditor}
                      busy={enteringTxnId === t.id}
                      onToggle={function (ev) { ev.stopPropagation(); toggleWalletEntered(t) }}
                    />
                    <CheckedStamp
                      variant="stamp"
                      checked={!!t.checked_by}
                      checkerName={t.checked_by && walletProfiles[t.checked_by] ? walletProfiles[t.checked_by].name : null}
                      checkedAt={t.checked_at}
                      canToggle={canMarkChecked}
                      canUncheck={t.checked_by === profile.id || isAdmin || isAuditor}
                      busy={checkingTxnId === t.id}
                      onToggle={function (ev) { ev.stopPropagation(); toggleWalletCheck(t) }}
                    />
                    {showSecondCheck2 && (
                      <CheckedStamp
                        tone="violet"
                        label={t.checked2_by ? 'Checked 2' : '2nd check'}
                        checked={!!t.checked2_by}
                        checkerName={t.checked2_by && walletProfiles[t.checked2_by] ? walletProfiles[t.checked2_by].name : null}
                        checkedAt={t.checked2_at}
                        canToggle={canMarkChecked2}
                        canUncheck={t.checked2_by === profile.id || isAdmin || isAuditor}
                        busy={checking2TxnId === t.id}
                        onToggle={function (ev) { ev.stopPropagation(); toggleWalletCheck2(t) }}
                      />
                    )}
                  </>
                )}
              </div>
              )
            })()}
            {canConfirm && (
              <button onClick={function (ev) { ev.stopPropagation(); setReceiveModal(t); setReceiveImage(null) }}
                className="mt-1.5 px-2 py-1 text-[10px] font-bold text-amber-700 bg-amber-100 border border-amber-300 rounded hover:bg-amber-200 transition-colors">
                📷 Confirm Received
              </button>
            )}
            {t.reference_type === 'collection' && t.receipt_no && (
              <button onClick={function (ev) { ev.stopPropagation(); printReceipt(t) }}
                className="mt-1.5 ml-1 px-2 py-1 text-[10px] font-bold text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 transition-colors">
                🖨 #{t.receipt_no}
              </button>
            )}
            {(collCancellable || epcCancellable) && (
              <button onClick={function (ev) { ev.stopPropagation(); openCancel(t, collCancellable ? 'collection' : 'epc') }}
                className="mt-1.5 ml-1 px-2 py-1 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded hover:bg-red-100 transition-colors">
                🚫 Cancel
              </button>
            )}
            {oiCancellable && (
              <button onClick={function (ev) { ev.stopPropagation(); openCancel(t, 'other_income') }}
                className="mt-1.5 ml-1 px-2 py-1 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded hover:bg-red-100 transition-colors">
                🚫 Cancel
              </button>
            )}
            {restroCancellable && (
              <button onClick={function (ev) { ev.stopPropagation(); openCancel(t, 'restro') }}
                className="mt-1.5 ml-1 px-2 py-1 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded hover:bg-red-100 transition-colors">
                🚫 Cancel
              </button>
            )}
            {transferCancellable && (
              <button onClick={function (ev) { ev.stopPropagation(); openCancel(Object.assign({}, t, { _cpName: fullListCpName }), 'transfer') }}
                className="mt-1.5 ml-1 px-2 py-1 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded hover:bg-red-100 transition-colors">
                🚫 Cancel
              </button>
            )}
            {/* Drops a "Wallet Matched" checkpoint right after this specific
                row instead of always at the top (see markBalancedUpToHere) —
                only meaningful while the list is actually time-ordered, so
                hidden under the Amount sort, where "next" isn't chronological. */}
            {canMarkMatched && txnSort !== 'amount' && (
              <button onClick={function (ev) { ev.stopPropagation(); markBalancedUpToHere(t) }} disabled={markerBusy}
                title="Mark wallet as matched up to this entry"
                className="mt-1.5 ml-1 px-2 py-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded hover:bg-emerald-100 disabled:opacity-60 transition-colors">
                ✅ Balanced here
              </button>
            )}
          </div>
        </div>
      </div>
    )
    }

    // Four readings of one period. Both layouts print them, so they are worked
    // out once rather than inside whichever happens to be rendering.
    var stats = (function () {
      // A pending credit's created_at is when it was REQUESTED, not when the
      // balance actually moved -- confirm_wallet_receive updates the same
      // row's balance_after_paise at confirm time (received_at), potentially
      // days later, without touching created_at. Sorting by bare created_at
      // put a just-confirmed transfer back among rows from weeks earlier,
      // so "closing" picked up whichever row has the latest created_at --
      // not actually the latest real balance movement -- understating the
      // true current balance by exactly the pending amount until something
      // with a later created_at came along.
      var chrono = walletTxns.slice().sort(function (a, b) {
        return new Date(a.received_at || a.created_at).getTime() - new Date(b.received_at || b.created_at).getTime()
      })
      var cr = 0, db = 0
      chrono.forEach(function (t) {
        // A 'pending' credit (issue_money, unconfirmed) has not touched the
        // balance yet -- confirm_wallet_receive is what actually applies it.
        // Counting it here overstates Total Credits by exactly the
        // outstanding amount even though the real balance hasn't moved.
        if (t.status === 'pending') return
        if (t.type === 'credit') cr += (t.amount_paise || 0)
        else db += (t.amount_paise || 0)
      })
      var oldest = chrono[0]
      var newest = chrono[chrono.length - 1]
      return {
        credits: cr,
        debits: db,
        opening: oldest ? ((oldest.balance_after_paise || 0) - (oldest.type === 'credit' ? (oldest.amount_paise || 0) : -(oldest.amount_paise || 0))) : 0,
        closing: newest ? (newest.balance_after_paise || 0) : 0,
      }
    })()

    var sortedTxns = (function () {
      // The debit already happened, so a deleted expense's transaction stays
      // in the ledger for audit rather than being removed — just hidden from
      // the everyday view unless asked for.
      var visible = walletTxns.filter(function (t) {
        if (showDeletedTxns) return true
        var isExpRow = (t.reference_type === 'expense' || t.reference_type === 'expense_refund') && t.reference_id
        var xp = isExpRow ? expenseRefs[t.reference_id] : null
        return !(xp && xp.deleted_at)
      })
      var rows = mergeExpenseWalletRows(visible)
      // Marker checkpoints merge in here, after the expense-row grouping
      // above (they're never expense rows so mergeExpenseWalletRows would
      // just pass them straight through anyway) — kept always visible below
      // regardless of the Type filter (which is really a server-side
      // reference_type filter on the walletTxns query and never touches this
      // separate table) or the search box, since they're orientation
      // context, not something that should vanish when you filter down.
      rows = rows.concat(walletMarkers.map(function (m) {
        return { _isMarker: true, id: m.id, created_by: m.created_by, created_at: m.created_at, _sortAt: m.created_at, amount_paise: 0, type: 'credit' }
      }))
      rows = rows.filter(matchesTxnSearch)
      if (txnSort === 'oldest') {
        return rows.sort(function (a, b) { return new Date(a._sortAt || a.received_at || a.created_at) - new Date(b._sortAt || b.received_at || b.created_at) })
      }
      if (txnSort === 'amount') {
        return rows.sort(function (a, b) { return (b.amount_paise || 0) - (a.amount_paise || 0) })
      }
      return rows.sort(function (a, b) { return new Date(b._sortAt || b.received_at || b.created_at) - new Date(a._sortAt || a.received_at || a.created_at) })
    })()

    var txnTotalPages = Math.max(1, Math.ceil(sortedTxns.length / txnPageSize))
    // Clamp rather than reset: a filter that shortens the list should leave
    // you near where you were, not at the top of page one.
    var txnPageNow = Math.min(txnPage, txnTotalPages - 1)
    var pagedTxns = sortedTxns.slice(txnPageNow * txnPageSize, (txnPageNow + 1) * txnPageSize)
    var txnFirstShown = sortedTxns.length === 0 ? 0 : txnPageNow * txnPageSize + 1
    var txnLastShown = Math.min((txnPageNow + 1) * txnPageSize, sortedTxns.length)

    // 1 … 4 5 6 … 20, never twenty buttons.
    var txnPageButtons = []
    for (var tpb = 0; tpb < txnTotalPages; tpb++) {
      if (tpb === 0 || tpb === txnTotalPages - 1 || (tpb >= txnPageNow - 1 && tpb <= txnPageNow + 1)) txnPageButtons.push(tpb)
      else if (txnPageButtons[txnPageButtons.length - 1] !== '…') txnPageButtons.push('…')
    }

    // Pressing Next at the foot of twenty-five rows otherwise leaves you at
    // the foot of the next twenty-five, reading upwards from the end of
    // something you never saw the start of.
    function goTxnPage(n) {
      setTxnPage(n)
      scrollToTopOf(txnListRef.current)
    }

    function renderTxnPager() {
      if (sortedTxns.length === 0) return null
      return (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 border-t border-slate-200">
          <p className="text-[12px] font-semibold text-slate-500" data-notranslate>
            Showing {txnFirstShown}–{txnLastShown} of {sortedTxns.length}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {txnTotalPages > 1 && (
              <div className="flex items-center gap-1">
                <button type="button" disabled={txnPageNow === 0} onClick={function () { goTxnPage(txnPageNow - 1) }}
                  aria-label="Previous page"
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:bg-slate-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} className="rotate-180" />
                </button>
                {txnPageButtons.map(function (b, i) {
                  if (b === '…') return <span key={'g' + i} className="px-1 text-[12px] font-bold text-slate-300">…</span>
                  return (
                    <button key={b} type="button" onClick={function () { goTxnPage(b) }}
                      className={'min-w-8 h-8 px-2 rounded-lg text-[12px] font-bold tabular-nums transition-colors ' +
                        (b === txnPageNow ? 'bg-indigo-600 text-white' : 'border border-slate-300 bg-white text-slate-600 hover:bg-slate-100')}
                      data-notranslate>{b + 1}</button>
                  )
                })}
                <button type="button" disabled={txnPageNow >= txnTotalPages - 1} onClick={function () { goTxnPage(txnPageNow + 1) }}
                  aria-label="Next page"
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-500 hover:bg-slate-100 disabled:opacity-30 transition-colors">
                  <Icon name="chevronRight" size={14} />
                </button>
              </div>
            )}
            <SmartSelect value={txnPageSize}
              onChange={function (e) { setTxnPageSize(Number(e.target.value)); setTxnPage(0); scrollToTopOf(txnListRef.current) }}
              aria-label="Rows per page"
              style={{ fontSize: '13px' }}
              className="h-8 px-2 rounded-lg border border-slate-300 bg-white text-[12px] font-bold text-slate-700 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20">
              {TXN_PAGE_SIZES.map(function (n) { return <option key={n} value={n}>{n} / page</option> })}
            </SmartSelect>
          </div>
        </div>
      )
    }

    function resetTxnFilters() {
      setTxnFrom(''); setTxnTo(''); setTxnRefType(''); setTxnSearch('')
      openWalletTxns(null, '', '', '')
    }

    // ── The desktop ledger ──────────────────────────────────────────────
    // Four bands down the page, each one a card: who this is, what the period
    // came to, what is being asked of it, and the answer. On a phone the same
    // material is a single column of sections, because a card inside a 540px
    // column is a box around the whole screen.
    function renderTxnsDesktop() {
      var bal = selectedWallet.balance_paise || 0
      return (
        <div className="space-y-4">
          <WalletBackdrop inAdmin={inAdmin} />

          <button type="button" onClick={goBack}
            className="inline-flex items-center gap-1.5 h-8 -ml-1 px-2 rounded-lg text-[13px] font-bold text-indigo-600 hover:bg-indigo-50 transition-colors">
            <Icon name="arrowLeft" size={15} />
            {(isAdmin || isAuditor) ? 'Back to Wallets' : 'Back'}
          </button>

          {/* Who. The balance sits on the same line as the name rather than
              under it: it is the headline fact about this person, not a
              footnote to their email address. */}
          <div className="flex items-center gap-4 bg-white border border-slate-200 rounded-2xl px-5 py-4">
            <span className={"shrink-0 w-12 h-12 rounded-full inline-flex items-center justify-center text-[17px] font-bold " + avatarTint(txnUser.name)}>
              {(txnUser.name || '?').charAt(0).toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-3 flex-wrap">
                <h2 className="font-display text-[18px] font-bold text-slate-900 leading-tight truncate">{txnUser.name || '—'}</h2>
                <span className={"inline-flex px-2.5 py-1 rounded-full text-[13px] font-bold tabular-nums " +
                  (bal < 0 ? "bg-red-100 text-red-700" : bal === 0 ? "bg-slate-100 text-slate-500" : "bg-emerald-100 text-emerald-700")}
                  data-notranslate>{formatPoints(bal)}</span>
              </div>
              <p className="mt-0.5 text-[12px] text-slate-500 truncate">{txnUser.email || '—'}</p>
            </div>
            {/* Both of these do the same harmless thing, so they look the same.
                Green and red on a pair of downloads read as a verdict on the
                file — one safe, one dangerous — when the only thing that
                differs is the format, which the word already says. */}
            {(walletTxns.length > 0 || canMarkMatched) && (
              <div className="shrink-0 flex items-center gap-2 flex-wrap justify-end">
                {canMarkMatched && (
                  <button type="button" onClick={function () { addWalletMatchedMarker() }} disabled={markerBusy}
                    className="inline-flex items-center gap-2 h-10 px-3.5 rounded-xl text-[13px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 active:scale-[0.98] disabled:opacity-60 transition-all">
                    <Icon name={markerBusy ? 'refresh' : 'checkCircle'} size={15} />
                    {markerBusy ? 'Marking…' : 'Wallet Matched'}
                  </button>
                )}
                {walletTxns.length > 0 && (
                  <>
                    <button type="button" onClick={exportWalletCSV}
                      className="inline-flex items-center gap-2 h-10 px-3.5 rounded-xl text-[13px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 hover:text-slate-900 active:scale-[0.98] disabled:opacity-60 transition-all">
                      <Icon name="download" size={15} className="text-slate-400" />
                      Download CSV
                    </button>
                    <button type="button" onClick={exportWalletPDF} disabled={pdfBusy}
                      className="inline-flex items-center gap-2 h-10 px-3.5 rounded-xl text-[13px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 hover:text-slate-900 active:scale-[0.98] disabled:opacity-60 transition-all">
                      <Icon name={pdfBusy ? 'refresh' : 'fileText'} size={15} className="text-slate-400" />
                      {pdfBusy ? 'Generating…' : 'Download PDF'}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Confirm/Reject/Cancel on a transfer — this desktop view used to
              have no way to do any of these at all. renderTxnsDesktop() is a
              separate render path from the mobile branch below (inAdmin
              short-circuits straight to it, line ~4492), so this section only
              ever existed there — a desktop user could see a pending transfer
              exists (the Receive tile's badge) but never act on it. */}
          {/* Shown for whichever wallet is selected, not just the viewer's own
              -- an admin/auditor browsing into someone else's wallet needs to
              SEE their pending transfers too. "Confirm" (confirm_transfer_
              receive) only succeeds for the real recipient server-side, so
              it's hidden rather than left to fail when this isn't the
              viewer's own wallet; Reject stays available via canCancelTransfer,
              which already covers the admin-override case. */}
          {selectedWallet && pendingIncoming.length > 0 && (
            <div className="space-y-2">
              <p className="text-[10px] font-bold text-amber-600 uppercase tracking-wider">Incoming Transfers</p>
              {pendingIncoming.map(function (t) {
                var imgUrl = getReceiptUrl(t.sender_image_path)
                return (
                  <div key={t.id} className="bg-amber-50/50 border border-amber-300 rounded-lg p-3">
                    <div className="flex items-start justify-between">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold text-gray-900">{t._fromName} sent you {formatPoints(t.amount_paise)}</p>
                        <p className="text-xs text-gray-500 mt-0.5">{t.description || '—'} · {formatDate(t.created_at)}</p>
                        {imgUrl && (
                          <span className="block mt-1.5">
                            <ProofThumb url={imgUrl} label="Sent" tone="bg-blue-600"
                              onOpen={function () { setEnlargedWalletImg(imgUrl) }} />
                          </span>
                        )}
                      </div>
                      <div className="flex flex-col gap-1.5 flex-shrink-0 ml-2">
                        {selectedWallet.user_id === profile.id && (
                          <button onClick={function () { setTransferConfirmModal(t); setTransferConfirmImage(null); transferConfirmRec.cancel() }}
                            className="px-3 py-1.5 text-[10px] font-bold text-amber-700 bg-amber-100 border border-amber-300 rounded-lg hover:bg-amber-200 transition-colors">
                            📷 Confirm
                          </button>
                        )}
                        {canCancelTransfer && (
                          <button onClick={function () { openCancel({ reference_id: t.id, amount_paise: t.amount_paise, description: t.description, _cpName: t._fromName, _pending: true }, 'transfer') }}
                            className="px-3 py-1.5 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 transition-colors">
                            🚫 Reject
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {/* Admin-issued points sitting pending (Wallet > Issue) never went
              through wallet_transfers at all (that table is peer-to-peer
              only, reference_type stays null until confirmed) -- so the
              Receive tile's badge counted it (pendingIncoming.length +
              pendingIssues.length) but this screen had nowhere to actually
              act on it except scrolling the full transaction history for an
              amber row. Same box as Incoming Transfers, same confirm action
              (confirm_wallet_receive via setReceiveModal, generic over any
              pending credit, not just transfer-sourced ones) the plain list
              row already offers. Confirm is hidden unless this is the
              viewer's own wallet -- confirm_wallet_receive requires
              auth.uid()'s own wallet, so an admin browsing someone else's
              can see the pending issue but can't confirm receipt for them. */}
          {selectedWallet && pendingIssues.length > 0 && (
            <div className="space-y-2">
              <p className="text-[10px] font-bold text-amber-600 uppercase tracking-wider">Pending Issues</p>
              {pendingIssues.map(function (t) {
                var imgUrl = getReceiptUrl(t.issued_image_path)
                return (
                  <div key={t.id} className="bg-amber-50/50 border border-amber-300 rounded-lg p-3">
                    <div className="flex items-start justify-between">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold text-gray-900">{walletProfiles[t.performed_by]?.name || '—'} issued you {formatPoints(t.amount_paise)}</p>
                        <p className="text-xs text-gray-500 mt-0.5">{t.description || '—'} · {formatDate(t.created_at)}</p>
                        {imgUrl && (
                          <span className="block mt-1.5">
                            <ProofThumb url={imgUrl} label="Issued" tone="bg-indigo-600"
                              onOpen={function () { setEnlargedWalletImg(imgUrl) }} />
                          </span>
                        )}
                      </div>
                      {selectedWallet.user_id === profile.id && (
                        <button onClick={function () { setReceiveModal(t); setReceiveImage(null) }}
                          className="px-3 py-1.5 text-[10px] font-bold text-amber-700 bg-amber-100 border border-amber-300 rounded-lg hover:bg-amber-200 transition-colors flex-shrink-0 ml-2">
                          📷 Confirm
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {/* Cancel stays available on someone else's wallet via
              canCancelTransfer (admin override, same permission
              cancel_transfer itself requires server-side for a non-sender
              caller) -- only the plain "no gate at all" case (the sender
              cancelling their own still-pending transfer) needs the explicit
              own-wallet check added here. */}
          {selectedWallet && pendingOutgoing.length > 0 && (
            <div className="space-y-2">
              <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Outgoing Transfers (Pending)</p>
              {pendingOutgoing.map(function (t) {
                var imgUrl = getReceiptUrl(t.sender_image_path)
                return (
                  <div key={t.id} className="bg-white border border-gray-200 rounded-lg p-3">
                    <div className="flex items-start justify-between">
                      <div className="flex-1 min-w-0">
                        <p className="text-[14px] font-bold text-slate-900 leading-snug">Sent {formatPoints(t.amount_paise)} to {t._toName}</p>
                        <p className="text-xs text-gray-400 mt-0.5">{t.description || '—'} · {formatDate(t.created_at)}</p>
                        {imgUrl && (
                          <span className="block mt-1.5">
                            <ProofThumb url={imgUrl} label="Sent" tone="bg-blue-600"
                              onOpen={function () { setEnlargedWalletImg(imgUrl) }} />
                          </span>
                        )}
                      </div>
                      {(selectedWallet.user_id === profile.id || canCancelTransfer) && (
                        <button onClick={function () { cancelTransfer(t) }}
                          className="px-3 py-1.5 text-[10px] font-bold text-red-500 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 transition-colors flex-shrink-0 ml-2">
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {/* What it came to. */}
          {walletTxns.length > 0 && (
            <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
              <StatTile icon="wallet" tone="bg-indigo-50 text-indigo-600" label="Opening Balance"
                value={formatPoints(stats.opening)}
                valueClass={stats.opening < 0 ? 'text-red-600' : 'text-slate-900'} />
              <StatTile icon="chevronUp" tone="bg-emerald-50 text-emerald-600" label="Total Credits"
                value={'+' + formatPoints(stats.credits)} valueClass="text-emerald-600" />
              <StatTile icon="chevronDown" tone="bg-red-50 text-red-600" label="Total Debits"
                value={'-' + formatPoints(stats.debits)} valueClass="text-red-600" />
              <StatTile icon="box" tone="bg-violet-50 text-violet-600" label="Closing Balance"
                value={formatPoints(stats.closing)}
                valueClass={stats.closing < 0 ? 'text-red-600' : 'text-slate-900'} />
            </div>
          )}
          {/* These four always total the whole loaded period -- search only
              narrows which rows the list below shows, so a search leaves
              these unchanged on purpose (same reason a hidden deleted
              expense still counts: the money already moved either way).
              Said here explicitly so that gap reads as "search doesn't
              affect totals" instead of "the totals are wrong". */}
          {txnSearch.trim() && walletTxns.length > 0 && (
            <p className="text-[11px] text-slate-400 -mt-1">Totals above are for the whole period shown — "{txnSearch.trim()}" only filters the list below.</p>
          )}

          {/* What is being asked of it. Apply re-runs the read; the controls
              already apply themselves the moment they change, so it is there
              for the case where nothing changed and you want it again. Reset
              is the only one that does something no control can. */}
          <div className="bg-white border border-slate-200 rounded-2xl px-5 py-4">
            <div className="flex flex-wrap items-end gap-4">
              <div className="min-w-[300px] flex-[2]">
                <label className="block text-[11px] font-semibold text-slate-500 mb-1.5">Time Period</label>
                <div className="flex items-center gap-2">
                  <span aria-hidden="true" className="shrink-0 w-10 h-11 inline-flex items-center justify-center rounded-xl bg-slate-50 border border-slate-200 text-slate-400">
                    <Icon name="calendar" size={16} />
                  </span>
                  <div className="flex-1 min-w-0">
                    <EventDatePicker value={txnFrom} placeholder="From date" collapsible includePast plain
                      onChange={function (v) { setTxnFrom(v); openWalletTxns(null, v, null) }} />
                  </div>
                  <span aria-hidden="true" className="shrink-0 text-slate-500"><Icon name="arrowRight" size={16} strokeWidth={2.6} /></span>
                  <div className="flex-1 min-w-0">
                    <EventDatePicker value={txnTo} placeholder="To date" collapsible includePast plain
                      onChange={function (v) { setTxnTo(v); openWalletTxns(null, null, v) }} />
                  </div>
                </div>
              </div>

              <div className="min-w-[200px] flex-1">
                <label htmlFor="txn-type" className="block text-[11px] font-semibold text-slate-500 mb-1.5">Type</label>
                <div className="relative">
                  <SmartSelect id="txn-type" value={txnRefType}
                    onChange={function (e) { setTxnRefType(e.target.value); openWalletTxns(null, null, null, e.target.value) }}
                    className="appearance-none w-full h-11 pl-3.5 pr-9 bg-white border border-slate-200 rounded-xl text-[13px] text-slate-900 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow">
                    <option value="">All Types</option>
                    <option value="expense">Expenses</option>
                    <option value="expense_refund">Refunds</option>
                    <option value="collection">Collections</option>
                    <option value="transfer">Transfers</option>
                    <option value="issued">Issued (admin)</option>
                    <option value="deducted">Deducted (admin)</option>
                    <option value="opening">Opening</option>
                  </SmartSelect>
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none">
                    <Icon name="chevronDown" size={15} />
                  </span>
                </div>
              </div>

              {/* No Apply. Every control here reads the moment it changes, so a
                  button promising to apply them was describing work that was
                  already done. Reset stays because clearing all three at once
                  is the one thing none of them can do on its own. */}
              <div className="min-w-[240px] flex-1">
                <label htmlFor="txn-search" className="block text-[11px] font-semibold text-slate-500 mb-1.5">Search</label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none">
                    <Icon name="search" size={15} />
                  </span>
                  <input id="txn-search" type="text" value={txnSearch}
                    onChange={function (e) { setTxnSearch(e.target.value); setTxnPage(0) }}
                    placeholder="Expense type, description or amount"
                    className="w-full h-11 pl-9 pr-9 bg-white border border-slate-200 rounded-xl text-[13px] text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow" />
                  {txnSearch && (
                    <button type="button" aria-label="Clear search" onClick={function () { setTxnSearch(''); setTxnPage(0) }}
                      className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 inline-flex items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-600">
                      <Icon name="close" size={13} />
                    </button>
                  )}
                </div>
              </div>

              {(txnFrom || txnTo || txnRefType || txnSearch) && (
                <button type="button" onClick={resetTxnFilters}
                  className="shrink-0 h-11 px-4 inline-flex items-center gap-1.5 rounded-xl text-[13px] font-bold text-slate-600 bg-slate-100 hover:bg-slate-200 transition-colors">
                  <Icon name="close" size={14} />
                  Reset
                </button>
              )}
            </div>
          </div>

          {/* The answer. */}
          <div className="bg-white border border-slate-200 rounded-2xl">
            <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-200">
              <div className="min-w-0">
                <h3 className="font-display text-[15px] font-bold text-slate-900">
                  Transactions <span data-notranslate>({sortedTxns.length})</span>
                </h3>
                <p className="mt-0.5 text-[12px] text-slate-500">Showing all wallet transactions for the selected period</p>
              </div>
              {walletTxns.length > 1 && (
                /* The real control, invisible and exactly over the text it
                   describes, so the whole thing is the tap target and the
                   native picker still opens — the same trick the wallet
                   list's sort uses. */
                <span className="relative shrink-0 inline-flex items-center gap-1.5 h-9 px-3 rounded-xl border border-slate-200 text-[13px] text-slate-500">
                  Sort by:
                  <span className="font-bold text-slate-900" data-notranslate>{TXN_SORTS[txnSort]}</span>
                  <Icon name="chevronDown" size={14} className="text-slate-400" />
                  <SmartSelect value={txnSort} onChange={function (e) { setTxnSort(e.target.value); setTxnPage(0) }}
                    aria-label="Sort transactions"
                    className="absolute inset-0 w-full h-full opacity-0 cursor-pointer">
                    <option value="latest">Latest</option>
                    <option value="oldest">Oldest</option>
                    <option value="amount">Highest amount</option>
                  </SmartSelect>
                </span>
              )}
            </div>
            {walletTxns.length > 0 && (
              <div className="flex flex-wrap items-center gap-4 px-5 py-2.5 border-b border-slate-100">
                <label className="flex items-center gap-2 text-[12.5px] text-slate-600 cursor-pointer">
                  <input type="checkbox" checked={showDeletedTxns}
                    onChange={function (e) { setShowDeletedTxns(e.target.checked); setTxnPage(0) }}
                    className="w-4 h-4 accent-indigo-600" />
                  Show deleted expenses
                </label>
                <label className="flex items-center gap-2 text-[12.5px] text-slate-600 cursor-pointer">
                  <input type="checkbox" checked={expandAllTxns}
                    onChange={function (e) { setExpandAllTxns(e.target.checked) }}
                    className="w-4 h-4 accent-indigo-600" />
                  Expand all allocation details
                </label>
              </div>
            )}
            {sortedTxns.length === 0 ? (
              <p className="px-5 py-14 text-center text-[13px] font-medium text-slate-400">
                {/* The view opens on the click now, so it can be here before the
                    rows are. Saying nothing would read as an empty wallet. */}
                {txnsLoading ? 'Loading transactions…'
                  : walletTxns.length === 0 ? 'No transactions yet'
                  : txnSearch.trim() ? 'No transactions match "' + txnSearch.trim() + '"'
                  : 'No transactions match — try "Show deleted expenses"'}
              </p>
            ) : (
              <>
                {/* scroll-mt clears the sticky header the rows slide under, so
                    Next lands on the first row rather than just above it. */}
                <div ref={txnListRef} className="p-3 space-y-2 scroll-mt-24">{pagedTxns.map(function (t) { return t._isMarker ? renderMarkerRow(t) : renderTxnRow(t) })}</div>
                {renderTxnPager()}
              </>
            )}
          </div>

          {/* The same eleven the phone branch mounts. Two were missing here and
              one was a name I had invented, which is why the page came up
              blank: an undefined call in the render path takes the whole tree
              with it, and a build does not see it because it is only a
              reference until something runs. */}
          {renderIssueModal()}
          {renderReceiveModal()}
          {renderCollectModal()}
          {renderTentativeModal()}
          {renderTransferModal()}
          {renderTransferConfirmModal()}
          {renderCancelModal()}
          {renderCollectionDetailModal()}
          {renderPaymentDetailModal()}
          {renderExpenseDetailModal()}
          {renderGVModal()}
          {renderEnlargedImg()}
        </div>
      )
    }

    if (inAdmin) return renderTxnsDesktop()

    return (
      <div className="space-y-4">
        <WalletBackdrop inAdmin={inAdmin} />
        <div className="space-y-3">
          {/* Only where nothing else offers a way back. This calls backNav's
             goBack — the very same handler the phone shell's ← pops — so on a
             phone it was the same button twice, one under the other. The admin
             shell has a breadcrumb and no arrow, so there it is the only route
             out and has to stay. */}
          {inAdmin && (
            <button type="button" onClick={goBack}
              className="inline-flex items-center gap-1.5 h-8 -ml-1 px-2 rounded-lg text-[13px] font-bold text-indigo-600 hover:bg-indigo-50 transition-colors">
              <Icon name="arrowLeft" size={15} />
              {(isAdmin || isAuditor) ? 'Back to Wallets' : 'Back'}
            </button>
          )}

          <div className="flex items-start gap-3">
            <span className={"shrink-0 w-12 h-12 rounded-full inline-flex items-center justify-center text-[17px] font-bold " + avatarTint(txnUser.name)}>
              {(txnUser.name || '?').charAt(0).toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="font-display text-[19px] font-bold text-slate-900 leading-snug truncate">{txnUser.name || '—'}</h2>
              <p className="text-[12px] text-slate-500 truncate">{txnUser.email || '—'}</p>
              <span className={"inline-flex mt-1.5 px-2.5 py-1 rounded-full text-[13px] font-bold tabular-nums " +
                ((selectedWallet.balance_paise || 0) < 0 ? "bg-red-100 text-red-700"
                  : (selectedWallet.balance_paise || 0) === 0 ? "bg-slate-100 text-slate-500"
                  : "bg-emerald-100 text-emerald-700")}
                data-notranslate>{formatPoints(selectedWallet.balance_paise)}</span>
            </div>

            {(walletTxns.length > 0 || canMarkMatched) && (
              <div className="shrink-0 flex gap-2 flex-wrap justify-end">
                {canMarkMatched && (
                  <button type="button" onClick={function () { addWalletMatchedMarker() }} disabled={markerBusy} title="Mark wallet as matched"
                    className="inline-flex items-center gap-1.5 h-9 px-2.5 sm:px-3 rounded-xl text-[12px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 active:scale-[0.98] disabled:opacity-60 transition-all">
                    <Icon name={markerBusy ? 'refresh' : 'checkCircle'} size={14} />
                    <span className="hidden sm:inline">{markerBusy ? 'Marking…' : 'Wallet Matched'}</span>
                  </button>
                )}
                {walletTxns.length > 0 && (
                  <>
                    <button type="button" onClick={exportWalletCSV} title="Export CSV"
                      className="inline-flex items-center gap-1.5 h-9 px-2.5 sm:px-3 rounded-xl text-[12px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 hover:text-slate-900 active:scale-[0.98] disabled:opacity-60 transition-all">
                      <Icon name="download" size={15} className="text-slate-400" />
                      <span className="hidden sm:inline">CSV</span>
                    </button>
                    <button type="button" onClick={exportWalletPDF} disabled={pdfBusy} title="Export PDF"
                      className="inline-flex items-center gap-1.5 h-9 px-2.5 sm:px-3 rounded-xl text-[12px] font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 hover:text-slate-900 active:scale-[0.98] disabled:opacity-60 transition-all">
                      <Icon name={pdfBusy ? 'refresh' : 'fileText'} size={14} className="text-slate-400" />
                      <span className="hidden sm:inline">{pdfBusy ? 'Generating…' : 'PDF'}</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* One pill for the pair, not two: two bordered date fields side by
            side do not fit a narrow phone, and stacking them spent two rows
            on one question. Sharing a border pays for the second field. */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-[0.08em] mb-1">Time Period</label>
            {/* The app's own calendar, the same one the expense filters use.
                A native date input was the wrong tool twice over: it would not
                shrink to half a phone row without drawing an empty box, and it
                took a date the moment its picker opened, because React's
                onChange is the input event and that runs while the picker is
                still up. This one fires on a tap and on nothing else. */}
            <div className="flex items-stretch bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="flex-1 min-w-0">
                <EventDatePicker value={txnFrom} placeholder="From" collapsible includePast plain
                  triggerStyle={DATE_TRIGGER}
                  onChange={function (v) { setTxnFrom(v); openWalletTxns(null, v, null) }} />
              </div>
              {/* A rule, not a dash: the two halves read as one field
                  otherwise, and a dash on the baseline was easy to miss. */}
              <span aria-hidden="true" className="shrink-0 self-stretch my-2 w-px bg-slate-200" />
              <div className="flex-1 min-w-0">
                <EventDatePicker value={txnTo} placeholder="To" collapsible includePast plain
                  triggerStyle={DATE_TRIGGER}
                  onChange={function (v) { setTxnTo(v); openWalletTxns(null, null, v) }} />
              </div>
            </div>
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-400 uppercase tracking-[0.08em] mb-1">Type</label>
            <div className="flex gap-2">
              <div className="relative flex-1 min-w-0">
                <SmartSelect value={txnRefType} onChange={function (e) { setTxnRefType(e.target.value); openWalletTxns(null, null, null, e.target.value) }}
                  className="appearance-none w-full h-11 pl-3 pr-9 bg-white border border-slate-200 rounded-xl text-[13px] text-slate-900 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow"
                  style={{ fontSize: '16px' }}>
                  <option value="">All Types</option>
                  <option value="expense">Expenses</option>
                  <option value="expense_refund">Refunds</option>
                  <option value="collection">Collections</option>
                  <option value="transfer">Transfers</option>
                  <option value="issued">Issued (admin)</option>
                  <option value="deducted">Deducted (admin)</option>
                  <option value="opening">Opening</option>
                </SmartSelect>
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none">
                  <Icon name="chevronDown" size={15} />
                </span>
              </div>
              {(txnFrom || txnTo) && (
                <button type="button" onClick={function () { setTxnFrom(''); setTxnTo(''); openWalletTxns(null, '', '') }}
                  className="shrink-0 h-11 px-3 rounded-xl text-[12px] font-bold text-slate-600 bg-slate-100 hover:bg-slate-200 transition-colors">
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="relative">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none">
            <Icon name="search" size={15} />
          </span>
          <input type="text" value={txnSearch} aria-label="Search transactions"
            onChange={function (e) { setTxnSearch(e.target.value); setTxnPage(0) }}
            placeholder="Search type, description or amount"
            style={{ fontSize: '16px' }}
            className="w-full h-11 pl-9 pr-9 bg-white border border-slate-200 rounded-xl text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20 transition-shadow" />
          {txnSearch && (
            <button type="button" aria-label="Clear search" onClick={function () { setTxnSearch(''); setTxnPage(0) }}
              className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 inline-flex items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-600">
              <Icon name="close" size={13} />
            </button>
          )}
        </div>
        {walletTxns.length > 0 && (function () {
          var totalCr = stats.credits, totalDb = stats.debits
          var opening = stats.opening, closing = stats.closing
          return (
            /* Four readings of the same period, so they get one shape and one
               type size. Closing stays dark because it is the answer the other
               three are working towards, not a fourth number of equal weight. */
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {/* One card, four times. The tint used to fill the whole chip, so
                  four cards shouted four different colours at a glance and the
                  figures — the only part that differs — had to compete with
                  their own backgrounds. The colour now sits on the number and
                  nowhere else; the labels are identical because they are the
                  same kind of thing. */}
              <div className="bg-white border border-slate-200 rounded-xl px-3 py-2">
                <p className="text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em]">Opening</p>
                <p className={"mt-0.5 text-[13px] font-bold tabular-nums " + (opening < 0 ? "text-red-600" : "text-slate-900")}
                  data-notranslate>{formatPoints(opening)}</p>
              </div>
              <div className="bg-white border border-slate-200 rounded-xl px-3 py-2">
                <p className="text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em]">Total Credits</p>
                <p className="mt-0.5 text-[13px] font-bold tabular-nums text-emerald-600" data-notranslate>+{formatPoints(totalCr)}</p>
              </div>
              <div className="bg-white border border-slate-200 rounded-xl px-3 py-2">
                <p className="text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em]">Total Debits</p>
                <p className="mt-0.5 text-[13px] font-bold tabular-nums text-red-600" data-notranslate>-{formatPoints(totalDb)}</p>
              </div>
              {/* Closing is the answer the other three work towards, so it gets a
                  firmer edge — not a filled panel, which made it read as a
                  different kind of thing entirely. */}
              <div className="bg-white border-2 border-slate-300 rounded-xl px-3 py-2">
                <p className="text-[10px] font-bold text-slate-500 uppercase tracking-[0.08em]">Closing</p>
                <p className={"mt-0.5 text-[13px] font-bold tabular-nums " + (closing < 0 ? "text-red-600" : "text-slate-900")}
                  data-notranslate>{formatPoints(closing)}</p>
              </div>
            </div>
          )
        })()}
        {txnSearch.trim() && walletTxns.length > 0 && (
          <p className="text-[11px] text-slate-400">Totals above are for the whole period shown — "{txnSearch.trim()}" only filters the list below.</p>
        )}
        {/* Same scoping as renderTxnsDesktop's own copy of this section --
            this branch isn't admin-only (isAdmin/isAuditor can land here too
            via the plain Wallet nav tab, inAdmin=false), so it needs the
            same per-button gating, not just the "viewer's own wallet" gate
            this used to carry. */}
        {selectedWallet && pendingIncoming.length > 0 && (
          <div className="space-y-2">
            <p className="text-[10px] font-bold text-amber-600 uppercase tracking-wider">Incoming Transfers</p>
            {pendingIncoming.map(function (t) {
              var imgUrl = getReceiptUrl(t.sender_image_path)
              var isVoice = isVoiceNotePath(t.sender_image_path)
              return (
                <div key={t.id} className="bg-amber-50/50 border border-amber-300 rounded-lg p-3">
                  <div className="flex items-start justify-between">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-gray-900">{t._fromName} sent you {formatPoints(t.amount_paise)}</p>
                      <p className="text-xs text-gray-500 mt-0.5">{t.description || '—'} · {formatDate(t.created_at)}</p>
                      {imgUrl && (
                        <span className="block mt-1.5">
                          <ProofThumb url={imgUrl} label="Sent" tone="bg-blue-600"
                            onOpen={function () { setEnlargedWalletImg(imgUrl) }} />
                        </span>
                      )}
                    </div>
                    <div className="flex flex-col gap-1.5 flex-shrink-0 ml-2">
                      {selectedWallet.user_id === profile.id && (
                        <button onClick={function () { setTransferConfirmModal(t); setTransferConfirmImage(null); transferConfirmRec.cancel() }}
                          className="px-3 py-1.5 text-[10px] font-bold text-amber-700 bg-amber-100 border border-amber-300 rounded-lg hover:bg-amber-200 transition-colors">
                          📷 Confirm
                        </button>
                      )}
                      {canCancelTransfer && (
                        <button onClick={function () { openCancel({ reference_id: t.id, amount_paise: t.amount_paise, description: t.description, _cpName: t._fromName, _pending: true }, 'transfer') }}
                          className="px-3 py-1.5 text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 transition-colors">
                          🚫 Reject
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {selectedWallet && pendingIssues.length > 0 && (
          <div className="space-y-2">
            <p className="text-[10px] font-bold text-amber-600 uppercase tracking-wider">Pending Issues</p>
            {pendingIssues.map(function (t) {
              var imgUrl = getReceiptUrl(t.issued_image_path)
              return (
                <div key={t.id} className="bg-amber-50/50 border border-amber-300 rounded-lg p-3">
                  <div className="flex items-start justify-between">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-gray-900">{walletProfiles[t.performed_by]?.name || '—'} issued you {formatPoints(t.amount_paise)}</p>
                      <p className="text-xs text-gray-500 mt-0.5">{t.description || '—'} · {formatDate(t.created_at)}</p>
                      {imgUrl && (
                        <span className="block mt-1.5">
                          <ProofThumb url={imgUrl} label="Issued" tone="bg-indigo-600"
                            onOpen={function () { setEnlargedWalletImg(imgUrl) }} />
                        </span>
                      )}
                    </div>
                    {selectedWallet.user_id === profile.id && (
                      <button onClick={function () { setReceiveModal(t); setReceiveImage(null) }}
                        className="px-3 py-1.5 text-[10px] font-bold text-amber-700 bg-amber-100 border border-amber-300 rounded-lg hover:bg-amber-200 transition-colors flex-shrink-0 ml-2">
                        📷 Confirm
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {selectedWallet && pendingOutgoing.length > 0 && (
          <div className="space-y-2">
            <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Outgoing Transfers (Pending)</p>
            {pendingOutgoing.map(function (t) {
              var imgUrl = getReceiptUrl(t.sender_image_path)
              return (
                <div key={t.id} className="bg-white border border-gray-200 rounded-lg p-3">
                  <div className="flex items-start justify-between">
                    <div className="flex-1 min-w-0">
                      <p className="text-[14px] font-bold text-slate-900 leading-snug">Sent {formatPoints(t.amount_paise)} to {t._toName}</p>
                      <p className="text-xs text-gray-400 mt-0.5">{t.description || '—'} · {formatDate(t.created_at)}</p>
                      {imgUrl && (
                        <span className="block mt-1.5">
                          <ProofThumb url={imgUrl} label="Sent" tone="bg-blue-600"
                            onOpen={function () { setEnlargedWalletImg(imgUrl) }} />
                        </span>
                      )}
                    </div>
                    {(selectedWallet.user_id === profile.id || canCancelTransfer) && (
                      <button onClick={function () { cancelTransfer(t) }}
                        className="px-3 py-1.5 text-[10px] font-bold text-red-500 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 transition-colors flex-shrink-0 ml-2">
                        Cancel
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {walletTxns.length === 0 && pendingIncoming.length === 0 && pendingOutgoing.length === 0 && (
          <div className="bg-white border border-gray-200 rounded-xl p-8 text-center">
            <p className="text-gray-400 text-sm">No transactions yet</p>
          </div>
        )}
        {walletTxns.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-1">
            <label className="flex items-center gap-2 text-[12.5px] text-slate-600 cursor-pointer">
              <input type="checkbox" checked={showDeletedTxns}
                onChange={function (e) { setShowDeletedTxns(e.target.checked); setTxnPage(0) }}
                className="w-4 h-4 accent-indigo-600" />
              Show deleted expenses
            </label>
            <label className="flex items-center gap-2 text-[12.5px] text-slate-600 cursor-pointer">
              <input type="checkbox" checked={expandAllTxns}
                onChange={function (e) { setExpandAllTxns(e.target.checked) }}
                className="w-4 h-4 accent-indigo-600" />
              Expand all allocation details
            </label>
          </div>
        )}
        {txnsLoading && walletTxns.length === 0 ? (
          <p className="text-center text-[13px] font-medium text-slate-400 py-8">Loading transactions…</p>
        ) : sortedTxns.length === 0 && walletTxns.length > 0 ? (
          <p className="text-center text-[13px] font-medium text-slate-400 py-8">{txnSearch.trim() ? 'No transactions match "' + txnSearch.trim() + '"' : 'No transactions match — try "Show deleted expenses"'}</p>
        ) : (
          <>
            <div ref={txnListRef} className="space-y-2 scroll-mt-20">
              {pagedTxns.map(function (t) { return t._isMarker ? renderMarkerRow(t) : renderTxnRow(t) })}
            </div>
            {renderTxnPager()}
          </>
        )}
        {renderIssueModal()}
        {renderReceiveModal()}
        {renderCollectModal()}
        {renderTentativeModal()}
        {renderTransferModal()}
        {renderTransferConfirmModal()}
        {renderCancelModal()}
        {renderCollectionDetailModal()}
        {renderPaymentDetailModal()}
        {renderExpenseDetailModal()}
        {renderGVModal()}
        {renderEnlargedImg()}
      </div>
    )
  }

  return null
}

export default WalletManager
