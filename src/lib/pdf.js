import jsPDF from 'jspdf'
import autoTable from 'jspdf-autotable'
import { formatPaise, formatPointsPlain, formatDate, titleCase } from './format'
import { openOrSharePdf } from './pdfOutput'
import { cateringMenuLabel } from './constants'

var BRAND = [67, 56, 202]
var DARK = [31, 41, 55]
var GRAY = [120, 120, 120]

function newDoc(orientation) {
  return new jsPDF({ orientation: orientation || 'portrait', unit: 'mm', format: 'a4' })
}

function addHeader(doc, title, subtitle) {
  doc.setFontSize(18)
  doc.setTextColor(BRAND[0], BRAND[1], BRAND[2])
  doc.text('AMBRIA', 14, 16)
  doc.setFontSize(13)
  doc.setTextColor(DARK[0], DARK[1], DARK[2])
  doc.text(title, 14, 25)
  if (subtitle) {
    doc.setFontSize(9)
    doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
    doc.text(subtitle, 14, 31)
  }
  doc.setFontSize(8)
  doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
  doc.text('Generated: ' + new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }), 196, 16, { align: 'right' })
  doc.setDrawColor(BRAND[0], BRAND[1], BRAND[2])
  doc.setLineWidth(0.5)
  doc.line(14, 34, 196, 34)
  return 40
}

function addMeta(doc, y, pairs) {
  doc.setFontSize(9)
  var col = 0
  pairs.forEach(function (pair) {
    if (!pair[1] && pair[1] !== 0) return
    var x = 14 + (col * 62)
    doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
    doc.text(pair[0] + ':', x, y)
    doc.setTextColor(DARK[0], DARK[1], DARK[2])
    doc.setFont(undefined, 'bold')
    doc.text(String(pair[1]), x, y + 5)
    doc.setFont(undefined, 'normal')
    col++
    if (col >= 3) { col = 0; y += 14 }
  })
  if (col > 0) y += 14
  return y + 2
}

function addTable(doc, y, headers, rows, opts) {
  autoTable(doc, Object.assign({
    startY: y,
    head: [headers],
    body: rows,
    theme: 'grid',
    styles: { fontSize: 8, cellPadding: 2, textColor: DARK },
    headStyles: { fillColor: BRAND, textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 8 },
    alternateRowStyles: { fillColor: [249, 250, 251] },
    margin: { left: 14, right: 14 },
  }, opts || {}))
  return doc.lastAutoTable.finalY + 6
}

function addSignatures(doc, y, labels) {
  if (y > 250) { doc.addPage(); y = 20 }
  y = y + 10
  doc.setDrawColor(180, 180, 180)
  doc.setFontSize(8)
  doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
  var w = (196 - 14) / labels.length
  labels.forEach(function (label, i) {
    var x = 14 + (i * w) + (w / 2)
    doc.line(x - 25, y, x + 25, y)
    doc.text(label, x, y + 5, { align: 'center' })
  })
  return y + 12
}

// ═══════════════════════════════════════
// CHALLAN PDF
// ═══════════════════════════════════════
var TYPE_LABELS = {
  event_dispatch: 'Event Dispatch',
  event_return: 'Event Return',
  inter_store: 'Inter-Store Transfer',
  repair: 'Repair / Vendor Send',
  misc: 'Miscellaneous',
}

export async function generateChallanPdf(challan, items, venueMap) {
  var doc = newDoc()
  var srcName = venueMap[challan.source_venue_id] || '—'
  var destName = challan.destination_text || venueMap[challan.destination_venue_id] || '—'

  var y = addHeader(doc, 'Challan #' + challan.challan_no, TYPE_LABELS[challan.type] || challan.type)

  y = addMeta(doc, y, [
    ['From', srcName],
    ['To', destName],
    ['Status', titleCase(challan.status)],
    ['Vehicle', challan.vehicle_no],
    ['Driver', challan.driver_name + (challan.driver_phone ? ' (' + challan.driver_phone + ')' : '')],
    ['Dispatch Date', challan.dispatch_date ? formatDate(challan.dispatch_date) : null],
    ['Dispatched', challan.dispatched_at ? formatDate(challan.dispatched_at) : null],
    ['Received', challan.received_at ? formatDate(challan.received_at) : null],
  ])

  if (challan.notes) {
    doc.setFontSize(8)
    doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
    doc.text('Notes: ' + challan.notes, 14, y)
    y += 6
  }

  // Items table
  var isReceived = challan.status === 'received' || challan.status === 'closed'
  var headers = ['#', 'Item', 'Box', 'Qty Sent']
  if (isReceived) { headers.push('Qty Recd'); headers.push('Condition') }

  var rows = items.map(function (ci, idx) {
    var row = [
      idx + 1,
      titleCase(ci.item_name) + (ci.item_unit ? ' (' + ci.item_unit + ')' : ''),
      ci.box_code || '—',
      ci.qty_sent,
    ]
    if (isReceived) {
      row.push(ci.qty_received != null ? ci.qty_received : '—')
      row.push(titleCase(ci.condition || 'good'))
    }
    return row
  })

  y = addTable(doc, y, headers, rows)

  // Summary
  var totalSent = 0; var totalRecd = 0
  items.forEach(function (ci) {
    totalSent += (ci.qty_sent || 0)
    totalRecd += (ci.qty_received || 0)
  })
  doc.setFontSize(9)
  doc.setTextColor(DARK[0], DARK[1], DARK[2])
  doc.text('Total Items: ' + items.length + '   |   Total Qty Sent: ' + totalSent + (isReceived ? '   |   Total Qty Received: ' + totalRecd : ''), 14, y)
  y += 8

  // Shortage highlight
  if (isReceived) {
    var shortages = items.filter(function (ci) { return ci.qty_received != null && ci.qty_received < ci.qty_sent })
    if (shortages.length > 0) {
      doc.setTextColor(200, 0, 0)
      doc.setFontSize(9)
      // '[!]', not '⚠' -- the base helvetica font this doc uses has no
      // U+26A0 glyph, so it silently drew as a hollow .notdef box.
      doc.text('[!] Shortages: ' + shortages.length + ' item(s)', 14, y)
      y += 6
    }
  }

  y = addSignatures(doc, y, ['Loaded By', 'Driver', 'Received By'])

  await openOrSharePdf(doc, 'Challan_' + challan.challan_no + '.pdf')
}

// ═══════════════════════════════════════
// PO PDF
// ═══════════════════════════════════════
export async function generatePoPdf(po, items, creatorName) {
  var doc = newDoc('landscape')
  var y = addHeader(doc, 'Purchase Order #' + (po.po_number || po.id.slice(0, 8)), titleCase(po.status))

  y = addMeta(doc, y, [
    ['Created', formatDate(po.created_at)],
    ['Created By', creatorName || '—'],
    ['Assigned To', po.assignee_name || '—'],
    ['Status', titleCase(po.status)],
  ])

  var headers = ['#', 'Item', 'Category', 'Qty', 'Unit', 'Vendor', 'Rate', 'Est Total']
  var rows = items.map(function (it, idx) {
    return [
      idx + 1,
      titleCase(it.item_name),
      it.categories?.name || '—',
      it.qty_ordered,
      it.unit || '',
      it.vendor_name || '—',
      it.vendor_rate_paise ? formatPaise(it.vendor_rate_paise) : '—',
      it.estimated_cost_paise ? formatPaise(it.estimated_cost_paise) : '—',
    ]
  })

  y = addTable(doc, y, headers, rows)

  var totalEst = 0
  items.forEach(function (it) { totalEst += (it.estimated_cost_paise || 0) })
  doc.setFontSize(10)
  doc.setFont(undefined, 'bold')
  doc.setTextColor(DARK[0], DARK[1], DARK[2])
  doc.text('Estimated Total: ' + formatPaise(totalEst), 14, y)

  y = addSignatures(doc, y + 4, ['Prepared By', 'Approved By'])
  await openOrSharePdf(doc, 'PO_' + (po.po_number || po.id.slice(0, 8)) + '.pdf')
}

// ═══════════════════════════════════════
// PURCHASE COMPARISON PDF
// ═══════════════════════════════════════
export async function generateComparisonPdf(po, items, creatorName) {
  var doc = newDoc('landscape')
  var y = addHeader(doc, 'Purchase Comparison — PO #' + (po.po_number || po.id.slice(0, 8)), 'Estimated vs Actual')

  y = addMeta(doc, y, [
    ['Created', formatDate(po.created_at)],
    ['Created By', creatorName || '—'],
  ])

  var headers = ['#', 'Item', 'Vendor', 'Qty Ord', 'Qty Purch', 'Est Cost', 'Actual Cost', 'Variance', '%']
  var rows = items.map(function (it, idx) {
    var diff = (it.actual_cost_paise || 0) - (it.estimated_cost_paise || 0)
    var pct = it.estimated_cost_paise ? Math.round((diff / it.estimated_cost_paise) * 100) : 0
    return [
      idx + 1,
      titleCase(it.item_name),
      it.vendor_name || '—',
      it.qty_ordered,
      it.actual_qty || '—',
      it.estimated_cost_paise ? formatPaise(it.estimated_cost_paise) : '—',
      it.actual_cost_paise ? formatPaise(it.actual_cost_paise) : '—',
      diff ? (diff > 0 ? '+' : '') + formatPaise(Math.abs(diff)) : '—',
      diff ? (diff > 0 ? '+' : '') + pct + '%' : '—',
    ]
  })

  y = addTable(doc, y, headers, rows, {
    didParseCell: function (data) {
      if (data.section === 'body' && data.column.index === 7) {
        var val = data.cell.raw
        if (typeof val === 'string' && val.indexOf('+') === 0) data.cell.styles.textColor = [200, 0, 0]
        else if (typeof val === 'string' && val.indexOf('-') !== -1 && val !== '—') data.cell.styles.textColor = [0, 150, 0]
      }
    }
  })

  var totalEst = 0; var totalActual = 0
  items.forEach(function (it) { totalEst += (it.estimated_cost_paise || 0); totalActual += (it.actual_cost_paise || 0) })
  var totalVar = totalActual - totalEst
  var totalPct = totalEst > 0 ? Math.round((totalVar / totalEst) * 100) : 0

  doc.setFontSize(10)
  doc.setFont(undefined, 'bold')
  doc.setTextColor(DARK[0], DARK[1], DARK[2])
  doc.text('Estimated: ' + formatPaise(totalEst) + '   |   Actual: ' + formatPaise(totalActual) + '   |   Variance: ' + (totalVar > 0 ? '+' : '') + formatPaise(Math.abs(totalVar)) + ' (' + (totalVar > 0 ? '+' : '') + totalPct + '%)', 14, y)

  await openOrSharePdf(doc, 'Comparison_PO_' + (po.po_number || po.id.slice(0, 8)) + '.pdf')
}

// ═══════════════════════════════════════
// RECEIVING PDF
// ═══════════════════════════════════════
export async function generateReceivingPdf(po, items, creatorName) {
  var doc = newDoc('landscape')
  var y = addHeader(doc, 'Goods Receipt — PO #' + (po.po_number || po.id.slice(0, 8)), 'Receiving Report')

  y = addMeta(doc, y, [
    ['PO Created', formatDate(po.created_at)],
    ['Created By', creatorName || '—'],
  ])

  var headers = ['#', 'Item', 'Vendor', 'Qty Ordered', 'Qty Received', 'Status', 'Receipt']
  var rows = items.map(function (it, idx) {
    var qtyRecd = it.actual_qty || 0
    var status = it.status === 'received' ? 'Received' : it.status === 'purchased' ? 'Pending' : titleCase(it.status)
    if (it.status === 'received' && qtyRecd < it.qty_ordered) status = 'Partial'
    return [
      idx + 1,
      titleCase(it.item_name),
      it.vendor_name || '—',
      it.qty_ordered + ' ' + (it.unit || ''),
      qtyRecd > 0 ? qtyRecd + ' ' + (it.unit || '') : '—',
      status,
      it.receipt_path ? 'Yes' : '—',
    ]
  })

  y = addTable(doc, y, headers, rows)

  var fullyRecd = 0; var partial = 0; var pending = 0
  items.forEach(function (it) {
    if (it.status === 'received') {
      if ((it.actual_qty || 0) < it.qty_ordered) partial++
      else fullyRecd++
    } else { pending++ }
  })

  doc.setFontSize(9)
  doc.setTextColor(DARK[0], DARK[1], DARK[2])
  doc.text('Fully Received: ' + fullyRecd + '   |   Partial: ' + partial + '   |   Pending: ' + pending + '   |   Total Items: ' + items.length, 14, y)

  y = addSignatures(doc, y + 4, ['Received By', 'Verified By'])
  await openOrSharePdf(doc, 'Receiving_PO_' + (po.po_number || po.id.slice(0, 8)) + '.pdf')
}

// ═══════════════════════════════════════
// RECEIVING LIST PDF (all pending items)
// ═══════════════════════════════════════
export async function generateReceivingListPdf(items) {
  var doc = newDoc('landscape')
  var y = addHeader(doc, 'Pending Receiving Report', items.length + ' items awaiting receipt')

  y = addMeta(doc, y, [
    ['Date', new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })],
    ['Total Items', items.length],
  ])

  var headers = ['#', 'Item', 'Category', 'PO #', 'Vendor', 'Qty Ordered', 'Qty Bought', 'Unit', 'Purchased On']
  var rows = items.map(function (it, idx) {
    return [
      idx + 1,
      titleCase(it.item_name),
      it.categories?.name || '—',
      it.po_id ? it.po_id.slice(0, 8) : '—',
      it.vendor_name || '—',
      it.qty_ordered,
      it.actual_qty || '—',
      it.unit || '',
      it.purchased_at ? formatDate(it.purchased_at) : '—',
    ]
  })

  y = addTable(doc, y, headers, rows)

  doc.setFontSize(9)
  doc.setTextColor(DARK[0], DARK[1], DARK[2])
  var totalQty = 0
  items.forEach(function (it) { totalQty += (it.actual_qty || it.qty_ordered || 0) })
  doc.text('Total Qty: ' + totalQty + '   |   Items: ' + items.length, 14, y)

  y = addSignatures(doc, y + 4, ['Store Keeper', 'Verified By'])
  await openOrSharePdf(doc, 'Receiving_Pending_' + new Date().toISOString().split('T')[0] + '.pdf')
}

// ═══════════════════════════════════════
// USERS LIST PDF
// ═══════════════════════════════════════
function userStatusLabel(user) {
  if (user._source === 'approved') return 'Awaiting Sign-in'
  return user.active ? 'Active' : 'Inactive'
}

export async function generateUsersListPdf(users, statusFilterLabel) {
  var doc = newDoc('landscape')
  var subtitle = users.length + ' user' + (users.length !== 1 ? 's' : '') +
    (statusFilterLabel && statusFilterLabel !== 'All' ? '  —  Status: ' + statusFilterLabel : '')
  var y = addHeader(doc, 'Users', subtitle)

  y = addMeta(doc, y, [
    ['Date', new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })],
    ['Total Users', users.length],
  ])

  var headers = ['#', 'Name', 'Email', 'Phone', 'Role', 'LMS', 'Expense Types', 'Categories', 'Perms', 'Status']
  var rows = users.map(function (u, idx) {
    return [
      idx + 1,
      u.name || '—',
      u.email || '—',
      u.phone || '—',
      titleCase(u.role || ''),
      u._source === 'approved' ? '—' : (u.lms_user_id ? 'Y' : 'N'),
      (u.expense_type_ids || []).length,
      (u.category_ids || []).length,
      (u.mobile_permissions || []).length + (u.desktop_permissions || []).length,
      userStatusLabel(u),
    ]
  })

  y = addTable(doc, y, headers, rows, {
    didParseCell: function (data) {
      if (data.section === 'body' && data.column.index === 9) {
        var val = data.cell.raw
        if (val === 'Active') data.cell.styles.textColor = [0, 130, 0]
        else if (val === 'Inactive') data.cell.styles.textColor = [200, 0, 0]
        else if (val === 'Awaiting Sign-in') data.cell.styles.textColor = [30, 80, 190]
      }
    }
  })

  doc.setFontSize(9)
  doc.setTextColor(DARK[0], DARK[1], DARK[2])
  doc.text('Total: ' + users.length, 14, y)

  await openOrSharePdf(doc, 'Users_' + new Date().toISOString().split('T')[0] + '.pdf')
}

// ═══════════════════════════════════════
// STORE REQUISITION PERIOD REPORT PDF
// ═══════════════════════════════════════
// Page 1 is the same summary the on-screen report shows (period, plate
// totals, linked functions, one merged row per department). Every
// department then gets its own page of full detail — this is the one place
// the merge actually gets undone back into individual lines, since that
// level of detail is exactly what a page-1 summary row cannot show.
export async function generateStoreRequisitionReportPdf(report) {
  var doc = newDoc()
  var period = report.dateFrom === report.dateTo ? formatDate(report.dateFrom) : (formatDate(report.dateFrom) + ' – ' + formatDate(report.dateTo))
  var filterLabel = report.linkFilter === 'linked' ? 'Linked' : 'Unlinked'
  // report.groups is already scoped to the on-screen dept/sub-dept filter (if
  // any) -- computed once here so the header, the meta "Total" and the
  // department table's own Total row all agree, instead of the meta line
  // quoting the whole period's total_paise next to a table that only lists
  // the filtered department(s).
  var deptScope = report.deptFilterActive ? ((report.deptFilterName || 'Department') + (report.subDeptFilterName ? ' · ' + report.subDeptFilterName : '')) : null
  var grandTotal = report.groups.reduce(function (s, g) { return s + g.rowTotal }, 0)
  var y = addHeader(doc, 'Store Requisition Report', period + '  ·  ' + filterLabel + ' requisitions  ·  ' + report.reqCount + ' merged' + (deptScope ? '  ·  Filtered to ' + deptScope : ''))

  var ps = report.plateSummary
  y = addMeta(doc, y, [
    [deptScope ? 'Total (' + deptScope + ')' : 'Total', formatPointsPlain(deptScope ? grandTotal : report.totalPaise) + ' pts'],
    ['Booking Plate', ps ? ps.booking : '—'],
    ['Extra Plate', ps ? ps.extra : '—'],
    ['Returned Plate', ps ? ps.balance : '—'],
    ['Actual Plate', ps ? ps.actual : '—'],
  ])

  if (report.linkedEvents && report.linkedEvents.length > 0) {
    doc.setFontSize(9)
    doc.setFont(undefined, 'bold')
    doc.setTextColor(DARK[0], DARK[1], DARK[2])
    doc.text('Linked functions (' + report.linkedEvents.length + ')', 14, y)
    doc.setFont(undefined, 'normal')
    y += 5
    var fnRows = report.linkedEvents.map(function (e) {
      var menu = cateringMenuLabel(e.catering)
      var p = ps && ps.byEvent && ps.byEvent[e.id]
      return [
        (e.event_name || e.client_name || 'Event #' + e.id) + (menu ? ' — Menu: ' + menu : ''),
        e.venue_name || '—',
        e.function_date ? formatDate(e.function_date) : '—',
        p ? p.booking : '—',
        p ? p.extra : '—',
        p ? p.balance : '—',
        p ? p.actual : '—',
      ]
    })
    y = addTable(doc, y, ['Function', 'Venue', 'Date', 'Booked', 'Extra', 'Returned', 'Actual'], fnRows, {
      styles: { fontSize: 7.5, cellPadding: 1.5, textColor: DARK },
      headStyles: { fillColor: BRAND, textColor: [255, 255, 255], fontStyle: 'bold', fontSize: 7.5 },
      columnStyles: {
        3: { halign: 'right', cellWidth: 16 }, 4: { halign: 'right', cellWidth: 14 },
        5: { halign: 'right', cellWidth: 18 }, 6: { halign: 'right', cellWidth: 14 },
      },
    })
  }

  var deptHeaders = ['Department', 'Items', 'Casuals', 'Amount']
  var deptRows = report.groups.map(function (g) {
    return [g.label + (g.rows.length > 1 ? ' (merged ×' + g.rows.length + ')' : ''), g.items.length, g.casuals.length, formatPointsPlain(g.rowTotal)]
  })
  var totalItems = report.groups.reduce(function (s, g) { return s + g.items.length }, 0)
  var totalCasuals = report.groups.reduce(function (s, g) { return s + g.casuals.length }, 0)
  deptRows.push(['Total', totalItems, totalCasuals, formatPointsPlain(grandTotal)])

  addTable(doc, y, deptHeaders, deptRows, {
    didParseCell: function (data) {
      if (data.row.index === deptRows.length - 1) data.cell.styles.fontStyle = 'bold'
    },
  })

  // One page per department — the full, unmerged lines behind each summary row.
  report.groups.forEach(function (g) {
    doc.addPage()
    doc.setFontSize(14)
    doc.setTextColor(DARK[0], DARK[1], DARK[2])
    doc.text(g.label, 14, 18)
    doc.setFontSize(12)
    doc.setTextColor(BRAND[0], BRAND[1], BRAND[2])
    doc.text(formatPointsPlain(g.rowTotal) + ' pts', 196, 18, { align: 'right' })
    var dy = 24
    if (g.rows.length > 1) {
      doc.setFontSize(8)
      doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
      doc.text('Merged from ' + g.rows.length + ' requisition rows', 14, dy)
      dy += 6
    }
    if (g.remarks.length > 0) {
      doc.setFontSize(8)
      doc.setFont(undefined, 'italic')
      doc.setTextColor(GRAY[0], GRAY[1], GRAY[2])
      doc.text('Remarks: ' + g.remarks.join('  ·  '), 14, dy)
      doc.setFont(undefined, 'normal')
      dy += 7
    }
    doc.setDrawColor(BRAND[0], BRAND[1], BRAND[2])
    doc.setLineWidth(0.3)
    doc.line(14, dy, 196, dy)
    dy += 6

    if (g.items.length > 0) {
      doc.setFontSize(9)
      doc.setFont(undefined, 'bold')
      doc.text('Inventory items', 14, dy)
      doc.setFont(undefined, 'normal')
      dy += 3
      var itemRows = g.items.map(function (it) {
        return [it.item_name, it.item_source === 'inventory' ? 'Inventory' : 'Catering Store', it.unit, it.qty, formatPointsPlain(it.rate_paise), formatPointsPlain(it.amount_paise)]
      })
      dy = addTable(doc, dy, ['Item', 'Source', 'Unit', 'Qty', 'Rate', 'Amount'], itemRows)
    }

    if (g.casuals.length > 0) {
      doc.setFontSize(9)
      doc.setFont(undefined, 'bold')
      doc.text('Casual labour', 14, dy)
      doc.setFont(undefined, 'normal')
      dy += 3
      var casualRows = g.casuals.map(function (c) {
        return [c.casual_type, c.qty, formatPointsPlain(c.rate_paise), formatPointsPlain(c.amount_paise)]
      })
      addTable(doc, dy, ['Role', 'Qty', 'Rate', 'Amount'], casualRows)
    }
  })

  await openOrSharePdf(doc, 'Store_Requisition_Report_' + report.dateFrom + '_' + report.dateTo + '.pdf')
}