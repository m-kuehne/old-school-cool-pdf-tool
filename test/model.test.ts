import { describe, expect, it } from 'vitest';
import { PDFDocument, degrees } from 'pdf-lib';
import { History, PAPER_SIZES, isPaperName, stripInvisible, deletePages, insertPages, movePages, moveToPosition, cleanFileName, rotatePages, type PageItem } from '../src/model';
import { buildPdf } from '../src/export';

const src = (id: string, index: number): PageItem => ({ id, kind: 'source', sourceId: 's1', index, rotation: 0 });
const ids = (p: PageItem[]) => p.map((x) => x.id).join('');
const five = () => ['a', 'b', 'c', 'd', 'e'].map((id, i) => src(id, i));

describe('movePages', () => {
  it('moves a single page forward and backward', () => {
    expect(ids(movePages(five(), new Set(['a']), 3))).toBe('bcade');
    expect(ids(movePages(five(), new Set(['d']), 0))).toBe('dabce');
    expect(ids(movePages(five(), new Set(['b']), 5))).toBe('acdeb');
  });
  it('moves a non-contiguous group and keeps its order', () => {
    expect(ids(movePages(five(), new Set(['a', 'c']), 5))).toBe('bdeac');
    expect(ids(movePages(five(), new Set(['e', 'b']), 0))).toBe('beacd');
    expect(ids(movePages(five(), new Set(['a', 'e']), 2))).toBe('baecd');
  });
  it('is a no-op when dropping onto itself', () => {
    expect(ids(movePages(five(), new Set(['c']), 2))).toBe('abcde');
    expect(ids(movePages(five(), new Set(['c']), 3))).toBe('abcde');
  });
});

describe('moveToPosition', () => {
  it('places the first selected page at the given position', () => {
    expect(ids(moveToPosition(five(), new Set(['d', 'e']), 1))).toBe('deabc');
    expect(ids(moveToPosition(five(), new Set(['a']), 5))).toBe('bcdea');
    expect(ids(moveToPosition(five(), new Set(['a', 'c']), 2))).toBe('bacde');
    expect(ids(moveToPosition(five(), new Set(['b']), 99))).toBe('acdeb');
    expect(ids(moveToPosition(five(), new Set(['b']), -3))).toBe('bacde');
  });
});

describe('edits', () => {
  it('deletes, inserts and rotates', () => {
    expect(ids(deletePages(five(), new Set(['b', 'd'])))).toBe('ace');
    expect(ids(insertPages(five(), 2, [src('x', 0)]))).toBe('abxcde');
    expect(ids(insertPages(five(), 99, [src('x', 0)]))).toBe('abcdex');
    const r = rotatePages(five(), new Set(['a']), -90);
    expect(r[0].rotation).toBe(270);
    expect(rotatePages(r, new Set(['a']), 90)[0].rotation).toBe(0);
  });
  it('undo / redo', () => {
    const h = new History(five());
    h.commit(deletePages(h.current, new Set(['a'])));
    h.commit(deletePages(h.current, new Set(['b'])));
    expect(ids(h.current)).toBe('cde');
    h.undo();
    expect(ids(h.current)).toBe('bcde');
    h.undo();
    expect(ids(h.current)).toBe('abcde');
    expect(h.canUndo).toBe(false);
    h.redo();
    expect(ids(h.current)).toBe('bcde');
    h.commit(five());
    expect(h.canRedo).toBe(false);
  });
});

describe('buildPdf', () => {
  async function makePdf(n: number, size: [number, number], rotate = 0) {
    const d = await PDFDocument.create();
    for (let i = 0; i < n; i++) {
      const p = d.addPage(size);
      p.drawText(`page ${i + 1}`, { x: 20, y: 20 });
      if (rotate) p.setRotation(degrees(rotate));
    }
    return PDFDocument.load(await d.save());
  }

  it('merges, reorders, inserts blanks and rotates', async () => {
    const a = await makePdf(3, [595, 842]);
    const b = await makePdf(2, [612, 792], 90);
    const pages: PageItem[] = [
      { id: '1', kind: 'source', sourceId: 'b', index: 1, rotation: 90 },
      { id: '2', kind: 'source', sourceId: 'a', index: 2, rotation: 0 },
      { id: '3', kind: 'blank', width: PAPER_SIZES.A5[0], height: PAPER_SIZES.A5[1], rotation: 0 },
      { id: '4', kind: 'source', sourceId: 'a', index: 0, rotation: 270 },
    ];
    const bytes = await buildPdf(pages, new Map([['a', a], ['b', b]]));
    const out = await PDFDocument.load(bytes);
    expect(out.getPageCount()).toBe(4);
    const [p1, p2, p3, p4] = out.getPages();
    expect(p1.getSize()).toEqual({ width: 612, height: 792 });
    expect(p1.getRotation().angle).toBe(180); // 90 own + 90 user
    expect(p2.getSize()).toEqual({ width: 595, height: 842 });
    expect(Math.round(p3.getWidth())).toBe(420);
    expect(p4.getRotation().angle).toBe(270);
  });

  it('writes its own document info, not pdf-lib\'s', async () => {
    const a = await makePdf(1, [595, 842]);
    const bytes = await buildPdf([{ id: '1', kind: 'source', sourceId: 'a', index: 0, rotation: 0 }], new Map([['a', a]]));
    const out = await PDFDocument.load(bytes, { updateMetadata: false });
    expect(out.getProducer()).toMatch(/^old-school-cool-pdf-tool/);
    expect(out.getCreator()).toBe('old-school-cool-pdf-tool');
    expect(out.getCreationDate()).toBeInstanceOf(Date);
  });
});

describe('isPaperName', () => {
  it('accepts only known paper sizes', () => {
    expect(isPaperName('A4')).toBe(true);
    expect(isPaperName('custom')).toBe(false);
    expect(isPaperName('toString')).toBe(false);
    expect(isPaperName(null)).toBe(false);
  });
});

describe('cleanFileName', () => {
  it('removes invalid characters and the extension', () => {
    expect(cleanFileName('  Chopin: Préludes Op. 28.pdf ', 'x')).toBe('Chopin- Préludes Op. 28');
    expect(cleanFileName('a/b\\c?*', 'x')).toBe('a-b-c--');
    expect(cleanFileName('   ', 'fallback')).toBe('fallback');
    expect(cleanFileName('...hidden', 'x')).toBe('hidden');
    expect(cleanFileName('invoice\u202Efdp.exe', 'x')).toBe('invoicefdp.exe');
    expect(cleanFileName('\u200E\u2066', 'fallback')).toBe('fallback');
    expect(stripInvisible('a\u202Eb')).toBe('ab');
  });
});

describe('security policy', async () => {
  const { CSP, SECURITY_HEADERS, securityPlugin } = await import('../vite.config');
  it('blocks other hosts, inline code and HTML injection', () => {
    expect(CSP).toContain("default-src 'none'");
    expect(CSP).toContain("connect-src 'self'");
    expect(CSP).toContain("require-trusted-types-for 'script'");
    expect(CSP).not.toMatch(/'unsafe-inline'|'unsafe-eval'|https?:/);
  });
  it('adds the policy to index.html as a meta tag', () => {
    const hook = securityPlugin().transformIndexHtml;
    expect(typeof hook).toBe('function');
    const tags = (hook as () => unknown)();
    expect(tags).toEqual([expect.objectContaining({ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP } })]);
  });
  it('sends the same policy as a header, plus frame-ancestors', () => {
    expect(SECURITY_HEADERS['Content-Security-Policy']).toBe(`${CSP}; frame-ancestors 'none'`);
  });
});

describe('loadForEditing', async () => {
  const { readFileSync } = await import('node:fs');
  const { loadForEditing } = await import('../src/load');
  const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  it('explains password-protected and owner-encrypted files', async () => {
    for (const name of ['encrypted-user-password.pdf', 'encrypted-owner-only.pdf']) {
      await expect(loadForEditing(fixture(name), name)).rejects.toThrow(/password-protected or encrypted/);
    }
  });
  it('names the file when it is not a PDF', async () => {
    await expect(loadForEditing(new TextEncoder().encode('not a pdf'), 'notes.pdf')).rejects.toThrow('“notes.pdf” could not be read as a PDF.');
  });
  it('opens a normal PDF', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    expect((await loadForEditing(await doc.save(), 'ok.pdf')).getPageCount()).toBe(1);
  });
});
