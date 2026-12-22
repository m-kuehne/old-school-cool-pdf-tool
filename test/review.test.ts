// Page boxes as real files have them, and files staying small when pages are resized.
import { describe, expect, it } from 'vitest';
import { PDFDocument, PDFName, PDFStream } from 'pdf-lib';
import { buildPdf } from '../src/export';
import { shownSize, visibleBox } from '../src/pdfobj';
import type { SourcePage } from '../src/model';

const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
const page = (index: number, extra: Partial<SourcePage> = {}): SourcePage => ({ id: `p${index}`, kind: 'source', sourceId: 'a', index, rotation: 0, ...extra });
const none = { t: 0, r: 0, b: 0, l: 0 };

async function withBoxes(boxes: Record<string, number[] | number>) {
  const d = await PDFDocument.create();
  const p = d.addPage([600, 800]);
  p.drawText('x', { x: 20, y: 20 });
  for (const [k, v] of Object.entries(boxes)) p.node.set(PDFName.of(k), d.context.obj(v as number[]));
  return PDFDocument.load(await d.save());
}

describe('visible page area', () => {
  it('never exceeds the media box', async () => {
    const a = await withBoxes({ CropBox: [-50, -50, 700, 700] });
    expect(visibleBox(a.getPage(0))).toEqual({ x: 0, y: 0, width: 600, height: 700 });
    const out = await PDFDocument.load(await buildPdf([page(0, { crop: { ...none, l: 10, t: 20 } })], new Map([['a', a]])));
    expect(out.getPage(0).getCropBox()).toEqual({ x: 10, y: 0, width: 590, height: 680 });
  });
  it('reads boxes with swapped corners', async () => {
    const a = await withBoxes({ MediaBox: [0, 800, 600, 0] });
    expect(shownSize(a.getPage(0))).toEqual([600, 800]);
  });
  it('ignores a crop box outside the page', async () => {
    const a = await withBoxes({ CropBox: [900, 900, 1000, 1000] });
    expect(shownSize(a.getPage(0))).toEqual([600, 800]);
  });
  it('honours UserUnit in sizes and margins', async () => {
    const a = await withBoxes({ UserUnit: 2 });
    expect(shownSize(a.getPage(0))).toEqual([1200, 1600]);
    const out = await PDFDocument.load(await buildPdf([page(0, { crop: { ...none, l: 100 } })], new Map([['a', a]])));
    expect(out.getPage(0).getCropBox()).toEqual({ x: 50, y: 0, width: 550, height: 800 });
  });
});

describe('resized pages', () => {
  it('share pictures instead of storing one copy per page', async () => {
    const d = await PDFDocument.create();
    const img = await d.embedPng(PNG);
    for (let i = 0; i < 5; i++) d.addPage([300, 400]).drawImage(img, { x: 0, y: 0, width: 50, height: 50 });
    const a = await PDFDocument.load(await d.save());
    const images = (doc: PDFDocument) => doc.context.enumerateIndirectObjects()
      .filter(([, o]) => o instanceof PDFStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')).length;
    const list = [0, 1, 2, 3, 4].map((i) => page(i, { fit: i % 2 ? 'A5' : 'A4' }));
    const out = await PDFDocument.load(await buildPdf([...list, { ...page(0), id: 'again' }], new Map([['a', a]])));
    expect(out.getPageCount()).toBe(6);
    expect(images(out)).toBe(images(a));
  });
});
