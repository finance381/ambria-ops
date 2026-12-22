// Shared hand-drawn Date/Particulars rendering for every ledger-style ("statement")
// PDF export in the app — first built for the Expense Statement (AllExpenses.jsx),
// then lifted out here so Ledgers.jsx / VendorLedger.jsx / WalletManager.jsx could
// match it instead of each re-implementing the same autoTable hooks.
//
// Two data shapes drive it, built by the caller in the same order as its `body` rows:
//   dateMeta[i]         — { top, bottom } already-formatted date strings. `bottom` is
//                          optional (e.g. no separate logged time) — the divider line
//                          and bottom label are skipped when it's falsy.
//   particularsMeta[i]  — an array of { kind, text, amount? } line descriptors, kind one of:
//     'header'  bold, 8pt — e.g. "Type › Sub-type". An optional `right` string
//               (e.g. "By Jane Doe") prints bold on the same line, right-
//               aligned, when it fits; otherwise it drops to its own line
//               rather than overlapping the header text.
//     'desc'    normal, 8pt — free-text description
//     'chip'    grey, 6.8pt — short "Label: value  ·  Label: value" facts line
//     'alloc'   grey/indigo, 7pt, left rule — a labelled line with its amount pinned to
//               one fixed right edge, for a per-row breakdown (allocations, splits)
//     'foot'    same as 'alloc' but styled a shade lighter — a subtotal/tax line
//     'status'  grey, 6.8pt, parenthetical — "(flagged)" etc.
//     'warn'    bold, 7pt, red — a fact that needs to actually be seen, not
//               just present on the page (a balance moved by something not
//               in this row's own amount — everything else here is muted on
//               purpose, this one deliberately isn't).
//     'tag'     bold, 6.6pt, indigo-on-indigo-tint rounded pill — an
//               identifying fact (which function/event a bill belongs to)
//               that needs to be spotted at a glance, not read like one more
//               grey sentence among the chip lines around it. Same visual
//               language as the on-screen chip for the same fact.
export function fmtAmt(paise) {
  return (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

// Plain-text fallback for the Particulars column — what actually seeds autoTable's
// automatic row-height calculation (the hand-drawn cell reproduces the same line
// count), and what a reader gets from copy/paste or a screen reader.
export function plainParticularsLines(lines) {
  return lines.map(function (l) {
    if (l.kind === 'alloc' || l.kind === 'foot') return '  ' + l.text + '   ' + l.amount
    if (l.kind === 'status') return '(' + l.text + ')'
    if (l.kind === 'warn') return '[!] ' + l.text
    if (l.kind === 'header' && l.right) return l.text + '   ' + l.right
    return l.text
  })
}

// Same fallback purpose for the Date column.
export function plainDateLines(dm, bottomPrefix) {
  return dm.top + '\n\n' + (dm.bottom ? (bottomPrefix || '') + dm.bottom : '')
}

// opts: { dateCol, particularsCol, dateMeta, particularsMeta, topLabel, bottomLabel }
// topLabel/bottomLabel default to 'DATE'/'LOGGED' — pass the pair that fits the
// statement (e.g. 'EXPENSE'/'ENTERED', 'TXN'/'LOGGED').
export function makeStatementCellHooks(doc, FONT, opts) {
  var dateMeta = opts.dateMeta
  var particularsMeta = opts.particularsMeta
  var dateCol = opts.dateCol
  var particularsCol = opts.particularsCol
  var topLabel = opts.topLabel || 'DATE'
  var bottomLabel = opts.bottomLabel || 'LOGGED'

  // Guards against both the trailing colSpan summary rows (row.index reaches or
  // exceeds particularsMeta.length, since those rows have no meta entry) and the
  // synthetic "remainder" row jspdf-autotable creates (index -1) when a row's
  // content is too tall to fit and gets split across a page break.
  function inRange(data) {
    return data.section === 'body' && data.row.index >= 0 && data.row.index < particularsMeta.length
  }

  function willDrawCell(data) {
    if (!inRange(data)) return
    if (data.column.index === dateCol || data.column.index === particularsCol) data.cell.text = []
  }

  // autoTable sizes each row from the cell's original `text` — before
  // willDrawCell empties it above — using the column's own font size and a
  // plain line count. That estimate has no idea didDrawCell below hand-draws
  // an extra label line above each date and a divider between them, so
  // without a floor here the row can come out shorter than what actually
  // gets painted, clipping the bottom ("LOGGED"/date) line at the cell's
  // edge. The two constants mirror the fixed vertical offsets didDrawCell
  // uses (label + date, or label + date + divider + label + date).
  function didParseCell(data) {
    if (!inRange(data)) return
    if (data.column.index !== dateCol) return
    var dm = dateMeta[data.row.index]
    if (!dm) return
    var contentH = dm.bottom ? 16.5 : 7
    data.cell.styles.minCellHeight = contentH + data.cell.padding('top') + data.cell.padding('bottom')
  }

  function didDrawCell(data) {
    if (!inRange(data)) return
    var rowIdx = data.row.index
    var x0 = data.cell.x, y0 = data.cell.y, w = data.cell.width
    var padL = data.cell.padding('left')
    var padT = data.cell.padding('top')
    var innerW = w - padL - data.cell.padding('right')

    if (data.column.index === dateCol) {
      var dm = dateMeta[rowIdx]
      if (!dm) return
      var y = y0 + padT + 2.2
      doc.setFont(FONT, 'normal'); doc.setFontSize(5.6); doc.setTextColor(130)
      doc.text(topLabel, x0 + padL, y)
      y += 3.4
      doc.setFont(FONT, 'bold'); doc.setFontSize(7.5); doc.setTextColor(20)
      doc.text(dm.top, x0 + padL, y)
      y += 2.6
      if (dm.bottom) {
        doc.setDrawColor(210); doc.setLineWidth(0.15)
        doc.line(x0 + padL, y, x0 + padL + 10, y)
        y += 3.4
        doc.setFont(FONT, 'normal'); doc.setFontSize(5.6); doc.setTextColor(130)
        doc.text(bottomLabel, x0 + padL, y)
        y += 3.2
        doc.setFont(FONT, 'normal'); doc.setFontSize(6.8); doc.setTextColor(90)
        doc.text(dm.bottom, x0 + padL, y)
      }
      doc.setTextColor(0)
    }

    if (data.column.index === particularsCol) {
      var lines = particularsMeta[rowIdx]
      if (!lines) return
      var yy = y0 + padT + 2.6
      var lineH = 3.6
      lines.forEach(function (l) {
        if (l.kind === 'header') {
          doc.setFont(FONT, 'bold'); doc.setFontSize(8); doc.setTextColor(20)
          var headerWrapped = doc.splitTextToSize(l.text, innerW)
          // The common case (a short "PAYMENT #abc123"-style header) shares
          // its one line with the bold "By Name" fact, right-aligned, same
          // row -- rather than burying who logged the entry in the grey chip
          // line below. A header that wraps, or one too long to share the
          // line without the two touching, falls back to printing the name
          // on its own line right after instead of overlapping it.
          if (l.right && headerWrapped.length === 1) {
            var singleLineW = doc.getTextWidth(headerWrapped[0])
            doc.setFont(FONT, 'bold'); doc.setFontSize(7)
            var rightW = doc.getTextWidth(l.right)
            doc.setFont(FONT, 'bold'); doc.setFontSize(8)
            if (singleLineW + rightW + 3 <= innerW) {
              doc.text(headerWrapped[0], x0 + padL, yy)
              doc.setFont(FONT, 'bold'); doc.setFontSize(7); doc.setTextColor(70)
              doc.text(l.right, x0 + w - data.cell.padding('right'), yy, { align: 'right' })
              doc.setTextColor(20)
              yy += lineH
            } else {
              doc.text(headerWrapped[0], x0 + padL, yy); yy += lineH
              doc.setFont(FONT, 'bold'); doc.setFontSize(7); doc.setTextColor(70)
              doc.text(l.right, x0 + padL, yy); yy += lineH
              doc.setTextColor(20)
            }
          } else {
            headerWrapped.forEach(function (wl) { doc.text(wl, x0 + padL, yy); yy += lineH })
            if (l.right) {
              doc.setFont(FONT, 'bold'); doc.setFontSize(7); doc.setTextColor(70)
              doc.text(l.right, x0 + padL, yy); yy += lineH
              doc.setTextColor(20)
            }
          }
        } else if (l.kind === 'desc') {
          doc.setFont(FONT, 'normal'); doc.setFontSize(8); doc.setTextColor(40)
          doc.splitTextToSize(l.text, innerW).forEach(function (wl) { doc.text(wl, x0 + padL, yy); yy += lineH })
        } else if (l.kind === 'chip') {
          doc.setFont(FONT, 'normal'); doc.setFontSize(6.8); doc.setTextColor(80)
          doc.splitTextToSize(l.text, innerW).forEach(function (wl) { doc.text(wl, x0 + padL, yy); yy += lineH - 0.3 })
        } else if (l.kind === 'alloc' || l.kind === 'foot') {
          var indentX = x0 + padL + 2
          doc.setDrawColor(220); doc.setLineWidth(0.15)
          doc.line(indentX - 1.2, yy - 2.6, indentX - 1.2, yy + 0.6)
          doc.setFont(FONT, 'normal'); doc.setFontSize(7)
          doc.setTextColor(l.kind === 'foot' ? 130 : 90)
          var labelWrapped = doc.splitTextToSize(l.text, innerW - 22)
          doc.text(labelWrapped[0], indentX, yy)
          doc.setFont(FONT, 'normal'); doc.setFontSize(7); doc.setTextColor(20)
          doc.text(l.amount, x0 + w - data.cell.padding('right'), yy, { align: 'right' })
          yy += lineH
        } else if (l.kind === 'status') {
          doc.setFont(FONT, 'normal'); doc.setFontSize(6.8); doc.setTextColor(120)
          doc.text('(' + l.text + ')', x0 + padL, yy); yy += lineH
        } else if (l.kind === 'warn') {
          // '[!]', not '⚠' -- the registered PDF font (NotoSans, pdfFont.js)
          // and the helvetica fallback both lack a U+26A0 glyph, so the real
          // warning sign silently drew as a hollow .notdef box.
          doc.setFont(FONT, 'bold'); doc.setFontSize(7); doc.setTextColor(180, 30, 30)
          doc.splitTextToSize('[!] ' + l.text, innerW).forEach(function (wl) { doc.text(wl, x0 + padL, yy); yy += lineH })
          doc.setTextColor(0)
        } else if (l.kind === 'tag') {
          doc.setFont(FONT, 'bold'); doc.setFontSize(6.6)
          var tagPadX = 1.6
          var tagWrapped = doc.splitTextToSize(l.text, innerW - tagPadX * 2)
          tagWrapped.forEach(function (wl, wi) {
            var wlW = doc.getTextWidth(wl)
            doc.setFillColor(238, 242, 255)
            doc.roundedRect(x0 + padL, yy - 2.9, Math.min(wlW + tagPadX * 2, innerW), 4.2, 0.8, 0.8, 'F')
            doc.setTextColor(67, 56, 202)
            doc.text(wl, x0 + padL + tagPadX, yy)
            yy += lineH + (wi < tagWrapped.length - 1 ? 0.4 : 0.6)
          })
          doc.setTextColor(0)
        }
      })
      doc.setTextColor(0)
    }
  }

  return { willDrawCell: willDrawCell, didDrawCell: didDrawCell, didParseCell: didParseCell }
}
