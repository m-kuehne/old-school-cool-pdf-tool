// Pure page-model logic. No DOM, no PDF libraries — easy to test and audit.

export type Rotation = 0 | 90 | 180 | 270;

export interface SourcePage {
  id: string;
  kind: 'source';
  sourceId: string;
  /** 0-based page index inside the source PDF */
  index: number;
  /** Extra rotation applied by the user (on top of the page's own rotation) */
  rotation: Rotation;
  /** Margins trimmed off, in points, as the page is shown before user rotation */
  crop?: Margins;
  /** Paper size the (cropped) page is scaled to fit, keeping its orientation */
  fit?: PaperName;
}

/** Top, right, bottom, left in PDF points. */
export interface Margins { t: number; r: number; b: number; l: number }

export interface BlankPage {
  id: string;
  kind: 'blank';
  /** Size in PDF points (1 pt = 1/72 inch), before user rotation */
  width: number;
  height: number;
  rotation: Rotation;
}

export type PageItem = SourcePage | BlankPage;

let counter = 0;
export const newId = (): string => `p${++counter}`;

/** Move the pages with the given ids so they land at `toIndex` (an insertion
 *  index in the *current* array), keeping their relative order. */
export function movePages(pages: PageItem[], ids: ReadonlySet<string>, toIndex: number): PageItem[] {
  const moving = pages.filter((p) => ids.has(p.id));
  if (moving.length === 0) return pages;
  const rest: PageItem[] = [];
  let insertAt = 0;
  pages.forEach((p, i) => {
    if (i === toIndex) insertAt = rest.length;
    if (!ids.has(p.id)) rest.push(p);
  });
  if (toIndex >= pages.length) insertAt = rest.length;
  return [...rest.slice(0, insertAt), ...moving, ...rest.slice(insertAt)];
}

/** Move the selected pages so the first of them ends up at 1-based `position`
 *  in the resulting document (keeps their relative order). */
export function moveToPosition(pages: PageItem[], ids: ReadonlySet<string>, position: number): PageItem[] {
  const moving = pages.filter((p) => ids.has(p.id));
  if (!moving.length) return pages;
  const rest = pages.filter((p) => !ids.has(p.id));
  const at = Math.max(0, Math.min(rest.length, Math.round(position) - 1));
  return [...rest.slice(0, at), ...moving, ...rest.slice(at)];
}

export function deletePages(pages: PageItem[], ids: ReadonlySet<string>): PageItem[] {
  return pages.filter((p) => !ids.has(p.id));
}

export function rotatePages(pages: PageItem[], ids: ReadonlySet<string>, delta: 90 | -90): PageItem[] {
  return pages.map((p) =>
    ids.has(p.id) ? { ...p, rotation: (((p.rotation + delta) % 360) + 360) % 360 as Rotation } : p,
  );
}

export function insertPages(pages: PageItem[], at: number, items: PageItem[]): PageItem[] {
  const i = Math.max(0, Math.min(at, pages.length));
  return [...pages.slice(0, i), ...items, ...pages.slice(i)];
}

/** Simple undo/redo history over immutable page arrays. */
export class History {
  private past: PageItem[][] = [];
  private future: PageItem[][] = [];
  constructor(public current: PageItem[] = [], private limit = 200) {}

  commit(next: PageItem[]): void {
    if (next === this.current) return;
    this.past.push(this.current);
    if (this.past.length > this.limit) this.past.shift();
    this.current = next;
    this.future = [];
  }
  undo(): boolean {
    const prev = this.past.pop();
    if (!prev) return false;
    this.future.push(this.current);
    this.current = prev;
    return true;
  }
  redo(): boolean {
    const next = this.future.pop();
    if (!next) return false;
    this.past.push(this.current);
    this.current = next;
    return true;
  }
  get canUndo(): boolean { return this.past.length > 0; }
  /** Every page list still reachable through undo/redo, including the current one. */
  *allStates(): Iterable<PageItem[]> {
    yield* this.past;
    yield this.current;
    yield* this.future;
  }
  get canRedo(): boolean { return this.future.length > 0; }
}

// ---- Paper sizes (in points) ----------------------------------------------
const MM = 72 / 25.4;
export const PAPER_SIZES = {
  A3: [297 * MM, 420 * MM],
  A4: [210 * MM, 297 * MM],
  A5: [148 * MM, 210 * MM],
  Letter: [612, 792],
  Legal: [612, 1008],
} as const satisfies Record<string, readonly [number, number]>;
export type PaperName = keyof typeof PAPER_SIZES;
export const isPaperName = (v: unknown): v is PaperName => typeof v === 'string' && Object.hasOwn(PAPER_SIZES, v);
export const mmToPt = (mm: number): number => mm * MM;
export const ptToMm = (pt: number): number => pt / MM;

/** Removes invisible direction and format marks, which could make a name display differently from what it is. */
export const stripInvisible = (s: string): string => s.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '');

/** What typed document info belongs to: the files these pages come from, or the pages themselves if all are blank. */
export function infoOwners(list: readonly PageItem[]): string[] {
  const files = new Set(list.flatMap((p) => (p.kind === 'source' ? [`file:${p.sourceId}`] : [])));
  return files.size ? [...files] : list.map((p) => `page:${p.id}`);
}

/** After more typing: what was typed before keeps its owners, and the current pages are added. */
export const addInfoOwners = (before: readonly string[] | null, list: readonly PageItem[]): string[] =>
  [...new Set([...(before ?? []), ...infoOwners(list)])];

/** Whether info typed for `owners` may be offered for `list`: only if everything it was typed for is still in there. */
export function infoStillFits(owners: readonly string[], list: readonly PageItem[]): boolean {
  const now = new Set(list.flatMap((p) => [`page:${p.id}`, ...(p.kind === 'source' ? [`file:${p.sourceId}`] : [])]));
  return owners.every((o) => now.has(o));
}

/** Turn user input into a safe file name (without extension).
 *  Removes characters that are invalid on Windows, macOS or Linux. */
export function cleanFileName(name: string, fallback: string): string {
  const cleaned = stripInvisible(name)
    .trim()
    .replace(/\.pdf$/i, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/^\.+/, '')
    .slice(0, 180)
    .trim();
  return cleaned || fallback;
}

// ---- Crop and resize ------------------------------------------------------
/** Smallest side a page may keep after cropping, in points (about 7 mm). */
export const MIN_SIDE = 20;

const isZero = (m: Margins) => !m.t && !m.r && !m.b && !m.l;
const sameMargins = (a: Margins | undefined, b: Margins | undefined) =>
  (!a || isZero(a)) && (!b || isZero(b)) ? true
    : !!a && !!b && (['t', 'r', 'b', 'l'] as const).every((k) => Math.abs(a[k] - b[k]) < 0.01);

/** Margins clamped so at least MIN_SIDE remains in each direction. */
export function clampMargins(m: Margins, w: number, h: number): Margins {
  const fix = (a: number, b: number, total: number): [number, number] => {
    a = Math.max(0, a); b = Math.max(0, b);
    const room = Math.max(0, total - MIN_SIDE);
    if (a + b <= room) return [a, b];
    const k = room / (a + b);
    return [a * k, b * k];
  };
  const [t, b] = fix(m.t, m.b, h);
  const [l, r] = fix(m.l, m.r, w);
  return { t, r, b, l };
}

/** Paper size oriented like a w × h page (landscape stays landscape). */
export function orientPaper(paper: PaperName, w: number, h: number): [number, number] {
  const [pw, ph] = PAPER_SIZES[paper];
  return w > h ? [ph, pw] : [pw, ph];
}

/**
 * Size after crop and resize, before user rotation. `base` is the page as shown
 * (own /Rotate applied). Blank pages are resized directly instead (see cropAndFit).
 */
export function shapedSize(base: readonly [number, number], crop?: Margins, fit?: PaperName): [number, number] {
  let [w, h] = base;
  if (crop) { w -= crop.l + crop.r; h -= crop.t + crop.b; }
  return fit ? orientPaper(fit, w, h) : [w, h];
}

/**
 * Applies new crop margins and paper size to the selected pages, replacing any
 * earlier crop/resize. `baseSize` gives a source page's shown size. Blank pages
 * simply change size. Zero margins and no paper remove the effect again.
 * Pages that would not change are returned as the same objects.
 */
export function cropAndFit(
  pages: PageItem[], ids: ReadonlySet<string>, margins: Margins, fit: PaperName | undefined,
  baseSize: (p: SourcePage) => readonly [number, number],
): PageItem[] {
  return pages.map((p) => {
    if (!ids.has(p.id)) return p;
    if (p.kind === 'blank') {
      const m = clampMargins(margins, p.width, p.height);
      const [w, h] = shapedSize([p.width, p.height], m, fit);
      return Math.abs(w - p.width) < 0.01 && Math.abs(h - p.height) < 0.01 ? p : { ...p, width: w, height: h };
    }
    const [w, h] = baseSize(p);
    const m = clampMargins(margins, w, h);
    if (sameMargins(m, p.crop) && fit === p.fit) return p;
    const { crop: _c, fit: _f, ...rest } = p;
    return { ...rest, ...(isZero(m) ? {} : { crop: m }), ...(fit ? { fit } : {}) };
  });
}

// ---- Split ----------------------------------------------------------------
/**
 * Parses "1-3, 5, 7-9" into 0-based [start, end] ranges (inclusive) for a
 * document of `count` pages. Throws an Error with a readable message.
 */
export function parseRanges(text: string, count: number): [number, number][] {
  const parts = text.split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('Enter at least one page range, for example 1-3, 4-10.');
  return parts.map((part) => {
    const m = /^(\d+)\s*(?:[-–]\s*(\d+)?)?$/.exec(part);
    if (!m) throw new Error(`“${part}” is not a page or range.`);
    const a = Number(m[1]);
    const b = m[2] !== undefined ? Number(m[2]) : part.includes('-') || part.includes('–') ? count : a;
    if (a < 1 || a > count || b > count) throw new Error(`“${part}” is outside pages 1 to ${count}.`);
    if (b < a) throw new Error(`“${part}” runs backwards. Write the smaller page number first.`);
    return [a - 1, b - 1];
  });
}

/** Ranges of `size` pages each covering a document of `count` pages. */
export function chunkRanges(count: number, size: number): [number, number][] {
  const n = Math.max(1, Math.floor(size));
  const out: [number, number][] = [];
  for (let i = 0; i < count; i += n) out.push([i, Math.min(count, i + n) - 1]);
  return out;
}
