// The Store Requisition period report (StoreRequisitionReport.jsx) out as an
// .xlsx -- a Summary sheet matching the on-screen "Department breakdown"
// table, plus one flat sheet each for Items/Casuals/Expenses/Credits so the
// full, unmerged lines behind every department are there to sort/filter,
// same data the PDF export spreads across one page per department.
//
// exceljs is loaded only when an export is asked for; it is not in the
// bundle anyone downloads to open the app.

import { formatDate } from './format'

export { deliverFile as deliverStoreRequisitionReportFile } from './decorVarCostExport'

function pts(paise) { return (paise || 0) / 100 }

function rateOrDashNum(amountPaise, plateCount) {
  if (!plateCount) return null
  return Math.round(amountPaise / plateCount) / 100
}

// report: same shape StoreRequisitionReport.jsx's exportPdf() builds --
// { dateFrom, dateTo, linkFilter, reqCount, totalPaise, plateSummary,
//   linkedEvents, groups, deptFilterActive, deptFilterName, subDeptFilterName }
export async function buildStoreRequisitionReportXlsx(report) {
  var ExcelJS = (await import('exceljs')).default
  var wb = new ExcelJS.Workbook()
  wb.creator = 'Ambria Ops'
  wb.created = new Date()

  var period = report.dateFrom === report.dateTo ? formatDate(report.dateFrom) : (formatDate(report.dateFrom) + ' – ' + formatDate(report.dateTo))
  var filterLabel = report.linkFilter === 'linked' ? 'Linked' : 'Unlinked'
  var deptScope = report.deptFilterActive ? ((report.deptFilterName || 'Department') + (report.subDeptFilterName ? ' · ' + report.subDeptFilterName : '')) : null
  var grandTotal = report.groups.reduce(function (s, g) { return s + g.rowTotal }, 0)
  var ps = report.plateSummary

  var thin = { style: 'thin', color: { argb: 'FF94A3B8' } }
  var box = { top: thin, left: thin, bottom: thin, right: thin }
  var bold = { bold: true }
  var money = '#,##0.00'

  function put(ws, addr, value, style) {
    var cell = ws.getCell(addr)
    cell.value = value
    if (style) Object.keys(style).forEach(function (k) { cell[k] = style[k] })
    return cell
  }

  // ── Summary sheet ──
  var sum = wb.addWorksheet('Summary', { views: [{ state: 'frozen', ySplit: 7 }] })
  sum.getColumn(1).width = 34
  for (var sc = 2; sc <= 8; sc++) sum.getColumn(sc).width = 16

  put(sum, 'A1', 'Store Requisition Report', { font: { bold: true, size: 13 } })
  put(sum, 'A2', 'Period', { font: bold }); put(sum, 'B2', period)
  put(sum, 'A3', filterLabel + ' requisitions', { font: bold }); put(sum, 'B3', report.reqCount)
  put(sum, 'A4', deptScope ? 'Total (' + deptScope + ')' : 'Total', { font: bold })
  put(sum, 'B4', pts(deptScope ? grandTotal : report.totalPaise), { numFmt: money })
  if (ps) {
    put(sum, 'D2', 'Booked plates', { font: bold }); put(sum, 'E2', ps.booking)
    put(sum, 'D3', 'Extra plates', { font: bold }); put(sum, 'E3', ps.extra)
    put(sum, 'D4', 'Returned plates', { font: bold }); put(sum, 'E4', ps.balance)
    put(sum, 'D5', 'Actual plates', { font: bold }); put(sum, 'E5', ps.actual)
  }

  var heads = ['Department', 'Entries merged', 'Amount', 'Per actual plate', 'Per booked plate', 'Items', 'Casuals', 'Expenses', 'Credits']
  heads.forEach(function (h, i) {
    put(sum, String.fromCharCode(65 + i) + '7', h, { font: bold, alignment: { horizontal: i === 0 ? 'left' : 'center' }, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }, border: box })
  })

  var row = 8
  report.groups.forEach(function (g) {
    put(sum, 'A' + row, g.label, { border: box })
    put(sum, 'B' + row, g.rows.length, { border: box, alignment: { horizontal: 'right' } })
    put(sum, 'C' + row, pts(g.rowTotal), { border: box, numFmt: money, font: bold, alignment: { horizontal: 'right' } })
    var perActual = ps ? rateOrDashNum(g.rowTotal, ps.actual) : null
    var perBooked = ps ? rateOrDashNum(g.rowTotal, ps.booking) : null
    put(sum, 'D' + row, perActual == null ? '—' : perActual, { border: box, numFmt: perActual == null ? undefined : money, alignment: { horizontal: 'right' } })
    put(sum, 'E' + row, perBooked == null ? '—' : perBooked, { border: box, numFmt: perBooked == null ? undefined : money, alignment: { horizontal: 'right' } })
    put(sum, 'F' + row, g.items.length, { border: box, alignment: { horizontal: 'right' } })
    put(sum, 'G' + row, g.casuals.length, { border: box, alignment: { horizontal: 'right' } })
    put(sum, 'H' + row, g.expenses.length, { border: box, alignment: { horizontal: 'right' } })
    put(sum, 'I' + row, g.credits.length, { border: box, alignment: { horizontal: 'right' } })
    row++
  })
  var lastDataRow = row - 1
  put(sum, 'A' + row, 'Total', { font: bold, border: box })
  put(sum, 'B' + row, '', { border: box })
  if (lastDataRow >= 8) {
    put(sum, 'C' + row, { formula: 'SUM(C8:C' + lastDataRow + ')', result: pts(grandTotal) }, { font: bold, numFmt: money, border: box, alignment: { horizontal: 'right' } })
    put(sum, 'F' + row, { formula: 'SUM(F8:F' + lastDataRow + ')', result: report.groups.reduce(function (s, g) { return s + g.items.length }, 0) }, { font: bold, border: box, alignment: { horizontal: 'right' } })
    put(sum, 'G' + row, { formula: 'SUM(G8:G' + lastDataRow + ')', result: report.groups.reduce(function (s, g) { return s + g.casuals.length }, 0) }, { font: bold, border: box, alignment: { horizontal: 'right' } })
    put(sum, 'H' + row, { formula: 'SUM(H8:H' + lastDataRow + ')', result: report.groups.reduce(function (s, g) { return s + g.expenses.length }, 0) }, { font: bold, border: box, alignment: { horizontal: 'right' } })
    put(sum, 'I' + row, { formula: 'SUM(I8:I' + lastDataRow + ')', result: report.groups.reduce(function (s, g) { return s + g.credits.length }, 0) }, { font: bold, border: box, alignment: { horizontal: 'right' } })
  }
  put(sum, 'D' + row, '', { border: box })
  put(sum, 'E' + row, '', { border: box })

  // ── Flat detail sheets, one row per original line, Department naming
  // which group it rolled up into -- the "see every unmerged line" the PDF's
  // per-department pages give, laid out so it can be sorted/filtered as data
  // instead of flipping pages. ──
  var items = wb.addWorksheet('Items')
  var itemsHeads = ['Department', 'Item', 'Source', 'Unit', 'Qty', 'Rate', 'Amount']
  items.columns = [{ width: 34 }, { width: 28 }, { width: 14 }, { width: 8 }, { width: 10 }, { width: 12 }, { width: 14 }]
  itemsHeads.forEach(function (h, i) { put(items, String.fromCharCode(65 + i) + '1', h, { font: bold, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }, border: box }) })
  var ir = 2
  report.groups.forEach(function (g) {
    g.items.forEach(function (it) {
      put(items, 'A' + ir, g.label, { border: box })
      put(items, 'B' + ir, it.item_name, { border: box })
      put(items, 'C' + ir, it.item_source === 'inventory' ? 'Inventory' : 'Catering Store', { border: box })
      put(items, 'D' + ir, it.unit || '', { border: box })
      put(items, 'E' + ir, it.qty, { border: box, alignment: { horizontal: 'right' } })
      put(items, 'F' + ir, pts(it.rate_paise), { border: box, numFmt: money, alignment: { horizontal: 'right' } })
      put(items, 'G' + ir, pts(it.amount_paise), { border: box, numFmt: money, alignment: { horizontal: 'right' } })
      ir++
    })
  })

  var casuals = wb.addWorksheet('Casuals')
  var casualsHeads = ['Department', 'Role', 'Qty', 'Rate', 'Amount']
  casuals.columns = [{ width: 34 }, { width: 22 }, { width: 10 }, { width: 12 }, { width: 14 }]
  casualsHeads.forEach(function (h, i) { put(casuals, String.fromCharCode(65 + i) + '1', h, { font: bold, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }, border: box }) })
  var cr = 2
  report.groups.forEach(function (g) {
    g.casuals.forEach(function (c) {
      put(casuals, 'A' + cr, g.label, { border: box })
      put(casuals, 'B' + cr, c.casual_type, { border: box })
      put(casuals, 'C' + cr, c.qty, { border: box, alignment: { horizontal: 'right' } })
      put(casuals, 'D' + cr, pts(c.rate_paise), { border: box, numFmt: money, alignment: { horizontal: 'right' } })
      put(casuals, 'E' + cr, pts(c.amount_paise), { border: box, numFmt: money, alignment: { horizontal: 'right' } })
      cr++
    })
  })

  var expenses = wb.addWorksheet('Expenses')
  var expensesHeads = ['Department', 'Expense', 'Sub-type', 'Remarks', 'Qty', 'Rate', 'Amount']
  expenses.columns = [{ width: 34 }, { width: 22 }, { width: 20 }, { width: 28 }, { width: 10 }, { width: 12 }, { width: 14 }]
  expensesHeads.forEach(function (h, i) { put(expenses, String.fromCharCode(65 + i) + '1', h, { font: bold, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }, border: box }) })
  var er = 2
  report.groups.forEach(function (g) {
    g.expenses.forEach(function (l) {
      put(expenses, 'A' + er, g.label, { border: box })
      put(expenses, 'B' + er, (l.expense_types && l.expense_types.name) || 'Expense', { border: box })
      put(expenses, 'C' + er, (l.expense_sub_types && l.expense_sub_types.name) || '', { border: box })
      put(expenses, 'D' + er, l.remarks || '', { border: box })
      put(expenses, 'E' + er, l.qty, { border: box, alignment: { horizontal: 'right' } })
      put(expenses, 'F' + er, pts(l.rate_paise), { border: box, numFmt: money, alignment: { horizontal: 'right' } })
      put(expenses, 'G' + er, pts(l.amount_paise), { border: box, numFmt: money, alignment: { horizontal: 'right' } })
      er++
    })
  })

  var credits = wb.addWorksheet('Credits')
  var creditsHeads = ['Department', 'Expense', 'Sub-type', 'Remarks', 'Credit']
  credits.columns = [{ width: 34 }, { width: 22 }, { width: 20 }, { width: 28 }, { width: 14 }]
  creditsHeads.forEach(function (h, i) { put(credits, String.fromCharCode(65 + i) + '1', h, { font: bold, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }, border: box }) })
  var crr = 2
  report.groups.forEach(function (g) {
    g.credits.forEach(function (a) {
      put(credits, 'A' + crr, g.label, { border: box })
      put(credits, 'B' + crr, (a.expense_types && a.expense_types.name) || 'Expense', { border: box })
      put(credits, 'C' + crr, (a.expense_sub_types && a.expense_sub_types.name) || '', { border: box })
      put(credits, 'D' + crr, a.remarks || '', { border: box })
      put(credits, 'E' + crr, pts(a.amount_paise), { border: box, numFmt: money, font: { color: { argb: 'FF047857' } }, alignment: { horizontal: 'right' } })
      crr++
    })
  })

  var buf = await wb.xlsx.writeBuffer()
  return new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
}
