import { Text } from 'konva/lib/shapes/Text';
import { connectorPoints, type BoardObject } from '../shared/board';
import { boardFont, stickyLineHeight, stickyPadding } from './board-text';
import { arrowLayout } from './viewport';

export type BoardExportFormat = 'png' | 'svg' | 'pdf';

const xml = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function label(text: string, x: number, y: number, width: number, fontSize: number,
  options: { height?: number; centered?: boolean; bold?: boolean; lineHeight?: number } = {}) {
  const { height, centered, bold, lineHeight = 1 } = options;
  const fontFamily = centered ? 'monospace' : boardFont;
  const node = new Text({
    text, width: Math.max(1, width), height, fontSize, fontFamily, lineHeight,
    fontStyle: bold ? 'bold' : 'normal', ellipsis: height !== undefined,
  });
  const lines = node.textArr.map((line, index) =>
    `<tspan x="${centered ? x + width / 2 : x}" y="${y + fontSize * (index * lineHeight + 0.85)}">${xml(line.text)}</tspan>`).join('');
  node.destroy();
  return `<text fill="#172438" font-family="${fontFamily}" font-size="${fontSize}" font-weight="${bold ? 700 : 400}" text-anchor="${centered ? 'middle' : 'start'}" xml:space="preserve">${lines}</text>`;
}

function boardSvg(objects: BoardObject[], name: string) {
  if (!objects.length) throw new Error('Add at least one object before exporting.');
  const byId = new Map(objects.map((object) => [object.id, object]));
  const directed = new Set(objects.map(({ startId, endId }) => `${startId}:${endId}`));
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  const include = (x: number, y: number, w: number, h: number) => {
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, x + w); bottom = Math.max(bottom, y + h);
  };
  const frames: string[] = [], arrows: string[] = [], shapes: string[] = [];
  for (const object of objects) {
    const { x, y, w, h, type, text, architectureKind: kind } = object;
    if (type === 'connector') {
      const bend = object.startId && object.endId && directed.has(`${object.endId}:${object.startId}`) ? 24 : 0;
      const { points: [a, b, c, d, e, f, g, i], labelX, labelY } = arrowLayout(connectorPoints(object, byId), bend);
      include(Math.min(a, c, e, g), Math.min(b, d, f, i),
        Math.max(a, c, e, g) - Math.min(a, c, e, g), Math.max(b, d, f, i) - Math.min(b, d, f, i));
      if (text) include(labelX, labelY, 120, 26);
      arrows.push(`<path d="M${a} ${b} C${c} ${d} ${e} ${f} ${g} ${i}" fill="none" stroke="#64748b" stroke-width="1.5" marker-end="url(#arrow)"/>` +
        label(text, labelX, labelY, 120, 11, { centered: true, height: 26 }));
      continue;
    }
    include(x, y, w, h);
    const rect = (fill: string, stroke: string, extra = '') =>
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="5" fill="${fill}" stroke="${stroke}" ${extra}/>`;
    if (type === 'frame') {
      frames.push(rect('#f5f6fc', '#a8aed0', 'stroke-dasharray="6 4"') +
        label(text, x + 10, y + 8, w - 20, 15, { height: 19, bold: true }));
      continue;
    }
    const background = type === 'text' ? '' : type === 'ellipse'
      ? `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" fill="#e1e8ff" stroke="#6472b5"/>`
      : rect(type === 'sticky' ? '#fff1aa' : kind === 'database' ? '#edf8ee' : kind ? '#f9fafa' : '#f0f3ff', '#a8aed0');
    const line = type === 'sticky' ? stickyLineHeight : 1;
    shapes.push(background + label(text, x + stickyPadding, y + stickyPadding, w - 2 * stickyPadding,
      kind ? 12 : 15, { height: Math.max(1, h - 2 * stickyPadding - (kind ? 15 : 0)), lineHeight: line, bold: !!kind }) +
      (kind && h >= 40 ? label(kind, x + 10, y + h - 20, w - 20, 11, { height: 15 }) : ''));
  }
  const pad = 24;
  const width = Math.ceil(right - left + 2 * pad), height = Math.ceil(bottom - top + 2 * pad);
  if (!Number.isFinite(width) || !Number.isFinite(height)) throw new Error('This board is too large to export.');
  const svg = (outputWidth: number, outputHeight: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${outputWidth}" height="${outputHeight}" viewBox="0 0 ${width} ${height}">` +
    `<title>${xml(name)}</title><defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="8" refY="4" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0 L8 4 L0 8 Z" fill="#64748b"/></marker></defs>` +
    `<rect width="100%" height="100%" fill="white"/><g transform="translate(${pad - left} ${pad - top})">${frames.join('')}${arrows.join('')}${shapes.join('')}</g></svg>`;
  return { svg, width, height };
}

async function rasterize(blob: Blob, width: number, height: number) {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('The browser could not create the export canvas.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function exportBoard(objects: BoardObject[], name: string, format: BoardExportFormat) {
  const { svg, width, height } = boardSvg(objects, name);
  const svgBlob = (w: number, h: number) => new Blob([svg(w, h)], { type: 'image/svg+xml;charset=utf-8' });
  let blob: Blob;
  if (format === 'svg') blob = svgBlob(width, height);
  else {
    const scale = Math.min(2, 4096 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const canvas = await rasterize(svgBlob(w, h), w, h);
    if (format === 'pdf') {
      const { jsPDF } = await import('jspdf');
      const margin = 24;
      const pdf = new jsPDF({ orientation: width > height ? 'landscape' : 'portrait', unit: 'pt' });
      pdf.setProperties({ title: name });
      const pageWidth = pdf.internal.pageSize.getWidth(), pageHeight = pdf.internal.pageSize.getHeight();
      const scale = Math.min((pageWidth - 2 * margin) / canvas.width, (pageHeight - 2 * margin) / canvas.height);
      const w = canvas.width * scale, h = canvas.height * scale;
      pdf.addImage(canvas, 'PNG', (pageWidth - w) / 2, (pageHeight - h) / 2, w, h);
      blob = pdf.output('blob');
    } else {
      blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => {
        if (value) resolve(value);
        else reject(new Error('The browser could not encode the PNG.'));
      }, 'image/png'));
    }
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'Mirro board'}.${format}`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
