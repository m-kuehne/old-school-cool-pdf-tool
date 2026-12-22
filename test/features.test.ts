import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFStream, PDFString, degrees } from 'pdf-lib';
import { PAPER_SIZES, chunkRanges, clampMargins, cropAndFit, addInfoOwners, infoOwners, infoStillFits, parseRanges, shapedSize, type PageItem, type SourcePage } from '../src/model';
import { buildPdf, readInfo } from '../src/export';
import { InfoBoxes } from '../src/info';
import { imagePdf } from '../src/load';

const src = (id: string, extra: Partial<SourcePage> = {}): SourcePage =>
  ({ id, kind: 'source', sourceId: 'a', index: 0, rotation: 0, ...extra });

describe('parseRanges', () => {
  it('reads pages, ranges and open ends', () => {
    expect(parseRanges('1-3, 5, 7-', 9)).toEqual([[0, 2], [4, 4], [6, 8]]);
    expect(parseRanges(' 2 – 4 ; 9 ', 9)).toEqual([[1, 3], [8, 8]]);
  });
  it('explains mistakes', () => {
    expect(() => parseRanges('', 5)).toThrow(/at least one/);
    expect(() => parseRanges('1-x', 5)).toThrow(/not a page or range/);
    expect(() => parseRanges('4-2', 5)).toThrow(/backwards/);
    expect(() => parseRanges('0', 5)).toThrow(/outside pages 1 to 5/);
    expect(() => parseRanges('3-6', 5)).toThrow(/outside pages 1 to 5/);
    expect(() => parseRanges('9-', 5)).toThrow(/outside pages 1 to 5/);
  });
});

describe('chunkRanges', () => {
  it('splits into equal parts with a shorter last part', () => {
    expect(chunkRanges(5, 2)).toEqual([[0, 1], [2, 3], [4, 4]]);
    expect(chunkRanges(3, 1)).toEqual([[0, 0], [1, 1], [2, 2]]);
    expect(chunkRanges(3, 0)).toEqual([[0, 0], [1, 1], [2, 2]]);
  });
});

describe('crop and resize model', () => {
  it('keeps at least 20 pt of the page', () => {
    const m = clampMargins({ t: 500, r: 0, b: 500, l: 10 }, 100, 300);
    expect(m.t + m.b).toBeCloseTo(280);
    expect(m.l).toBe(10);
  });
  it('orients the new paper like the trimmed page', () => {
    expect(shapedSize([842, 595], undefined, 'A5')).toEqual([PAPER_SIZES.A5[1], PAPER_SIZES.A5[0]]);
    expect(shapedSize([595, 842], { t: 10, r: 5, b: 10, l: 5 })).toEqual([585, 822]);
  });
  it('sets, replaces and removes the effect, without touching other pages', () => {
    const pages: PageItem[] = [src('a'), src('b'), { id: 'c', kind: 'blank', width: 595, height: 842, rotation: 0 }];
    const base = () => [595, 842] as const;
    const once = cropAndFit(pages, new Set(['a', 'c']), { t: 10, r: 0, b: 0, l: 0 }, 'A4', base);
    expect(once[0]).toMatchObject({ crop: { t: 10 }, fit: 'A4' });
    expect(once[1]).toBe(pages[1]);
    expect(once[2]).toMatchObject({ width: PAPER_SIZES.A4[0], height: PAPER_SIZES.A4[1] }); // trimmed, then resized to A4
    const again = cropAndFit(once, new Set(['a']), { t: 10, r: 0, b: 0, l: 0 }, 'A4', base);
    expect(again[0]).toBe(once[0]);
    const undone = cropAndFit(once, new Set(['a']), { t: 0, r: 0, b: 0, l: 0 }, undefined, base);
    expect(undone[0]).not.toHaveProperty('crop');
    expect(undone[0]).not.toHaveProperty('fit');
  });
});

describe('export of cropped and resized pages', () => {
  async function onePage(size: [number, number], rotate = 0) {
    const d = await PDFDocument.create();
    const p = d.addPage(size);
    p.drawText('x', { x: 20, y: 20 });
    if (rotate) p.setRotation(degrees(rotate));
    return PDFDocument.load(await d.save());
  }

  it('crops with a crop box, mapping margins through the page\'s own rotation', async () => {
    const a = await onePage([600, 800], 90); // shown as 800 × 600
    // As shown: trim 10 at the top and 40 on the left.
    const bytes = await buildPdf([src('1', { crop: { t: 10, r: 0, b: 0, l: 40 } })], new Map([['a', a]]));
    const page = (await PDFDocument.load(bytes)).getPage(0);
    // /Rotate 90 turns user-space left edge to the top, bottom edge to the left.
    expect(page.getCropBox()).toEqual({ x: 10, y: 40, width: 590, height: 760 });
    expect(page.getRotation().angle).toBe(90);
  });

  it('resizes onto new paper in the shown orientation', async () => {
    const a = await onePage([600, 800], 90); // shown landscape
    const bytes = await buildPdf([src('1', { fit: 'A4', rotation: 90 })], new Map([['a', a]]));
    const page = (await PDFDocument.load(bytes)).getPage(0);
    const { width, height } = page.getSize();
    expect([Math.round(width), Math.round(height)]).toEqual([842, 595]); // landscape A4, own rotation baked in
    expect(page.getRotation().angle).toBe(90); // only the user's rotation remains
  });

  it('removes metadata when asked', async () => {
    const d = await PDFDocument.create();
    const p = d.addPage([200, 200]);
    p.node.set(PDFName.of('PieceInfo'), d.context.obj({ App: { Private: 'secret' } }));
    p.node.set(PDFName.of('LastModified'), d.context.obj('D:20240101'));
    const a = await PDFDocument.load(await d.save());
    const bytes = await buildPdf([src('1')], new Map([['a', a]]), { stripMetadata: true });
    const out = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(out.getProducer()).toBeUndefined();
    expect(out.getCreator()).toBeUndefined();
    expect(out.getCreationDate()).toBeUndefined();
    expect(out.getPage(0).node.get(PDFName.of('PieceInfo'))).toBeUndefined();
    expect(out.getPage(0).node.get(PDFName.of('LastModified'))).toBeUndefined();
    expect(out.catalog.get(PDFName.of('Metadata'))).toBeUndefined();
    expect(new TextDecoder('latin1').decode(bytes)).not.toMatch(/secret|pdf-lib|old-school-cool/);
    expect(out.getPage(0).node).toBeInstanceOf(PDFDict);
  });
});

describe('when typed document info is offered again', () => {
  const from = (sourceId: string) => src(`p-${sourceId}`, { sourceId });
  const blank = (id: string): PageItem => ({ id, kind: 'blank', width: 1, height: 1, rotation: 0 });
  it('needs every file it was typed for', () => {
    expect(infoStillFits(infoOwners([from('a')]), [from('b'), from('a')])).toBe(true); // file added, reordered
    expect(infoStillFits(infoOwners([from('a')]), [from('b')])).toBe(false);
    expect(infoStillFits(infoOwners([from('a'), from('b')]), [from('b')])).toBe(false);
  });
  it('still needs the earlier owners after typing in another box', () => {
    const owners = addInfoOwners(addInfoOwners(null, [blank('1')]), [blank('1'), from('a')]);
    expect(infoStillFits(owners, [blank('1'), from('a')])).toBe(true);
    expect(infoStillFits(owners, [from('a')])).toBe(false);
  });
  it('needs the same pages when all are blank', () => {
    expect(infoStillFits(infoOwners([blank('1')]), [blank('1'), from('a')])).toBe(true);
    expect(infoStillFits(infoOwners([blank('1')]), [blank('2')])).toBe(false);
  });
});

describe('readInfo', () => {
  it('reads text in both notations, on one line, and skips what is missing, empty or damaged', async () => {
    const d = await PDFDocument.create({ updateMetadata: false });
    d.addPage([100, 100]);
    expect(readInfo(d)).toEqual({});
    d.setTitle('Räksmörgås 日本');
    const info = d.context.lookup(d.context.trailerInfo.Info) as PDFDict;
    info.set(PDFName.of('Author'), PDFString.of('A\\nB'));
    info.set(PDFName.of('Subject'), PDFString.of(' '));
    info.set(PDFName.of('Keywords'), PDFName.of('NotText'));
    const loaded = await PDFDocument.load(await d.save(), { updateMetadata: false });
    expect(readInfo(loaded)).toEqual({ title: 'Räksmörgås 日本', author: 'A B' });
    info.set(PDFName.of('Title'), PDFString.of('\u00ef\u00bb\u00bfZo\u00c3\u00ab')); // UTF-8 bytes
    info.set(PDFName.of('Author'), PDFHexString.fromText('\u200b\u2060'));
    info.set(PDFName.of('Subject'), PDFHexString.fromText('\u001ben-US\u001ba\u200bb\u2800\ufffa      c'));
    expect(readInfo(d)).toEqual({ title: 'Zoë', subject: 'ab c' });
  });
});

describe('document info boxes', () => {
  const page = (sourceId: string) => src(`p-${sourceId}`, { sourceId });
  const [A, B, C] = ['a', 'b', 'c'].map(page);
  const files: Record<string, { title?: string; author?: string }> = { a: { title: 'TA', author: 'Ann' }, b: { title: 'TB' }, c: {} };
  const boxes = (list: PageItem[], strip = false) => {
    const b = new InfoBoxes((id) => ({ name: `${id}.pdf`, info: files[id] }));
    b.open(list, list);
    if (!strip) b.setStrip(false);
    return b;
  };

  it('shows a file\'s info only while metadata is kept, from the first file that has any', () => {
    expect(boxes([C, A, B], true).value('title')).toBe('');
    expect(boxes([C, A, B]).value('title')).toBe('TA');
    expect(boxes([C, B, A]).value('title')).toBe('TB');
  });
  it('drops everything that came from a file when metadata is removed again, edited or retyped', () => {
    const b = boxes([A]);
    b.type('title', 'TAx'); b.type('title', 'TA'); b.type('author', 'Ann B'); b.type('subject', 'mine');
    b.setStrip(true);
    expect(b.infoFor([A])).toEqual({ title: '', author: '', subject: 'mine', keywords: '' });
  });
  it('keeps typed text through both settings', () => {
    const b = boxes([A], true);
    b.type('title', 'Mine'); b.setStrip(false);
    expect([b.value('title'), b.value('author')]).toEqual(['Mine', 'Ann']);
    b.type('title', 'Mine 2'); b.setStrip(true);
    expect(b.value('title')).toBe('Mine 2');
  });
  it('keeps emptied boxes empty for fewer pages, until the setting changes', () => {
    const b = boxes([A, B]);
    b.type('author', ''); b.type('title', 'Both');
    b.open([A], [A, B]);
    expect([b.value('title'), b.value('author')]).toEqual(['TA', '']);
    b.setStrip(true); b.setStrip(false);
    expect(b.value('author')).toBe('Ann');
  });
  it('writes a file\'s info only to parts with its pages, and typed text to all', () => {
    const b = boxes([A, B]);
    b.type('subject', 'mine');
    expect(b.infoFor([A])).toMatchObject({ title: 'TA', subject: 'mine' });
    expect(b.infoFor([B])).toEqual({ title: '', author: '', subject: 'mine', keywords: '' });
    expect(b.note(true)).toContain('Filled in from “a.pdf”');
    b.type('title', 'New'); b.type('author', 'Me');
    expect(b.note(true)).toContain('Your changes replace the info from “a.pdf”');
    expect(b.infoFor([B]).title).toBe('');
    b.type('title', ''); b.type('author', '');
    expect(b.note(true)).toContain('in place of the info from “a.pdf” goes only into parts');
  });
  it('goes back to removing metadata for a different document', () => {
    const b = boxes([A]);
    b.open([B], [A, B]);
    expect([b.strip, b.value('title')]).toEqual([false, 'TB']); // same document, other selection
    b.open([B], [B]);
    expect([b.strip, b.value('title')]).toEqual([true, '']);
  });
});

describe('document info typed by the user', () => {
  const blank: PageItem = { id: 'b', kind: 'blank', width: 100, height: 100, rotation: 0 };
  const info = { title: ' Räksmörgås 日本 ', author: 'A. Writer', subject: ' \u200b ', keywords: 'one, two words, three' };
  const infoKeys = (d: PDFDocument) => (d.context.lookup(d.context.trailerInfo.Info) as PDFDict | undefined)?.keys().map((k) => k.decodeText()).sort();

  it('is the only document info when existing metadata is removed', async () => {
    const out = await PDFDocument.load(await buildPdf([blank], new Map(), { stripMetadata: true, info }), { updateMetadata: false });
    expect(out.getTitle()).toBe('Räksmörgås 日本');
    expect(out.getAuthor()).toBe('A. Writer');
    expect(out.getKeywords()).toBe('one, two words, three');
    expect(infoKeys(out)).toEqual(['Author', 'Keywords', 'Title']); // no blank subject, app name or dates
  });

  it('is added to the app name and dates otherwise', async () => {
    const out = await PDFDocument.load(await buildPdf([blank], new Map(), { info }), { updateMetadata: false });
    expect(infoKeys(out)).toEqual(['Author', 'CreationDate', 'Creator', 'Keywords', 'ModDate', 'Producer', 'Title']);
  });

  it('writes no info at all when nothing is typed, and never the original\'s', async () => {
    const d = await PDFDocument.create();
    d.addPage([100, 100]);
    d.setTitle('ORIGINAL');
    const a = await PDFDocument.load(await d.save(), { updateMetadata: false });
    const out = await PDFDocument.load(await buildPdf([src('1')], new Map([['a', a]]), { stripMetadata: true, info: { title: '', author: ' ' } }), { updateMetadata: false });
    expect(out.context.trailerInfo.Info).toBeUndefined();
    const titled = await PDFDocument.load(await buildPdf([src('1')], new Map([['a', a]]), { info: { author: 'New' } }), { updateMetadata: false });
    expect(titled.getTitle()).toBeUndefined();
  });
});

describe('imagePdf', () => {
  it('makes one page with the picture\'s proportions, fitted to A4', async () => {
    // 1 × 1 red PNG
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
    const out = await PDFDocument.load(await imagePdf(png, 'png'));
    expect(out.getPageCount()).toBe(1);
    const { width, height } = out.getPage(0).getSize();
    expect([Math.round(width), Math.round(height)]).toEqual([595, 595]);
  });
});

describe('install as an app', async () => {
  const { CSP, MANIFEST, serviceWorkerSource } = await import('../vite.config');
  it('only allows the manifest from this site', () => {
    expect(CSP).toContain("manifest-src 'self'");
    expect(JSON.stringify(MANIFEST)).not.toMatch(/https?:|\/\//);
  });
  it('generates a worker that only handles this site\'s own files', () => {
    const sw = serviceWorkerSource(['./assets/a.js', './pdfjs/wasm/x.wasm'], 'abc');
    expect(sw).toContain("new URL(request.url).origin !== self.location.origin) return");
    expect(sw).toContain('"./assets/a.js"');
    expect(sw.replace(/^\/\/.*$/gm, '')).not.toMatch(/https?:|\b(importScripts|postMessage|sync|push|message)\b/);
    expect(sw).not.toContain('skipWaiting'); // an open window never mixes old and new files
    expect(serviceWorkerSource(['./a.js'], 'v1')).not.toBe(serviceWorkerSource(['./a.js'], 'v2'));
  });
});

describe('links and comments in exported pages', () => {
  async function linked() {
    const d = await PDFDocument.create();
    const pages = [1, 2, 3, 4].map((n) => { const p = d.addPage([300, 300]); p.drawText(`SECRET${n}`, { x: 20, y: 20 }); return p; });
    const link = d.context.register(d.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 50, 50], Dest: [pages[1].ref, 'Fit'] }));
    const note = d.context.register(d.context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [60, 0, 80, 20], T: PDFString.of('Author Name'), M: PDFString.of('D:20190101'), Contents: PDFString.of('hi') }));
    const reply = d.context.register(d.context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 1, 1], IRT: note }));
    pages[3].node.set(PDFName.of('Annots'), d.context.obj([link, note]));
    pages[2].node.set(PDFName.of('Annots'), d.context.obj([reply]));
    return PDFDocument.load(await d.save());
  }
  const pageObjects = (doc: PDFDocument) => doc.context.enumerateIndirectObjects()
    .filter(([, o]) => o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('Page')).length;
  const annots = (doc: PDFDocument, i: number) =>
    (doc.getPage(i).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.asArray() ?? []).map((r) => doc.context.lookup(r) as PDFDict);
  const page = (index: number): SourcePage => src(String(index), { index });

  it('does not carry pages that were left out, and drops links to them', async () => {
    const a = await linked();
    const out = await PDFDocument.load(await buildPdf([page(3)], new Map([['a', a]]), { stripMetadata: true }));
    expect(out.getPageCount()).toBe(1);
    expect(pageObjects(out)).toBe(1);
    const left = annots(out, 0);
    expect(left.map((x) => x.get(PDFName.of('Subtype'))?.toString())).toEqual(['/Text']);
    expect(left[0].get(PDFName.of('T'))).toBeUndefined();
    expect(left[0].get(PDFName.of('M'))).toBeUndefined();
    expect(left[0].get(PDFName.of('P'))).toBe(out.getPage(0).ref);
  });

  it('re-points links to the exported copy of their target page', async () => {
    const a = await linked();
    const out = await PDFDocument.load(await buildPdf([page(1), page(3)], new Map([['a', a]])));
    expect(pageObjects(out)).toBe(2);
    const link = annots(out, 1).find((x) => x.get(PDFName.of('Subtype')) === PDFName.of('Link'))!;
    const dest = link.lookup(PDFName.of('Dest'), PDFArray);
    expect(dest.get(0)).toBe(out.getPage(0).ref);
    expect(annots(out, 1).find((x) => x.get(PDFName.of('Subtype')) === PDFName.of('Text'))!.get(PDFName.of('T'))).toBeDefined(); // kept without strip
  });

  it('cuts reply links to comments that were left out', async () => {
    const a = await linked();
    const out = await PDFDocument.load(await buildPdf([page(2)], new Map([['a', a]])));
    expect(annots(out, 0)[0].get(PDFName.of('IRT'))).toBeUndefined();
    expect(pageObjects(out)).toBe(1);
  });
});

describe('resources shared between pages', () => {
  // Two pages drawing different pictures, sharing one resource dictionary (common in real PDFs).
  async function shared() {
    const d = await PDFDocument.create();
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
    const [img1, img2] = [await d.embedPng(png), await d.embedPng(png)];
    const p1 = d.addPage([200, 200]); p1.drawImage(img1, { x: 0, y: 0, width: 50, height: 50 });
    const p2 = d.addPage([200, 200]); p2.drawImage(img2, { x: 0, y: 0, width: 50, height: 50 });
    await d.flush();
    const xobjects = d.context.obj({});
    for (const p of [p1, p2]) {
      const own = p.node.lookup(PDFName.of('Resources'), PDFDict).lookup(PDFName.of('XObject'), PDFDict);
      for (const [k, v] of own.entries()) xobjects.set(k, v);
    }
    const res = d.context.register(d.context.obj({ XObject: xobjects }));
    for (const p of [p1, p2]) p.node.set(PDFName.of('Resources'), res);
    return { doc: await PDFDocument.load(await d.save()), secret: img2.ref };
  }
  const images = (doc: PDFDocument) => doc.context.enumerateIndirectObjects()
    .filter(([, o]) => o instanceof PDFStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')).length;

  it('keeps only the pictures the exported page draws', async () => {
    const { doc } = await shared();
    const all = images(doc); // each picture may come with a transparency mask
    expect(all).toBeGreaterThanOrEqual(2);
    for (const fit of [undefined, 'A4'] as const) {
      const out = await PDFDocument.load(await buildPdf([src('1', { index: 0, fit })], new Map([['a', doc]])));
      expect(images(out)).toBe(all / 2);
    }
    const both = await PDFDocument.load(await buildPdf([src('1', { index: 0 }), src('2', { index: 1 })], new Map([['a', doc]])));
    expect(images(both)).toBe(all);
  });
});
