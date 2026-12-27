// Events > Contracts "Contract Details" export -- one row per card as the
// Contracts list itself already shows it (same grouping/folding the list's
// own `groups` computes -- a Decor/Entertainment contract already folded
// into its Venue card as an add-on stays folded here too, a standalone one
// still exports as its own row), with the on-screen deal/collections figures
// alongside it instead of requiring someone to open each contract in turn.
//
// exceljs is loaded only when an export is asked for; it is not in the
// bundle anyone downloads to open the app.

export { deliverFile as deliverContractExportFile } from './decorVarCostExport'

function pts(paise) { return (paise || 0) / 100 }

var THIN = { style: 'thin', color: { argb: 'FF94A3B8' } }
var BOX = { top: THIN, left: THIN, bottom: THIN, right: THIN }
var BOLD = { bold: true }
var MONEY = '#,##0.00'
var HEAD_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } }
// A tentative contract (no real LMS contract yet, same "Tentative" badge the
// on-screen list itself shows) gets its whole row tinted so it stands out
// from a real, LMS-synced contract at a glance.
var TENTATIVE_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF9C3' } }

// cols: [{ key, header, width, numFmt, align, money (true to convert paise ->
// points), bold, colorByValue: { value: argbHex }, sum (true to total this
// column in the trailing totals row) }]. rows: plain objects keyed the same
// way, plus an optional `__tentative` flag (not itself a column) that tints
// the whole row.
function writeSheet(ws, cols, rows) {
  ws.columns = cols.map(function (c) { return { width: c.width } })
  cols.forEach(function (c, i) {
    var cell = ws.getCell(1, i + 1)
    cell.value = c.header
    cell.font = BOLD
    cell.fill = HEAD_FILL
    cell.border = BOX
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
  })
  rows.forEach(function (r, ri) {
    var row = ri + 2
    cols.forEach(function (c, ci) {
      var cell = ws.getCell(row, ci + 1)
      var v = r[c.key]
      cell.value = v == null ? '' : (c.money ? pts(v) : v)
      if (c.numFmt) cell.numFmt = c.numFmt
      if (c.align) cell.alignment = { horizontal: c.align }
      cell.border = BOX
      if (c.bold) cell.font = BOLD
      if (c.colorByValue && c.colorByValue[v]) cell.font = { color: { argb: c.colorByValue[v] }, bold: true }
      if (r.__tentative) cell.fill = TENTATIVE_FILL
    })
  })
  // Trailing totals row -- a live SUM() formula per `sum`-flagged column
  // (over the exported data rows only), not a number computed once here and
  // frozen in, so it still re-totals if anyone edits a figure after opening
  // the file. The first non-summed column instead gets a plain "TOTAL" label.
  if (rows.length > 0 && cols.some(function (c) { return c.sum })) {
    var totalRow = rows.length + 2
    var labelled = false
    cols.forEach(function (c, ci) {
      var cell = ws.getCell(totalRow, ci + 1)
      cell.font = BOLD
      cell.fill = HEAD_FILL
      cell.border = BOX
      if (c.sum) {
        var col = ws.getColumn(ci + 1).letter
        // Same formula+result convention as this app's other xlsx exports
        // (decorVarCostExport.js etc.) -- a cached result so the total
        // reads correctly even before anything recalculates the formula.
        var total = rows.reduce(function (s, r) {
          var v = r[c.key]
          return s + (v == null ? 0 : (c.money ? pts(v) : (Number(v) || 0)))
        }, 0)
        cell.value = { formula: 'SUM(' + col + '2:' + col + (totalRow - 1) + ')', result: total }
        if (c.numFmt) cell.numFmt = c.numFmt
        if (c.align) cell.alignment = { horizontal: c.align }
      } else if (!labelled) {
        cell.value = 'TOTAL'
        labelled = true
      }
    })
  }
}

// rows: plain objects assembled by ContractList.jsx's exportContractDetails()
// -- see that function's own comment for exactly how each figure is derived
// (the LMS half-value correction, which balance figures are Ops-only vs.
// LMS-reconciled, etc.) -- this file only lays the numbers out.
export async function buildContractDetailsXlsx(rows) {
  var ExcelJS = (await import('exceljs')).default
  var wb = new ExcelJS.Workbook()
  wb.creator = 'Ambria Ops'
  wb.created = new Date()
  var ws = wb.addWorksheet('Contract Details', { views: [{ state: 'frozen', ySplit: 1 }] })

  writeSheet(ws, [
    { key: 'functionDate', header: 'Function Date', width: 16 },
    { key: 'clientName', header: 'Client Name', width: 24 },
    { key: 'guestContact', header: 'Guest Contact Number', width: 18 },
    { key: 'venue', header: 'Venue', width: 18 },
    { key: 'subVenue', header: 'Sub-venue', width: 16 },
    { key: 'salesPerson', header: 'Sales Person', width: 18 },
    { key: 'pax', header: 'Pax', width: 9, numFmt: '#,##0', align: 'right', sum: true },
    { key: 'issuedPlates', header: 'Issued Plates', width: 12, numFmt: '#,##0', align: 'right', sum: true },
    { key: 'returnedPlates', header: 'Returned Plates', width: 13, numFmt: '#,##0', align: 'right', sum: true },
    { key: 'actualPlates', header: 'Actual Plates', width: 12, numFmt: '#,##0', align: 'right', sum: true },
    { key: 'menuPackage', header: 'Menu Package', width: 18 },
    { key: 'session', header: 'Session', width: 12 },
    { key: 'totalDeal', header: 'Total Deal', width: 15, numFmt: MONEY, align: 'right', money: true, bold: true, sum: true },
    { key: 'venueAmt', header: 'Deal — Venue', width: 15, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'menuAmt', header: 'Deal — Menu', width: 15, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'addons', header: 'Add-ons', width: 15, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'decorAmt', header: 'Deal — Decor', width: 15, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'decorAddonAmt', header: 'Add-on — Decor', width: 16, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'entAmt', header: 'Deal — Entertainment', width: 18, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'entAddonAmt', header: 'Add-on — Entertainment', width: 19, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'cash', header: 'Received — Cash', width: 16, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'bank', header: 'Received — Bank', width: 16, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'totalReceiving', header: 'Total Receiving', width: 16, numFmt: MONEY, align: 'right', money: true, bold: true, sum: true },
    { key: 'pending', header: 'Pending Amount', width: 15, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'pendingLabel', header: 'Status', width: 11, colorByValue: { Due: 'FFDC2626', Settled: 'FF059669', Surplus: 'FF059669' } },
    { key: 'contractNo', header: 'Contract No.', width: 13 },
    { key: 'department', header: 'Department', width: 13 },
    { key: 'contractCreatedOn', header: 'Contract Created On', width: 16 },
    // Only populated for a still-tentative contract (no LMS contract yet) --
    // its salesPerson column is blank since it has no LMS-synced
    // created_user_name/created_by_lms_id to resolve through, so this is the
    // only place that says who in Ambria Ops actually created it.
    { key: 'tentativeUser', header: 'Tentative Created By', width: 18 },
  ], rows)

  var buf = await wb.xlsx.writeBuffer()
  return new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
}

// rows: plain objects assembled by ContractList.jsx's exportAddonList() --
// one row per Venue card that has at least one Decor and/or Entertainment
// add-on contract folded into it (same fold the list and Contract Details
// above both use); a Venue card with no add-ons at all is left out entirely,
// this being specifically the add-on list, not every contract.
export async function buildAddonListXlsx(rows) {
  var ExcelJS = (await import('exceljs')).default
  var wb = new ExcelJS.Workbook()
  wb.creator = 'Ambria Ops'
  wb.created = new Date()
  var ws = wb.addWorksheet('Add-on List', { views: [{ state: 'frozen', ySplit: 1 }] })

  writeSheet(ws, [
    { key: 'functionDate', header: 'Function Date', width: 16 },
    { key: 'clientName', header: 'Client Name', width: 24 },
    { key: 'guestContact', header: 'Guest Contact Number', width: 18 },
    { key: 'venue', header: 'Venue', width: 18 },
    { key: 'subVenue', header: 'Sub-venue', width: 16 },
    { key: 'salesPerson', header: 'Sales Person', width: 18 },
    { key: 'decorContractNo', header: 'Decor Add-on Contract No.', width: 22 },
    { key: 'decorAmt', header: 'Decor Add-on Amount', width: 18, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'decorSalesPerson', header: 'Decor Add-on Sales Person', width: 20 },
    { key: 'entContractNo', header: 'Entertainment Add-on Contract No.', width: 26 },
    { key: 'entAmt', header: 'Entertainment Add-on Amount', width: 20, numFmt: MONEY, align: 'right', money: true, sum: true },
    { key: 'entSalesPerson', header: 'Entertainment Add-on Sales Person', width: 24 },
    { key: 'contractCreatedOn', header: 'Contract Created On', width: 16 },
  ], rows)

  var buf = await wb.xlsx.writeBuffer()
  return new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
}
