// An Ordering Sheet out as an .xlsx, laid out like the physical slip: S.No,
// Item, UM, Bought, then one column per kitchen section, then Total and
// Left -- mirrors decorVarCost 's own exceljs pattern (buildDecorVarCostXlsx).
// exceljs is loaded only when an export is asked for; it is not in the
// bundle anyone downloads to open the app.
import { ORDERING_SECTIONS, roundQty } from './kitchenSections'
export { deliverFile as deliverOrderingSheetFile } from './decorVarCostExport'

function colName(n) {
  var s = ''
  while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26) }
  return s
}

function sheetNo(id) { return 'OS-' + String(id).padStart(5, '0') }

// sheet: { id, sheet_date, venue_label, function_label, slip_no }.
// lines: [{ item_name, unit, purchased_qty, qtys: { <section>: qty } }].
export async function buildOrderingSheetXlsx(sheet, lines) {
  var ExcelJS = (await import('exceljs')).default
  var wb = new ExcelJS.Workbook()
  wb.creator = 'Ambria Ops'
  wb.created = new Date()
  var ws = wb.addWorksheet('Ordering Sheet', { views: [{ state: 'frozen', xSplit: 2, ySplit: 7 }] })

  var SNO = 1, ITEM = 2, UM = 3, BOUGHT = 4
  var S0 = 5
  var SL = S0 + ORDERING_SECTIONS.length - 1
  var TOTAL = SL + 1, LEFT = TOTAL + 1

  ws.getColumn(SNO).width = 6
  ws.getColumn(ITEM).width = 32
  ws.getColumn(UM).width = 8
  ws.getColumn(BOUGHT).width = 10
  for (var c = S0; c <= SL; c++) ws.getColumn(c).width = 10
  ws.getColumn(TOTAL).width = 10
  ws.getColumn(LEFT).width = 10

  var thin = { style: 'thin', color: { argb: 'FF94A3B8' } }
  var box = { top: thin, left: thin, bottom: thin, right: thin }
  var bold = { bold: true }

  function put(addr, value, style) {
    var cell = ws.getCell(addr)
    cell.value = value
    if (style) Object.keys(style).forEach(function (k) { cell[k] = style[k] })
    return cell
  }

  put('A1', 'Ordering Sheet', { font: { bold: true, size: 13 } })
  put('A2', sheetNo(sheet.id), { font: bold })
  put('A3', 'Date', { font: bold }); put('B3', sheet.sheet_date || '')
  put('D3', 'Venue', { font: bold }); put('E3', sheet.venue_label || '')
  put('A4', 'Function', { font: bold }); put('B4', sheet.function_label || '')
  put('D4', 'Slip No.', { font: bold }); put('E4', sheet.slip_no || '')

  var heads = [[SNO, 'S.No'], [ITEM, 'Item'], [UM, 'UM'], [BOUGHT, 'Bought']]
    .concat(ORDERING_SECTIONS.map(function (s) { return [S0 + ORDERING_SECTIONS.indexOf(s), s.label] }))
    .concat([[TOTAL, 'Total'], [LEFT, 'Left']])
  heads.forEach(function (h) {
    put(colName(h[0]) + '6', h[1], { font: bold, alignment: { horizontal: 'center' }, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }, border: box })
  })

  var row = 7
  lines.forEach(function (l, i) {
    put('A' + row, i + 1, { border: box })
    put('B' + row, l.item_name, { border: box })
    put('C' + row, l.unit || '', { border: box, alignment: { horizontal: 'center' } })
    put('D' + row, l.purchased_qty, { border: box, alignment: { horizontal: 'right' } })
    var total = 0
    ORDERING_SECTIONS.forEach(function (s, si) {
      var v = Number(l.qtys[s.key]) || 0
      total += v
      put(colName(S0 + si) + row, v || '', { border: box, alignment: { horizontal: 'right' } })
    })
    // Live SUM formula, not a static number -- same convention
    // buildDecorVarCostXlsx uses for every computed cell, so the file keeps
    // working as a spreadsheet if a row's quantities are hand-edited after
    // export. The worked-out value still rides along as `result`, so a
    // viewer that doesn't recalculate (a phone's file preview) shows the
    // right figure immediately.
    var s0Col = colName(S0), slCol = colName(SL)
    put(colName(TOTAL) + row, { formula: 'SUM(' + s0Col + row + ':' + slCol + row + ')', result: roundQty(total) }, { border: box, font: bold, alignment: { horizontal: 'right' } })
    put(colName(LEFT) + row, { formula: colName(BOUGHT) + row + '-' + colName(TOTAL) + row, result: roundQty(l.purchased_qty - total) }, { border: box, alignment: { horizontal: 'right' } })
    row++
  })

  var buf = await wb.xlsx.writeBuffer()
  return new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
}
