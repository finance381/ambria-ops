// Contract Statement PDF — the "Print" export on a Contract's detail modal
// (ContractList.jsx). Three sections — Overview & Balance, Collections &
// Adjustments, Add-on Contracts -- each of which can now span more than one
// physical page (see ensureSpace below): a contract with enough functions,
// add-ons, transactions or add-on contracts used to run its content silently
// off the bottom of the sheet, past where the fixed-position footer is drawn,
// with no page break ever inserted. Figures passed in are expected to already
// be in their TRUE, un-masked scale (the caller reveals the hidden ÷10 cash
// scale and LMS's own /2 package-entry habit before handing data here) -- this
// file only lays the numbers out, it never re-derives or re-scales them.
//
// Self-contained (dynamic jsPDF/autoTable import, own NotoSans registration)
// rather than reusing src/lib/pdf.js's addHeader/addMeta/addTable, which
// don't thread a font through -- this is a client/finance-facing statement
// (like pdfReceipt.js / the ledger "statement" exports), where the ₹ glyph
// actually has to render, not an internal ops doc like a challan or PO.
import { registerPdfFont } from './pdfFont'
import { openOrSharePdf } from './pdfOutput'

var BRAND = [79, 70, 229]
var DARK = [28, 31, 38]
var GRAY = [107, 114, 128]
var MUTED = [154, 160, 171]
var GREEN = [4, 120, 87]
var AMBER = [180, 83, 9]

var MARGIN = 14
var PAGE_RIGHT = 196
// The footer's own rule is drawn at a fixed y=285 regardless of content
// (addFooter) -- content must clear this line, with a little breathing room,
// or it visually collides with (or prints behind) the footer.
var PAGE_BOTTOM = 278

function fmt(paise) {
  if (paise == null) return '—'
  var rupees = Math.abs(paise) / 100
  var s = rupees.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return (paise < 0 ? '-' : '') + '₹' + s
}

function addHeader(doc, FONT, title, meta) {
  doc.setFont(FONT, 'bold'); doc.setFontSize(12); doc.setTextColor(BRAND[0], BRAND[1], BRAND[2])
  doc.text('AMBRIA OPS', MARGIN, 16)
  doc.setFontSize(17); doc.setTextColor(DARK[0], DARK[1], DARK[2])
  doc.text(title, MARGIN, 25)
  doc.setFont(FONT, 'normal'); doc.setFontSize(9); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
  doc.text(meta.line1 || '', PAGE_RIGHT, 16, { align: 'right' })
  if (meta.line2) doc.text(meta.line2, PAGE_RIGHT, 21, { align: 'right' })
  doc.setDrawColor(DARK[0], DARK[1], DARK[2])
  doc.setLineWidth(0.6)
  doc.line(MARGIN, 30, PAGE_RIGHT, 30)
  return 38
}

// A light header for a page this section spilled onto -- not the full
// addHeader (that's the section's own opening page), just enough that a
// reader landing mid-statement knows what they're looking at.
function addContinuationHeader(doc, FONT, d) {
  doc.setFont(FONT, 'bold'); doc.setFontSize(10); doc.setTextColor(BRAND[0], BRAND[1], BRAND[2])
  doc.text('AMBRIA OPS', MARGIN, 14)
  doc.setFont(FONT, 'normal'); doc.setFontSize(8); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
  doc.text('Contract #' + d.contractNo + ' — continued', PAGE_RIGHT, 14, { align: 'right' })
  doc.setDrawColor(230, 231, 235); doc.setLineWidth(0.2)
  doc.line(MARGIN, 18, PAGE_RIGHT, 18)
  return 26
}

// Starts a new page (with a continuation header) when the next `needed` mm
// of content wouldn't clear PAGE_BOTTOM on the current page -- called before
// each section/row that isn't already self-paginating (autoTable handles
// its own tables; this is for the hand-drawn text in between).
function ensureSpace(doc, FONT, y, needed, d) {
  if (y + needed <= PAGE_BOTTOM) return y
  doc.addPage()
  return addContinuationHeader(doc, FONT, d)
}

function addFooter(doc, FONT, pageNum, totalPages) {
  doc.setFont(FONT, 'normal'); doc.setFontSize(8); doc.setTextColor(MUTED[0], MUTED[1], MUTED[2])
  doc.setDrawColor(230, 231, 235); doc.setLineWidth(0.2)
  doc.line(MARGIN, 285, PAGE_RIGHT, 285)
  doc.text('Ambria Ops — generated statement, not a receipt', MARGIN, 290)
  doc.text('Page ' + pageNum + ' of ' + totalPages, PAGE_RIGHT, 290, { align: 'right' })
}

function sectionLabel(doc, FONT, y, text) {
  doc.setFont(FONT, 'bold'); doc.setFontSize(8); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
  doc.text(text.toUpperCase(), MARGIN, y)
  return y + 5
}

// A label this wide or past it wraps instead of overflowing the sheet --
// leaves room for the widest value this statement ever prints (a 7-figure
// rupee amount + " tax" suffix) right-aligned at PAGE_RIGHT.
var ROW_LABEL_MAX_WIDTH = PAGE_RIGHT - MARGIN - 44
var ROW_LINE_HEIGHT = 4.2

// How many lines `label` will wrap to in row() below -- a caller with a
// free-text label (a Function Add-on's own typed description, unbounded)
// needs this BEFORE drawing, to reserve enough vertical space via
// ensureSpace instead of letting a long remark run into whatever's next.
function rowLineCount(doc, FONT, label) {
  doc.setFont(FONT, 'normal'); doc.setFontSize(10)
  return doc.splitTextToSize(String(label), ROW_LABEL_MAX_WIDTH).length
}

function row(doc, FONT, y, label, value, opts) {
  opts = opts || {}
  doc.setFont(FONT, 'normal'); doc.setFontSize(10); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
  // Wrapped to the space left of the right-aligned value column -- an
  // unbounded label (a Function Add-on's own typed description, see
  // confirmed-live "Adjustment for client billing..." remark) used to run
  // the full page width and print straight through/behind the amount.
  var lines = doc.splitTextToSize(String(label), ROW_LABEL_MAX_WIDTH)
  doc.text(lines, MARGIN, y)
  doc.setFont(FONT, opts.bold ? 'bold' : 'normal')
  doc.setFontSize(opts.big ? 12 : 10)
  var color = opts.color || DARK
  doc.setTextColor(color[0], color[1], color[2])
  doc.text(value == null ? '—' : String(value), PAGE_RIGHT, y, { align: 'right' })
  var extra = (lines.length - 1) * ROW_LINE_HEIGHT
  doc.setDrawColor(238, 240, 243); doc.setLineWidth(0.15)
  if (!opts.noRule) doc.line(MARGIN, y + 2.2 + extra, PAGE_RIGHT, y + 2.2 + extra)
  return y + (opts.tight ? 6 : 7.5) + extra
}

function twoCol(doc, FONT, y, pairs) {
  var colW = (PAGE_RIGHT - MARGIN) / 2
  var leftY = y, rightY = y
  pairs.forEach(function (p, i) {
    var col = i % 2
    var x0 = MARGIN + col * colW
    var x1 = x0 + colW - 4
    var yy = col === 0 ? leftY : rightY
    doc.setFont(FONT, 'normal'); doc.setFontSize(7.2); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
    doc.text(p[0], x0, yy)
    doc.setFont(FONT, 'bold'); doc.setFontSize(7.2); doc.setTextColor(DARK[0], DARK[1], DARK[2])
    var val = doc.splitTextToSize(p[1] == null ? '—' : String(p[1]), colW - 4)
    doc.text(val, x1, yy, { align: 'right' })
    doc.setDrawColor(238, 240, 243); doc.setLineWidth(0.15)
    doc.line(x0, yy + 1.3, x0 + colW - 4, yy + 1.3)
    var h = 5 * val.length
    if (col === 0) leftY += h; else rightY += h
  })
  return Math.max(leftY, rightY) + 1.2
}

// ═══ PAGE 1 — Overview & Balance ═══
async function drawOverviewBalancePage(doc, FONT, autoTable, d) {
  var y = addHeader(doc, FONT, 'Contract Statement', {
    line1: 'Contract #' + d.contractNo,
    line2: 'Printed ' + d.printedOn,
  })

  y = ensureSpace(doc, FONT, y, 19, d)
  y = sectionLabel(doc, FONT, y + 2, 'Guest & Contract')
  y = twoCol(doc, FONT, y, [
    ['Client', d.clientName], ['Contact number', d.contact],
    ['Contract date', d.contractDate], ['Function date', d.functionDate],
    ['Salesperson', d.salesperson || '—'],
  ])

  y = ensureSpace(doc, FONT, y, 25, d)
  y = sectionLabel(doc, FONT, y + 3, 'Venue')
  y = twoCol(doc, FONT, y, [
    ['Department', d.department], ['Session', d.session],
    ['Venue', d.venue], ['Venue type', d.venueType],
    ['Location', d.location], ['Address', d.address],
  ])

  // Multi-function contract (Lunch+Dinner+Sagan etc., all one contract_no) --
  // ahead of the Plate stats below, since those stats are only ever this one
  // function's own, not a sum across the group.
  if (d.functions && d.functions.length > 1) {
    y = ensureSpace(doc, FONT, y, 20, d)
    y = sectionLabel(doc, FONT, y + 4, 'Functions (' + d.functions.length + ')')
    autoTable(doc, {
      startY: y,
      head: [['Function', 'Date', 'Session', 'Venue', 'Pax']],
      body: d.functions.map(function (f) { return [f.name, f.date, f.session, f.venue, f.pax != null ? String(f.pax) : '—'] }),
      theme: 'grid',
      styles: { font: FONT, fontSize: 8, cellPadding: 2, textColor: DARK },
      headStyles: { font: FONT, fillColor: [241, 242, 245], textColor: DARK, fontStyle: 'bold', fontSize: 7.5 },
      columnStyles: { 4: { halign: 'right' } },
      margin: { left: MARGIN, right: 14, bottom: 18 },
    })
    y = doc.lastAutoTable.finalY + 6
  }

  if (d.totalPlates != null) {
    y = ensureSpace(doc, FONT, y, 26, d)
    y += 4
    var stats = [
      ['Total plates', d.totalPlates],
      ['Extras', d.plateExtras || 0],
      ['Returned', d.plateReturned || 0],
      ['Actual used', d.plateActualUsed || 0],
    ]
    var statW = (PAGE_RIGHT - MARGIN - 12) / 4
    stats.forEach(function (s, i) {
      var x = MARGIN + i * (statW + 4)
      doc.setDrawColor(238, 240, 243); doc.setFillColor(248, 249, 251)
      doc.roundedRect(x, y, statW, 16, 1.5, 1.5, 'FD')
      doc.setFont(FONT, 'bold'); doc.setFontSize(13); doc.setTextColor(DARK[0], DARK[1], DARK[2])
      doc.text(String(s[1]), x + statW / 2, y + 8, { align: 'center' })
      doc.setFont(FONT, 'normal'); doc.setFontSize(7); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
      doc.text(String(s[0]).toUpperCase(), x + statW / 2, y + 13, { align: 'center' })
    })
    y += 22
  }

  // LMS's own per-department split of this contract's total (Menu rate/
  // Venue rental/Venue+Menu/Decor amount/Entertainment amount) -- distinct
  // from both the itemized Add-ons below (LMS's own addons_json list) and
  // the Add-on Decor/Entertainment CONTRACTS on page 3 (each its own
  // separate contract_no, not a split field on this one).
  if (d.packageBreakdown && d.packageBreakdown.length > 0) {
    y = ensureSpace(doc, FONT, y, 12 + 6 * d.packageBreakdown.length, d)
    y = sectionLabel(doc, FONT, y + 4, 'Package Breakdown (LMS)')
    d.packageBreakdown.forEach(function (it) {
      y = ensureSpace(doc, FONT, y, 6 + (rowLineCount(doc, FONT, it.label) - 1) * ROW_LINE_HEIGHT, d)
      y = row(doc, FONT, y, it.label, fmt(it.amountPaise), { tight: true })
    })
    y += 3
  }

  // LMS's own itemized Addons list on this contract (e.g. "L.L. ₹25,000") --
  // distinct from the per-department Decor/Entertainment ADD-ON CONTRACTS on
  // page 3, which are each a whole separate contract, not a line item here.
  if (d.addonItems && d.addonItems.length > 0) {
    y = ensureSpace(doc, FONT, y, 19.5 + 6 * d.addonItems.length, d)
    y = sectionLabel(doc, FONT, y + 4, 'Add-ons')
    d.addonItems.forEach(function (it) {
      y = ensureSpace(doc, FONT, y, 6 + (rowLineCount(doc, FONT, it.label) - 1) * ROW_LINE_HEIGHT, d)
      y = row(doc, FONT, y, it.label, fmt(it.amountPaise), { tight: true })
    })
    y = row(doc, FONT, y, 'Total add-ons', fmt(d.addonItemsTotalPaise), { bold: true, noRule: true })
    y += 3
  }

  // Function Add-ons -- simple line-item charges tagged to a specific
  // function via Events.jsx (event_addons), distinct from both the LMS
  // itemized Add-ons above (addons_json) and the Add-on Decor/Entertainment
  // CONTRACTS on page 3 (each its own separate contract_no). Already true-
  // scale, no masking applied -- not LMS-synced data.
  if (d.functionAddons && d.functionAddons.length > 0) {
    y = ensureSpace(doc, FONT, y, 19.5 + 6 * d.functionAddons.length, d)
    y = sectionLabel(doc, FONT, y + 4, 'Function Add-ons')
    d.functionAddons.forEach(function (it) {
      var qtyRate = it.qty + ' × ' + fmt(it.ratePaise)
      var label = it.name + ' (' + qtyRate + ')' + (it.eventLabel ? ' — ' + it.eventLabel : '') + (it.description ? ' · ' + it.description : '') + (it.addedDate ? ' · added ' + it.addedDate : '')
      y = ensureSpace(doc, FONT, y, 6 + (rowLineCount(doc, FONT, label) - 1) * ROW_LINE_HEIGHT, d)
      y = row(doc, FONT, y, label, fmt(it.amountPaise), { tight: true })
    })
    y = row(doc, FONT, y, 'Total Function Add-ons', fmt(d.functionAddonsTotalPaise), { bold: true, noRule: true })
    y += 3
  }

  // Balance -- flags computed up front (instead of inline, as before) so
  // the whole box's height can be estimated before a single line of it is
  // drawn: its border is one rect spanning balTop to the final row, which a
  // page break partway through would otherwise draw right across the page
  // cut. Forcing the whole box onto a fresh page when it doesn't fit keeps
  // it in one piece instead.
  var hasFuncAddonDue = d.functionAddonsTotalPaise > 0
  var hasSurplus = d.surplusPaise > 0
  var pendingCashShow = Math.max(d.pendingCashPaise, 0)
  var pendingBankShow = Math.max(d.pendingBankPaise, 0)
  var showCashRow = pendingCashShow > 0
  var showBankRow = pendingBankShow > 0
  var neededBalance = 2 + 13
    + d.packageLines.length * 7.5
    + (d.functionAddonsTotalPaise ? 7.5 : 0)
    + 7.5 + 1 + 7.5 + 7.5 + 1
    + (showCashRow ? 7.5 : 0) + (showBankRow ? 7.5 : 0) + (hasFuncAddonDue ? 7.5 : 0)
    + (hasSurplus ? 1 + 7.5 : 0)
    + 18
  y = ensureSpace(doc, FONT, y, neededBalance, d)

  y += 2
  doc.setDrawColor(238, 240, 243); doc.setFillColor(248, 249, 251)
  var balTop = y
  doc.setFont(FONT, 'bold'); doc.setFontSize(8.5); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
  doc.text('BALANCE', MARGIN + 4, y + 7)
  if (d.status) {
    doc.setFont(FONT, 'bold'); doc.setFontSize(8); doc.setTextColor(GREEN[0], GREEN[1], GREEN[2])
    doc.text(d.status.toUpperCase(), PAGE_RIGHT - 4, y + 7, { align: 'right' })
  }
  y += 13
  d.packageLines.forEach(function (p) {
    var val = p.taxPaise > 0 ? fmt(p.pkgPaise) + '  +  ' + fmt(p.taxPaise) + ' tax' : fmt(p.pkgPaise)
    y = row(doc, FONT, y, p.label, val)
  })
  if (d.functionAddonsTotalPaise) {
    y = row(doc, FONT, y, 'Total Function Add-ons', fmt(d.functionAddonsTotalPaise))
  }
  y = row(doc, FONT, y, 'Total Deal', fmt(d.totalDealPaise), { bold: true, big: true })
  y += 1
  y = row(doc, FONT, y, 'Advance received — cash', fmt(d.advCashPaise))
  y = row(doc, FONT, y, 'Advance received — bank', fmt(d.advBankPaise))
  y += 1
  // Once a channel is actually settled there's nothing left to say about it
  // -- "Pending — cash ₹0.00" when cash is genuinely done is just noise, so
  // each line only shows when that channel really still owes something
  // (independently -- a contract can be done on one channel and not the
  // other).
  if (showCashRow) {
    y = row(doc, FONT, y, 'Pending — cash', fmt(pendingCashShow), { color: GREEN, noRule: !showBankRow && !hasFuncAddonDue && !hasSurplus })
  }
  if (showBankRow) {
    y = row(doc, FONT, y, 'Pending — bank', fmt(pendingBankShow), { color: GREEN, noRule: !hasFuncAddonDue && !hasSurplus })
  }
  // A Function Add-on has no collection flow of its own, shown as its own
  // line rather than folded into Pending — cash/bank above (both of those
  // settle against LMS's own agreed_cash/agreed_bank, a different thing this
  // isn't part of) -- but real money collected beyond what cash/bank/tax
  // needed (functionAddonsDuePaise, netted against that surplus in
  // ContractList.jsx) still counts toward it, so this can read Rs.0 once a
  // genuine over-collection elsewhere has covered it.
  if (d.functionAddonsTotalPaise > 0) {
    y = row(doc, FONT, y, 'Pending — Function Add-ons', fmt(Math.max(d.functionAddonsDuePaise || 0, 0)), { color: GREEN, noRule: d.surplusPaise <= 0 })
  }
  // Total Pending itself is shown on the Collections & Adjustments page
  // instead (drawTransactionsPage, next to that page's own In/Out/Net
  // collection summary) -- not duplicated here.
  if (d.surplusPaise > 0) {
    y += 1
    y = row(doc, FONT, y, 'Surplus (over LMS total)', fmt(d.surplusPaise), { bold: true, color: AMBER, noRule: true })
  }
  doc.setDrawColor(230, 231, 235); doc.setLineWidth(0.3)
  doc.roundedRect(MARGIN, balTop, PAGE_RIGHT - MARGIN, y - balTop + 3, 1.5, 1.5)
  y += 8

  doc.setFont(FONT, 'normal'); doc.setFontSize(7.5); doc.setTextColor(MUTED[0], MUTED[1], MUTED[2])
  doc.text('Cash and package figures above are the real, un-masked amounts — the ÷10 cash scale and', MARGIN, y)
  doc.text('LMS\'s own half-value package entry are both reversed for this statement.', MARGIN, y + 4)
}

// ═══ ADD-ON CONTRACTS (drawn last; see generateContractStatementPdf) ═══
function drawAddonsPage(doc, FONT, d) {
  var y = addHeader(doc, FONT, 'Add-on Contracts', {
    line1: 'Linked to Contract #' + d.contractNo,
    line2: d.clientName + ' — ' + d.functionDate,
  })

  d.addonContracts.forEach(function (a) {
    // Estimate this card's height before drawing it, so a long list of
    // add-on contracts breaks cleanly between cards instead of slicing one
    // card's border across a page cut.
    // 7 row() calls are common to both branches below (contract #, Linked
    // Venue contract, Salesperson, Contract date, package, Tax, Total) --
    // this previously budgeted only 3, undercounting every card by several
    // rows' worth and letting a card's Tax/Total/border print past
    // PAGE_BOTTOM into the footer.
    var cardNeeded = 14 + 7.5 * 7 + 3 + 10
      + (a.functions && a.functions.length > 1 ? 4.5 + 4.5 * a.functions.length + 2 : 7.5 * 2)
    y = ensureSpace(doc, FONT, y, cardNeeded, d)
    doc.setDrawColor(238, 240, 243); doc.setLineWidth(0.3)
    var top = y
    doc.setFont(FONT, 'bold'); doc.setFontSize(9); doc.setTextColor(BRAND[0], BRAND[1], BRAND[2])
    doc.text(a.chipLabel, MARGIN + 4, y + 8)
    y += 14
    y = row(doc, FONT, y, a.department + ' contract #', a.contractNo)
    // "Linked <dept> contract" means this card's own HOST contract (the
    // primary, d.contractNo, whose own department is d.department -- not
    // always 'Venue': outdoor work can anchor on a Decor/Entertainment
    // contract instead). This same card shape is also used for a linked
    // Venue SIBLING (chipLabel 'Linked Venue' specifically, set only for
    // that case -- NOT a.department === d.department, which a genuine
    // add-on-to-add-on link, e.g. an Entertainment add-on anchored on a
    // Decor host, could also satisfy by coincidence), where the line right
    // above it already says "Venue contract #<this card's own number>" --
    // "Primary <dept> contract" here instead of repeating "Linked <dept>"
    // keeps the two lines from reading as the same fact twice.
    y = row(doc, FONT, y, a.chipLabel === 'Linked Venue' ? 'Primary ' + d.department + ' contract' : 'Linked ' + d.department + ' contract', '#' + d.contractNo)
    y = row(doc, FONT, y, 'Salesperson', a.salesperson || '—')
    y = row(doc, FONT, y, 'Contract date', a.contractDate || '—')
    // A multi-function add-on (its own Wedding+Haldi+Sangeet, say) has no
    // single Function date/Session to show -- functionDate/session are only
    // ever its first row's, so every sibling function gets its own line
    // instead of silently hiding behind the one.
    if (a.functions && a.functions.length > 1) {
      doc.setFont(FONT, 'normal'); doc.setFontSize(8); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
      doc.text('Functions', MARGIN, y)
      y += 4.5
      a.functions.forEach(function (f) {
        doc.setFont(FONT, 'bold'); doc.setFontSize(8.5); doc.setTextColor(DARK[0], DARK[1], DARK[2])
        doc.text(f.name, MARGIN, y)
        doc.setFont(FONT, 'normal'); doc.setFontSize(8); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
        doc.text(f.date + (f.session !== '—' ? ' · ' + f.session : ''), PAGE_RIGHT, y, { align: 'right' })
        y += 4.5
      })
      y += 2
    } else {
      y = row(doc, FONT, y, 'Function date', a.functionDate)
      y = row(doc, FONT, y, 'Session', a.session)
    }
    y = row(doc, FONT, y, a.department + ' package', fmt(a.pkgPaise))
    y = row(doc, FONT, y, 'Tax', fmt(a.taxPaise))
    y = row(doc, FONT, y, 'Total — ' + a.department, fmt(a.pkgPaise + a.taxPaise), { bold: true, noRule: true })
    y += 3
    doc.roundedRect(MARGIN, top, PAGE_RIGHT - MARGIN, y - top + 3, 1.5, 1.5)
    y += 10
  })

  if (d.missingAddonDepts.length > 0) {
    d.missingAddonDepts.forEach(function (dep) {
      y = ensureSpace(doc, FONT, y, 16, d)
      doc.setDrawColor(216, 219, 226); doc.setLineWidth(0.3)
      doc.setLineDashPattern([1.2, 1.2], 0)
      doc.roundedRect(MARGIN, y, PAGE_RIGHT - MARGIN, 12, 1.5, 1.5)
      doc.setLineDashPattern([], 0)
      doc.setFont(FONT, 'normal'); doc.setFontSize(8.5); doc.setTextColor(MUTED[0], MUTED[1], MUTED[2])
      doc.text('No Add-on ' + dep + ' contract on this deal.', MARGIN + 4, y + 7.5)
      y += 16
    })
  }

  if (d.addonContracts.length === 0 && d.missingAddonDepts.length === 0) {
    doc.setFont(FONT, 'normal'); doc.setFontSize(9.5); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
    doc.text('No add-on contracts on this deal.', MARGIN, y + 4)
  }
}

// ═══ COLLECTIONS & ADJUSTMENTS ═══
async function drawTransactionsPage(doc, FONT, autoTable, d) {
  var y = addHeader(doc, FONT, 'Collections & Adjustments', {
    line1: 'Contract #' + d.contractNo,
    line2: d.clientName + ' — ' + d.functionDate,
  })

  var rows = d.transactions.map(function (t) {
    return [
      t.date + (t.time ? '\n' + t.time : ''),
      t.source || '—',
      t.mode,
      (t.isReversal ? '-' : '') + fmt(t.amountPaise),
      t.handledBy || '—',
      t.statusLabel,
      t.description || '—',
    ]
  })

  autoTable(doc, {
    startY: y,
    // Every row here is a collection (or its reversal) -- Type never said
    // anything else, so it's gone; Source (LMS vs OPs) is what actually
    // varies and matters, now in its place.
    head: [['Date', 'Source', 'Mode', 'Amount', 'Handled by', 'Status', 'Description']],
    body: rows,
    theme: 'grid',
    styles: { font: FONT, fontSize: 8, cellPadding: 2.4, textColor: DARK, valign: 'top' },
    headStyles: { font: FONT, fillColor: DARK, textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 8 },
    columnStyles: {
      0: { cellWidth: 20 },
      1: { cellWidth: 14 },
      2: { cellWidth: 12 },
      3: { cellWidth: 20, halign: 'right' },
      4: { cellWidth: 20 },
      5: { cellWidth: 16 },
      6: { cellWidth: 'auto' },
    },
    margin: { left: MARGIN, right: 14, bottom: 18 },
    didParseCell: function (data) {
      if (data.section !== 'body') return
      var t = d.transactions[data.row.index]
      if (!t) return
      // A voided original and the reversal that undoes it are one correction
      // episode, not two separate signals -- grey + strikethrough on one and
      // red on the other read as two different kinds of thing when they're
      // the same pair. Both get the same muted tone; the amount's own "-"
      // prefix and the Status column's wording ("Cancelled" / "Reversed")
      // already say which leg is which. What the reversal actually did to
      // the total is the Out figure below, not a color on this row.
      if (t.voided) {
        data.cell.styles.textColor = MUTED
        if (data.column.index === 3) data.cell.styles.fontStyle = 'italic'
      } else if (t.isReversal) {
        data.cell.styles.textColor = MUTED
      }
    },
  })

  // The summary strip needs ~44mm clear below the table (taller now that
  // Total Package and Total Pending sit in it as two extra lines) -- if the
  // table's own pagination left its last page nearly full, this pushes the
  // strip onto a fresh page instead of overlapping the footer.
  var afterY = doc.lastAutoTable.finalY + 8
  afterY = ensureSpace(doc, FONT, afterY, 44, d)
  doc.setDrawColor(238, 240, 243); doc.setFillColor(248, 249, 251)
  doc.roundedRect(MARGIN, afterY, PAGE_RIGHT - MARGIN, 30, 1.5, 1.5, 'FD')
  doc.setFont(FONT, 'normal'); doc.setFontSize(9); doc.setTextColor(GREEN[0], GREEN[1], GREEN[2])
  doc.text('In ' + fmt(d.totals.inPaise), MARGIN + 4, afterY + 9)
  doc.setTextColor(DARK[0], DARK[1], DARK[2])
  doc.text('Out ' + fmt(d.totals.outPaise), MARGIN + 44, afterY + 9)
  doc.setFont(FONT, 'bold'); doc.setFontSize(10)
  doc.text('Net ' + fmt(d.totals.netPaise), PAGE_RIGHT - 4, afterY + 9, { align: 'right' })
  doc.setDrawColor(230, 231, 235); doc.setLineWidth(0.15)
  doc.line(MARGIN + 4, afterY + 12.5, PAGE_RIGHT - 4, afterY + 12.5)
  doc.setFont(FONT, 'normal'); doc.setFontSize(9); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
  doc.text('Total Package', MARGIN + 4, afterY + 19)
  doc.setFont(FONT, 'bold'); doc.setFontSize(10); doc.setTextColor(DARK[0], DARK[1], DARK[2])
  doc.text(fmt(d.totalDealPaise), PAGE_RIGHT - 4, afterY + 19, { align: 'right' })
  doc.setFont(FONT, 'normal'); doc.setFontSize(9); doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
  doc.text('Total Pending', MARGIN + 4, afterY + 26)
  doc.setFont(FONT, 'bold'); doc.setFontSize(10)
  var pendColor = d.totalPendingPaise > 0 ? DARK : GREEN
  doc.setTextColor(pendColor[0], pendColor[1], pendColor[2])
  doc.text(fmt(d.totalPendingPaise), PAGE_RIGHT - 4, afterY + 26, { align: 'right' })

  doc.setFont(FONT, 'normal'); doc.setFontSize(7.5); doc.setTextColor(MUTED[0], MUTED[1], MUTED[2])
  doc.text('In / Out / Net above are totalled from exactly the rows listed — a cancelled entry counts toward', MARGIN, afterY + 36)
  doc.text('neither; its reversal (where one exists) counts toward Out.', MARGIN, afterY + 40)
}

export async function generateContractStatementPdf(d) {
  var jsPDFmod = await import('jspdf')
  var jsPDF = jsPDFmod.default || jsPDFmod.jsPDF
  var autoTableMod = await import('jspdf-autotable')
  var autoTable = autoTableMod.default || autoTableMod

  var doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })
  var fontOk = await registerPdfFont(doc)
  var FONT = fontOk ? 'NotoSans' : 'helvetica'
  doc.setFont(FONT, 'normal')

  // Each section can now spill onto extra pages of its own (ensureSpace
  // above), so the total page count isn't known until everything is drawn --
  // footers are stamped in one final pass over every page instead of the old
  // fixed "1 of 3" / "2 of 3" / "3 of 3".
  await drawOverviewBalancePage(doc, FONT, autoTable, d)

  doc.addPage()
  await drawTransactionsPage(doc, FONT, autoTable, d)

  doc.addPage()
  drawAddonsPage(doc, FONT, d)

  var totalPages = doc.internal.getNumberOfPages()
  for (var i = 1; i <= totalPages; i++) {
    doc.setPage(i)
    addFooter(doc, FONT, i, totalPages)
  }

  await openOrSharePdf(doc, 'Contract_Statement_' + (d.contractNo || 'contract') + '.pdf')
}
