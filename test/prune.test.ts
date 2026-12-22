// Pictures and fonts of pages that are left out must not travel along in an export,
// and pages that are kept must keep everything they draw.
import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFStream, PDFString, StandardFonts, type PDFObject } from 'pdf-lib';
import { buildPdf } from '../src/export';
import { nameTokens, unpredict } from '../src/prune';
import type { SourcePage } from '../src/model';

const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
const page = (index: number, extra: Partial<SourcePage> = {}): SourcePage => ({ id: `p${index}`, kind: 'source', sourceId: 'a', index, rotation: 0, ...extra });

/** One entry per image: '/yes' for the secret picture of page 2 (and only its own mask is unmarked). */
const imageMarks = (doc: PDFDocument) => doc.context.enumerateIndirectObjects()
  .filter(([, o]) => o instanceof PDFStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'))
  .map(([, o]) => String((o as PDFStream).dict.get(PDFName.of('Secret')) ?? 'keep'));

/**
 * Two pages sharing one resource dictionary. Page 1 draws picture ImK through
 * `draw1`; page 2 draws the secret picture ImS. `extra` adds entries to the
 * shared dictionary and may return the shared ref's users.
 */
async function sharedDoc(draw1: string, extra: (d: PDFDocument, shared: PDFRef) => Record<string, Record<string, PDFObject>> = () => ({})) {
  const d = await PDFDocument.create();
  const keep = await d.embedPng(PNG);
  const secret = await d.embedPng(PNG);
  const font = await d.embedFont(StandardFonts.Helvetica);
  await d.flush();
  (d.context.lookup(secret.ref) as PDFStream).dict.set(PDFName.of('Secret'), PDFName.of('yes'));
  const ctx = d.context;
  const shared = ctx.nextRef();
  const more = extra(d, shared);
  ctx.assign(shared, ctx.obj({
    ...more,
    XObject: { ImK: keep.ref, ImS: secret.ref, ...(more.XObject ?? {}) },
    Font: { F1: font.ref, ...(more.Font ?? {}) },
  }));
  const p1 = d.addPage([400, 400]);
  p1.node.set(PDFName.of('Resources'), shared);
  p1.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(draw1)));
  const p2 = d.addPage([400, 400]);
  p2.node.set(PDFName.of('Resources'), shared);
  p2.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('q 300 0 0 200 10 10 cm /ImS Do Q BT /F1 20 Tf 10 300 Td (PAGE2) Tj ET')));
  return { doc: await PDFDocument.load(await d.save()), d };
}

/** The kept picture (with its transparency mask) is there; the secret one and its mask are not. */
function expectOnlyKept(doc: PDFDocument) {
  const marks = imageMarks(doc);
  expect(marks).not.toContain('/yes');
  expect(marks.length).toBe(KEPT_IMAGES);
}
const KEPT_IMAGES = 2; // a picture with transparency is stored as an image plus a mask

async function exportFirst(doc: PDFDocument, extra: Partial<SourcePage> = {}) {
  return PDFDocument.load(await buildPdf([page(0, extra)], new Map([['a', doc]]), { stripMetadata: true }));
}
const variants: Partial<SourcePage>[] = [{}, { fit: 'A4' }, { crop: { t: 10, r: 10, b: 10, l: 10 } }];

describe('resources of left-out pages', () => {
  it('drops them from the page itself', async () => {
    const { doc } = await sharedDoc('q 100 0 0 100 10 10 cm /ImK Do Q');
    expect(imageMarks(doc)).toContain('/yes');
    for (const v of variants) expectOnlyKept(await exportFirst(doc, v));
  });

  it('drops them from a Type3 font that uses the shared dictionary', async () => {
    const { doc } = await sharedDoc('q 100 0 0 100 10 10 cm /ImK Do Q BT /T3 50 Tf 200 200 Td (a) Tj ET', (d, shared) => {
      const ctx = d.context;
      const glyph = ctx.register(ctx.stream('1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f'));
      return { Font: { T3: ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0], CharProcs: { a: glyph }, Encoding: { Type: 'Encoding', Differences: [97, 'a'] }, FirstChar: 97, LastChar: 97, Widths: [1000], Resources: shared })) } };
    });
    for (const v of variants) expectOnlyKept(await exportFirst(doc, v));
  });

  it('drops them from a soft mask group that uses the shared dictionary', async () => {
    const { doc } = await sharedDoc('q /GS1 gs 100 0 0 100 10 10 cm /ImK Do Q', (d, shared) => {
      const ctx = d.context;
      const g = ctx.register(ctx.stream('0 0 400 400 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 400, 400], Group: { S: 'Transparency', CS: 'DeviceGray' }, Resources: shared }));
      return { ExtGState: { GS1: ctx.obj({ Type: 'ExtGState', SMask: { Type: 'Mask', S: 'Luminosity', G: g } }) } };
    });
    for (const v of variants) expectOnlyKept(await exportFirst(doc, v));
  });

  it('drops them from an annotation appearance that uses the shared dictionary', async () => {
    const { doc: base } = await sharedDoc('q 100 0 0 100 10 10 cm /ImK Do Q');
    const ctx = base.context;
    const shared = base.getPage(0).node.get(PDFName.of('Resources'))!;
    const ap = ctx.register(ctx.stream('BT /F1 12 Tf 0 0 Td (STAMP) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 30], Resources: shared }));
    base.getPage(0).node.set(PDFName.of('Annots'), ctx.obj([ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Stamp', Rect: [50, 300, 150, 330], AP: { N: ap } }))]));
    const doc = await PDFDocument.load(await base.save());
    for (const v of variants) expectOnlyKept(await exportFirst(doc, v));
  });

  it('keeps what a form without its own resources borrows from the page', async () => {
    const { doc } = await sharedDoc('/Fm1 Do', (d) => ({
      XObject: { Fm1: d.context.register(d.context.stream('q 100 0 0 100 10 10 cm /ImK Do Q BT /F1 24 Tf 10 200 Td (X) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 400, 400] })) },
    }));
    for (const v of variants) {
      const out = await exportFirst(doc, v);
      expectOnlyKept(out);
      expect(out.context.enumerateIndirectObjects().some(([, o]) => String(o).includes('/Helvetica'))).toBe(true);
    }
  });

  it('reads drawing instructions stored with a PNG predictor', async () => {
    const { doc } = await predictorDoc();
    expectOnlyKept(await exportFirst(doc));
  });

  it('keeps resources whose names use raw bytes 0x80–0xFF', async () => {
    const d = await PDFDocument.create();
    const img = await d.embedPng(PNG);
    await d.flush();
    const name = 'Im\x85\xA0k';
    const p = d.addPage([100, 100]);
    p.node.set(PDFName.of('Resources'), d.context.obj({ XObject: { [name]: img.ref } }));
    const bytes = Uint8Array.from(`q 50 0 0 50 0 0 cm /${name} Do Q`, (c) => c.charCodeAt(0));
    p.node.set(PDFName.of('Contents'), d.context.register(PDFRawStream.of(d.context.obj({}), bytes)));
    const doc = await PDFDocument.load(await d.save());
    expect(imageMarks(await exportFirst(doc)).length).toBe(KEPT_IMAGES);
  });

  it('resizes a page whose instructions use a PNG predictor without losing its content', async () => {
    const { doc } = await predictorDoc();
    const out = await exportFirst(doc, { fit: 'A5' });
    expectOnlyKept(out);
  });
});

/** Page 1's instructions stored Flate + PNG "Up" predictor; page 2 draws the secret picture. */
async function predictorDoc() {
  const text = new TextEncoder().encode('q 100 0 0 100 10 10 cm /ImK Do Q'.padEnd(40, ' '));
  const cols = 10;
  const rows: number[] = [];
  for (let r = 0; r < text.length / cols; r++) {
    rows.push(2);
    for (let c = 0; c < cols; c++) rows.push((text[r * cols + c] - (r ? text[(r - 1) * cols + c] : 0)) & 255);
  }
  const { d } = await sharedDoc('');
  d.getPage(0).node.set(PDFName.of('Contents'), d.context.register(PDFRawStream.of(d.context.obj({ Filter: 'FlateDecode', DecodeParms: { Predictor: 12, Columns: cols } }), deflateSync(Uint8Array.from(rows)))));
  return { doc: await PDFDocument.load(await d.save()) };
}

describe('layers and metadata', () => {
  it('keeps layers, and which of them are hidden', async () => {
    const d = await PDFDocument.create();
    const ctx = d.context;
    const shown = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Shown') }));
    const hidden = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Hidden') }));
    const unused = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Other page') }));
    d.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [shown, hidden, unused], D: { OFF: [hidden] } }));
    const p = d.addPage([100, 100]);
    p.node.set(PDFName.of('Resources'), ctx.obj({ Properties: { L1: shown, L2: hidden } }));
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/OC /L1 BDC 0 0 10 10 re f EMC /OC /L2 BDC 20 20 10 10 re f EMC')));
    const p2 = d.addPage([100, 100]);
    p2.node.set(PDFName.of('Resources'), ctx.obj({ Properties: { L3: unused } }));
    p2.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/OC /L3 BDC 0 0 10 10 re f EMC')));
    const doc = await PDFDocument.load(await d.save());
    const out = await exportFirst(doc);
    const props = out.catalog.lookup(PDFName.of('OCProperties'), PDFDict);
    const name = (r: PDFObject) => (out.context.lookup(r) as PDFDict).lookup(PDFName.of('Name'), PDFString).decodeText();
    expect(props.lookup(PDFName.of('OCGs'), PDFArray).asArray().map(name).sort()).toEqual(['Hidden', 'Shown']);
    expect(props.lookup(PDFName.of('D'), PDFDict).lookup(PDFName.of('OFF'), PDFArray).asArray().map(name)).toEqual(['Hidden']);
    expect(String(out.context.enumerateIndirectObjects().map(([, o]) => String(o)))).not.toContain('OSCVisible');
  });

  it('removes metadata from embedded graphics too', async () => {
    const d = await PDFDocument.create();
    const ctx = d.context;
    const form = ctx.register(ctx.stream('0 0 10 10 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 10, 10], PieceInfo: { App: { Private: PDFString.of('SECRET') } }, LastModified: PDFString.of('D:2019') }));
    const p = d.addPage([100, 100]);
    p.node.set(PDFName.of('Resources'), ctx.obj({ XObject: { Fm: form } }));
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/Fm Do')));
    const doc = await PDFDocument.load(await d.save());
    for (const fit of [undefined, 'A4'] as const) {
      const out = await exportFirst(doc, fit ? { fit } : {});
      const all = out.context.enumerateIndirectObjects().map(([, o]) => (o instanceof PDFStream ? String(o.dict) : String(o))).join('\n');
      expect(all).not.toMatch(/PieceInfo|LastModified|SECRET/);
    }
  });
});

describe('metadata in the saved bytes', () => {
  it('leaves no XMP, attachment dates or layer creator info in the file', async () => {
    const d = await PDFDocument.create();
    const ctx = d.context;
    const xmp = (who: string) => ctx.register(ctx.stream(`<x:xmpmeta>${who}</x:xmpmeta>`, { Type: 'Metadata', Subtype: 'XML' }));
    const layer = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('L'), Usage: { CreatorInfo: { Creator: PDFString.of('LAYER-AUTHOR'), Subtype: 'Artwork' } } }));
    d.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [layer], D: {} }));
    const form = ctx.register(ctx.stream('0 0 10 10 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 10, 10], Metadata: xmp('FORM-XMP') }));
    const file = ctx.register(ctx.stream('attached', { Type: 'EmbeddedFile', Params: { CreationDate: PDFString.of('D:20190101-ATTACHDATE') } }));
    const attach = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'FileAttachment', Rect: [0, 0, 10, 10], FS: { Type: 'Filespec', F: PDFString.of('a.txt'), EF: { F: file } } }));
    const p = d.addPage([100, 100]);
    p.node.set(PDFName.of('Metadata'), xmp('PAGE-XMP'));
    p.node.set(PDFName.of('Annots'), ctx.obj([attach]));
    p.node.set(PDFName.of('Resources'), ctx.obj({ XObject: { Fm: form }, Properties: { L: layer } }));
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/OC /L BDC /Fm Do EMC')));
    const doc = await PDFDocument.load(await d.save());
    for (const extra of [{}, { fit: 'A4' as const }]) {
      const bytes = await buildPdf([page(0, extra)], new Map([['a', doc]]), { stripMetadata: true, });
      const text = new TextDecoder('latin1').decode(bytes);
      const out = await PDFDocument.load(bytes);
      const all = text + out.context.enumerateIndirectObjects().map(([, o]) => (o instanceof PDFStream ? new TextDecoder('latin1').decode(o.getContents()) + String(o.dict) : String(o))).join('');
      expect(all).not.toMatch(/XMP|ATTACHDATE|LAYER-AUTHOR|xmpmeta/);
    }
  });
});

describe('layers of pages used more than once', () => {
  it('lists each source layer once', async () => {
    const d = await PDFDocument.create();
    const ctx = d.context;
    const layer = ctx.register(ctx.obj({ Type: 'OCG', Name: PDFString.of('Only') }));
    d.catalog.set(PDFName.of('OCProperties'), ctx.obj({ OCGs: [layer], D: { OFF: [layer] } }));
    const p = d.addPage([100, 100]);
    p.node.set(PDFName.of('Resources'), ctx.obj({ Properties: { L: layer } }));
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/OC /L BDC 0 0 10 10 re f EMC')));
    const doc = await PDFDocument.load(await d.save());
    const list = [page(0), { ...page(0), id: 'b' }, { ...page(0), id: 'c', fit: 'A5' as const }];
    const out = await PDFDocument.load(await buildPdf(list, new Map([['a', doc]])));
    const props = out.catalog.lookup(PDFName.of('OCProperties'), PDFDict);
    expect(props.lookup(PDFName.of('OCGs'), PDFArray).size()).toBe(1);
    expect(props.lookup(PDFName.of('D'), PDFDict).lookup(PDFName.of('OFF'), PDFArray).size()).toBe(1);
    const ocgs = out.context.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('OCG'));
    expect(ocgs.length).toBe(1);
    // The source file in memory is left unchanged.
    expect(String(doc.context.lookup(layer))).not.toContain('OSC');
  });
});

describe('prune helpers', () => {
  it('finds resource names, including escaped ones', () => {
    const names = nameTokens(new TextEncoder().encode('q /Im1 Do /F#201 12 Tf /GS0 gs [/Pattern] cs Q'));
    expect([...names]).toEqual(expect.arrayContaining(['Im1', 'F 1', 'GS0', 'Pattern']));
  });
  it('undoes PNG predictors (Sub, Up, Average, Paeth)', async () => {
    const d = await PDFDocument.create();
    const parms = d.context.obj({ Predictor: 15, Columns: 3 });
    // rows: [1 2 3] with None, [1 1 1] Sub → 1 2 3, Up of [0 0 0] → 1 2 3, Paeth 0 → 1 2 3
    const data = Uint8Array.from([0, 1, 2, 3, 1, 1, 1, 1, 2, 0, 0, 0, 4, 0, 0, 0]);
    expect([...unpredict(data, parms)!]).toEqual([1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3]);
  });
});

describe('actions and attachments', () => {
  it('drops form actions, article threads and signatures that could carry other pages along', async () => {
    const d = await PDFDocument.create();
    const ctx = d.context;
    const S = (s: string) => PDFString.of(s);
    const p1 = d.addPage([200, 200]);
    const p2 = d.addPage([200, 200]);
    const field2 = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: S('salary'), V: S('SECRET-VALUE'), Rect: [0, 0, 10, 10], P: p2.ref }));
    p2.node.set(PDFName.of('Annots'), ctx.obj([field2]));
    const thread = ctx.register(ctx.obj({ Type: 'Thread', I: { Author: S('THREAD-AUTHOR') } }));
    const annots = [
      ctx.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Btn', Rect: [0, 0, 10, 10], A: { S: 'ResetForm', Fields: [field2] } }),
      ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10], A: { S: 'Hide', T: field2 } }),
      ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10], A: { S: 'Thread', D: thread } }),
      ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10], AA: { E: { S: 'SubmitForm', Fields: [field2] } } }),
      ctx.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Sig', Rect: [0, 0, 10, 10], M: S('D:2017WIDGETDATE'), V: { Type: 'Sig', Name: S('SIGNER-NAME') } }),
      ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10], A: { S: 'URI', URI: S('https://example.org/') } }),
    ].map((a) => ctx.register(a));
    p1.node.set(PDFName.of('Annots'), ctx.obj(annots));
    p1.node.set(PDFName.of('AA'), ctx.obj({ O: { S: 'ResetForm', Fields: [field2] } }));
    const doc = await PDFDocument.load(await d.save());
    const out = await exportFirst(doc);
    const all = out.context.enumerateIndirectObjects().map(([, o]) => String(o)).join('\n');
    expect(all).not.toMatch(/SECRET-VALUE|salary|THREAD-AUTHOR|SIGNER-NAME|WIDGETDATE|ResetForm|SubmitForm/);
    expect(all).toContain('https://example.org/'); // simple actions stay
  });

  it('removes the stored dates of attached files, also without /Type', async () => {
    const d = await PDFDocument.create();
    const ctx = d.context;
    const file = ctx.register(ctx.stream('attached', { Params: { ModDate: PDFString.of('D:2019-ATTACHDATE') } }));
    const p = d.addPage([100, 100]);
    p.node.set(PDFName.of('Annots'), ctx.obj([ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'FileAttachment', Rect: [0, 0, 10, 10], FS: { Type: 'Filespec', F: PDFString.of('a.txt'), EF: { F: file } } }))]));
    const doc = await PDFDocument.load(await d.save());
    const out = await exportFirst(doc);
    const all = out.context.enumerateIndirectObjects().map(([, o]) => (o instanceof PDFStream ? String(o.dict) : String(o))).join('\n');
    expect(all).not.toContain('ATTACHDATE');
    expect(all).toContain('a.txt'); // the attachment itself stays, as the README says
  });

  it('does not follow links into the tag structure or keep presentation steps', async () => {
    const d = await PDFDocument.create();
    const ctx = d.context;
    const p1 = d.addPage([200, 200]);
    const p2 = d.addPage([200, 200]);
    const root = ctx.nextRef();
    const elem2 = ctx.register(ctx.obj({ Type: 'StructElem', S: 'Figure', P: root, Pg: p2.ref, Alt: PDFString.of('SECRET-ALT') }));
    const elem1 = ctx.register(ctx.obj({ Type: 'StructElem', S: 'P', P: root, Pg: p1.ref }));
    ctx.assign(root, ctx.obj({ Type: 'StructTreeRoot', K: [elem1, elem2] }));
    d.catalog.set(PDFName.of('StructTreeRoot'), root);
    const link = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10], A: { S: 'GoTo', D: [p1.ref, 'Fit'], SD: [elem1] } }));
    p1.node.set(PDFName.of('Annots'), ctx.obj([link]));
    p1.node.set(PDFName.of('PresSteps'), ctx.obj({ Type: 'NavNode', NA: { S: 'JavaScript', JS: PDFString.of('SECRET-SCRIPT') } }));
    const doc = await PDFDocument.load(await d.save());
    const out = await exportFirst(doc);
    const all = out.context.enumerateIndirectObjects().map(([, o]) => String(o)).join('\n');
    expect(all).not.toMatch(/SECRET-ALT|SECRET-SCRIPT|StructElem/);
    expect(all).toContain('/Link'); // the link itself stays, pointing at the kept page
  });

  it('handles related files, collection items, prepress links and odd /Type values', async () => {
    const d = await PDFDocument.create();
    const ctx = d.context;
    const S = (x: string) => PDFString.of(x);
    const main = ctx.register(ctx.stream('main', { Params: { ModDate: S('D:2019-MAINDATE') } }));
    const related = ctx.register(ctx.stream('rel', { Params: { ModDate: S('D:2019-RELDATE') } }));
    const fs = ctx.obj({ Type: 'Filespec', F: S('a.txt'), EF: { F: main }, RF: { F: ctx.register(ctx.obj([S('b.txt'), related])) }, CI: ctx.register(ctx.obj({ Type: 'CollectionItem', Author: S('CI-AUTHOR') })) });
    const img = ctx.register(ctx.stream('\x80', { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, BitsPerComponent: 8, ColorSpace: 'DeviceGray', OPI: { '1.3': { F: S('C:/Users/someone/hires.tif') } } }));
    const p = d.addPage([100, 100]);
    p.node.set(PDFName.of('Annots'), ctx.obj([
      ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'FileAttachment', Rect: [0, 0, 10, 10], FS: fs })),
      ctx.register(ctx.obj({ Type: S('Annot'), Subtype: S('Text'), Rect: [0, 0, 10, 10], T: S('ODD-AUTHOR') })), // strings where names belong
    ]));
    p.node.set(PDFName.of('Resources'), ctx.obj({ XObject: { I: img } }));
    p.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/I Do')));
    const doc = await PDFDocument.load(await d.save());
    const out = await exportFirst(doc);
    const all = out.context.enumerateIndirectObjects().map(([, o]) => (o instanceof PDFStream ? String(o.dict) : String(o))).join('\n');
    expect(all).not.toMatch(/MAINDATE|RELDATE|CI-AUTHOR|hires\.tif/);
    expect(all).toContain('b.txt'); // related files stay, without their dates
  });
});
