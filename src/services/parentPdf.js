/**
 * EnrollIQ — small PDF builders for parent downloads (attendance report, report card, fee receipt, hall ticket).
 * Save as:  D:\enrooliq\CMR\backend\src\services\parentPdf.js        Needs:  npm i pdfkit
 */
const PDFDocument = require('pdfkit')

function start(res, filename, school, title, subtitle) {
  const doc = new PDFDocument({ size: 'A4', margin: 40 })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/[^\w.\-]/g, '_')}"`)
  doc.pipe(res)
  doc.rect(0, 0, doc.page.width, 78).fill('#4F46E5')
  doc.fillColor('#fff').fontSize(18).font('Helvetica-Bold').text(school || 'School', 40, 20, { width: doc.page.width - 80 })
  doc.fontSize(11).font('Helvetica').text(title, 40, 46)
  doc.fillColor('#111').font('Helvetica').fontSize(10)
  doc.y = 96
  if (subtitle) { doc.fontSize(10).fillColor('#555').text(subtitle); doc.moveDown(0.6) }
  doc.fillColor('#111')
  return doc
}
function kv(doc, pairs) {
  for (const [k, v] of pairs) {
    if (v == null || v === '') continue
    doc.font('Helvetica-Bold').text(`${k}: `, { continued: true }).font('Helvetica').text(String(v))
  }
  doc.moveDown(0.6)
}
function table(doc, headers, rows, widths) {
  const x0 = 40
  const rowH = 20
  const draw = (cells, bold, fill) => {
    if (doc.y + rowH > doc.page.height - 50) { doc.addPage(); doc.y = 50 }
    const y = doc.y
    if (fill) doc.rect(x0, y - 3, widths.reduce((a, b) => a + b, 0), rowH).fill(fill)
    doc.fillColor('#111').font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(10)
    let x = x0
    cells.forEach((c, i) => { doc.text(String(c ?? '—'), x + 4, y, { width: widths[i] - 8, height: rowH - 4, ellipsis: true, lineBreak: false }); x += widths[i] })
    doc.y = y + rowH
  }
  draw(headers, true, '#EEF2FF')
  rows.forEach((r, i) => draw(r, false, i % 2 ? '#FAFAFA' : null))
  doc.moveDown(0.5)
}
function footer(doc) {
  doc.fontSize(8).fillColor('#888').text(`Generated on ${new Date().toLocaleDateString('en-IN')} · computer-generated, no signature required`, 40, doc.page.height - 40, { align: 'center', width: doc.page.width - 80 })
  doc.end()
}
module.exports = { start, kv, table, footer }