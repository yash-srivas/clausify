const PDFDocument = require('pdfkit');
const path = require('node:path');

const NAVY = '#10243B';
const INK = '#23364C';
const MUTED = '#4F6276';
const ACCENT = '#236660';
const RULE = '#D4DEE7';
const PAPER = '#F2F6FA';
const MARGIN = 49;
const MAX_REPORT = 16 * 1024 * 1024;
const MAX_PAGES = 350;

function configuredFont(setting, fallback) {
  const value = process.env[setting];
  if (!value) return fallback;
  if (!path.isAbsolute(value)) throw new Error('Report font path must be absolute');
  return value;
}

function createLayout({ title, date, documentRef, version, organization }) {
  const doc = new PDFDocument({ size: 'A4', margin: MARGIN, bufferPages: true, info: {
    Title: `Clausify | ${title}`, Author: 'Clausify', Subject: 'Confidential final contract risk assessment and review',
    Keywords: 'Clausify, confidential, legal review, final dossier', CreationDate: new Date(date), ModDate: new Date(date),
  } });
  const regular = configuredFont('FINAL_REPORT_FONT_FILE', 'Helvetica');
  const bold = configuredFont('FINAL_REPORT_BOLD_FONT_FILE', regular === 'Helvetica' ? 'Helvetica-Bold' : regular);
  const width = doc.page.width - MARGIN * 2;
  const bottom = () => doc.page.height - MARGIN;
  const page = () => doc.bufferedPageRange().count;
  doc.on('pageAdded', () => {
    if (page() > MAX_PAGES) throw new Error('Final report exceeded the allowed page count');
  });
  let size = 0;
  const parts = [];
  const bytes = new Promise((resolve, reject) => {
    doc.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_REPORT) return doc.destroy(new Error('Final report exceeded the storage limit'));
      parts.push(chunk);
    });
    doc.once('error', reject);
    doc.once('end', () => resolve(Buffer.concat(parts)));
  });
  const entries = [];
  const line = (y, color = RULE) => doc.save().lineWidth(0.7).strokeColor(color).moveTo(MARGIN, y)
    .lineTo(MARGIN + width, y).stroke().restore();
  const ensure = height => { if (doc.y + height > bottom()) doc.addPage(); };
  function text(value, { size = 10.5, color = INK, strong = false, gap = 3, indent = 0 } = {}) {
    doc.font(strong ? bold : regular).fontSize(size).fillColor(color)
      .text(String(value ?? 'Not recorded'), MARGIN + indent, doc.y, { width: width - indent, lineGap: 2.7 });
    doc.y += gap;
  }
  function field(label, value, { exact = false } = {}) {
    ensure(39);
    text(label, { size: 9, strong: true, color: ACCENT, gap: 3 });
    text(value == null || value === '' ? 'Not recorded' : value, { indent: exact ? 9 : 0, gap: 8 });
  }
  function heading(title, id) {
    ensure(90);
    if (id) {
      entries.push({ title, id, page: page() });
      doc.addNamedDestination(id, 'XYZ', null, doc.y, null);
      doc.outline.addItem(title);
    }
    line(doc.y);
    doc.y += 12;
    text(title, { size: id ? 19 : 14, strong: true, color: NAVY, gap: 9 });
  }
  function cover() {
    doc.rect(0, 0, doc.page.width, 22).fill(NAVY);
    doc.y = 80;
    doc.roundedRect(MARGIN, doc.y, 29, 29, 5).fill(ACCENT);
    doc.font(bold).fontSize(18).fillColor('#FFFFFF').text('C', MARGIN + 8, 83, { lineBreak: false });
    doc.y = 86;
    text('CLAUSIFY  /  LEGAL REVIEW', { size: 12, color: NAVY, strong: true, indent: 42 });
    doc.y = 153;
    text('CONTRACT RISK ASSESSMENT', { size: 25, strong: true, color: NAVY });
    text('& FINAL REVIEW DOSSIER', { size: 25, strong: true, color: NAVY, gap: 26 });
    text(title, { size: 19, color: INK, gap: 20 });
    line(doc.y);
    doc.y += 15;
    field('Organization', organization);
  }
  function table(columns, rows) {
    function row(values, header, alternate) {
      const widths = columns.map(([, fraction]) => width * fraction);
      doc.font(header ? bold : regular).fontSize(9);
      const options = w => ({ width: w - 13, lineGap: 1.5 });
      const height = Math.max(...values.map((value, i) => doc.heightOfString(value, options(widths[i])))) + 13;
      if (!header && doc.y + height > bottom()) {
        doc.addPage();
        row(columns.map(([label]) => label), true, false);
      }
      const y = doc.y;
      if (header || alternate) doc.rect(MARGIN, y, width, height).fill(header ? NAVY : PAPER);
      let x = MARGIN;
      values.forEach((value, i) => {
        doc.font(header ? bold : regular).fontSize(9).fillColor(header ? '#FFFFFF' : INK)
          .text(value, x + 6, y + 6, options(widths[i]));
        x += widths[i];
      });
      doc.y = y + height;
    }
    ensure(75);
    row(columns.map(([label]) => label), true, false);
    rows.forEach((values, index) => row(values.map(String), false, index % 2 === 0));
    doc.y += 14;
  }
  function toc() {
    doc.addPage();
    return page() - 1;
  }
  function qrBlock(pngBuffer, titleText, subtitleText) {
    if (!pngBuffer) return;
    ensure(106);
    const y = doc.y + 4;
    doc.roundedRect(MARGIN, y, width, 92, 6).fillAndStroke(PAPER, RULE);
    doc.image(pngBuffer, MARGIN + 10, y + 10, { width: 72, height: 72 });
    doc.font(bold).fontSize(9.5).fillColor(NAVY).text(titleText, MARGIN + 96, y + 18, { width: width - 110 });
    doc.font(regular).fontSize(8.5).fillColor(MUTED).text(subtitleText, MARGIN + 96, y + 36, { width: width - 110, lineGap: 2 });
    doc.y = y + 102;
  }
  function finish(contentsPage) {
    const count = page();
    doc.switchToPage(contentsPage);
    doc.y = MARGIN + 14;
    heading('Contents');
    for (const item of entries) {
      const y = doc.y;
      doc.font(regular).fontSize(11).fillColor(NAVY)
        .text(item.title, MARGIN, y, { goTo: item.id, lineBreak: false });
      const pageNumber = String(item.page);
      doc.text(pageNumber, MARGIN + width - doc.widthOfString(pageNumber), y, { lineBreak: false, goTo: item.id });
      doc.y = y + 28;
      line(doc.y - 7);
    }
    doc.y += 10;
    text('Section links open the corresponding page or position in supported PDF viewers.', { color: MUTED });
    for (let i = 0; i < count; i++) {
      doc.switchToPage(i);
      const footer = doc.page.height - 29;
      line(footer - 6);
      doc.font(regular).fontSize(8).fillColor(MUTED);
      doc.text(`CONFIDENTIAL  /  ${documentRef}  /  v${version}`, MARGIN, footer, { lineBreak: false });
      const pageLabel = `Page ${i + 1} of ${count}`;
      doc.text(pageLabel, MARGIN + width - doc.widthOfString(pageLabel), footer, { lineBreak: false });
      if (i > 0) {
        doc.text('CLAUSIFY  /  CONTRACT RISK ASSESSMENT', MARGIN, 26, { lineBreak: false });
        line(39);
      }
    }
    doc.end();
    return bytes;
  }
  return { cover, toc, newPage: () => doc.addPage(), heading, text, field, table, qrBlock, finish,
    abort: () => doc.destroy() };
}

module.exports = { createLayout, MAX_REPORT };
