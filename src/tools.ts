// The "Crop & size" and "Split" dialogs. They work through a small context
// object, so they don't reach into the app's state directly.
import { ExportError, type DocInfo } from './export';
import { $, busy, busyDone, download, nextFrame, plural, toast } from './dom';
import {
  MIN_SIDE, chunkRanges, clampMargins, cleanFileName, cropAndFit, isPaperName, mmToPt, parseRanges, ptToMm,
  type PageItem, type PaperName, type SourcePage,
} from './model';

/** The metadata choices of the Export and Split windows */
export interface MetadataChoice {
  strip: boolean;
  /** The document info for a file made of these pages */
  infoFor(list: PageItem[]): DocInfo;
}

export interface ToolContext {
  pages(): PageItem[];
  selection(): ReadonlySet<string>;
  /** A source page's size as shown, before crop, resize and user rotation */
  baseSize(p: SourcePage): readonly [number, number];
  commit(next: PageItem[]): void;
  build(list: PageItem[], metadata: MetadataChoice): Promise<Uint8Array>;
  /** Default file name without extension, e.g. "report-edited" */
  baseName(): string;
  /** Marks the current pages as saved (no "unsaved work" warning on leaving) */
  saved(list: PageItem[]): void;
}

export const field = (form: HTMLFormElement, name: string) => form.elements.namedItem(name) as HTMLInputElement;
const round1 = (n: number) => Math.round(n * 10) / 10;

// ------------------------------------------------------------ crop & size ----
export function openCropDialog(ctx: ToolContext): void {
  const sel = ctx.selection();
  const first = ctx.pages().find((p) => sel.has(p.id));
  if (!first) { toast('Select the pages to crop or resize first.'); return; }
  const dlg = $<HTMLDialogElement>('#crop-dialog');
  const form = dlg.querySelector('form')!;
  const crop = first.kind === 'source' ? first.crop : undefined;
  for (const k of ['t', 'r', 'b', 'l'] as const) field(form, `m${k}`).value = String(round1(ptToMm(crop?.[k] ?? 0)));
  const fit = first.kind === 'source' ? first.fit ?? 'keep' : 'keep';
  form.querySelector<HTMLInputElement>(`input[name="fit"][value="${fit}"]`)!.checked = true;
  const differ = ctx.pages().some((p) => sel.has(p.id) && (p.kind !== first.kind
    || (p.kind === 'source' && first.kind === 'source' && (p.fit !== first.fit || JSON.stringify(p.crop) !== JSON.stringify(first.crop)))));
  $('#crop-sub').textContent = `${plural(sel.size, 'selected page')}${differ ? ' · showing the first page’s settings; Apply uses them for all' : ''}`;
  dlg.showModal();
  field(form, 'mt').select();
}

export function applyCrop(ctx: ToolContext, form: HTMLFormElement): void {
  const mm = (k: string) => Math.max(0, Math.min(1000, Number(field(form, `m${k}`).value) || 0));
  const margins = { t: mmToPt(mm('t')), r: mmToPt(mm('r')), b: mmToPt(mm('b')), l: mmToPt(mm('l')) };
  const raw = new FormData(form).get('fit');
  const fit: PaperName | undefined = isPaperName(raw) ? raw : undefined;
  const list = ctx.pages();
  const sel = ctx.selection();
  const next = cropAndFit(list, sel, margins, fit, ctx.baseSize);
  if (next.every((p, i) => p === list[i])) return; // nothing changed: no undo step
  ctx.commit(next);
  const reduced = list.some((p) => {
    if (!sel.has(p.id)) return false;
    const [w, h] = p.kind === 'source' ? ctx.baseSize(p) : [p.width, p.height];
    const m = clampMargins(margins, w, h);
    return (['t', 'r', 'b', 'l'] as const).some((k) => Math.abs(m[k] - margins[k]) > 0.01);
  });
  if (reduced) toast(`Margins were reduced on some pages so that at least about ${Math.round(ptToMm(MIN_SIDE))} mm of each page remains.`);
}

// ------------------------------------------------------------------ split ----
export function openSplitDialog(ctx: ToolContext): void {
  const count = ctx.pages().length;
  if (count < 2) { toast('Splitting needs at least two pages.'); return; }
  const dlg = $<HTMLDialogElement>('#split-dialog');
  const form = dlg.querySelector('form')!;
  field(form, 'basename').value = ctx.baseName().replace(/-edited$/, '');
  const every = field(form, 'every'); // may still hold a number from a longer document
  every.value = String(Math.max(1, Math.min(count - 1, Math.floor(Number(every.value)) || 1)));
  field(form, 'ranges').placeholder = `e.g. 1-${Math.ceil(count / 2)}, ${Math.ceil(count / 2) + 1}-${count}`;
  syncSplitForm(ctx, form);
  dlg.showModal();
  dlg.scrollTop = 0; // may still be scrolled down from last time
}

/** Part numbers are zero-padded to the same width, so the files sort in order. */
const partName = (base: string, i: number, parts: number) => `${base}-${String(i + 1).padStart(String(parts).length, '0')}.pdf`;

export function syncSplitForm(ctx: ToolContext, form: HTMLFormElement): void {
  // Doesn't clear a ranges error: reportValidity() focuses the box, which calls this.
  const byRanges = new FormData(form).get('mode') === 'ranges';
  const every = field(form, 'every');
  every.classList.toggle('inactive', byRanges);
  // The box that isn't used must not block saving with its own validation error.
  every.required = !byRanges;
  every.min = byRanges ? '' : '1';
  every.max = byRanges ? '' : String(ctx.pages().length - 1);
  every.step = byRanges ? 'any' : '1';
  field(form, 'ranges').classList.toggle('inactive', !byRanges);
  // Show the real names: "-1.pdf, -2.pdf …" or "-01.pdf, -02.pdf …"
  let parts: number | null = null;
  try {
    const count = ctx.pages().length;
    parts = byRanges ? parseRanges(field(form, 'ranges').value, count).length : chunkRanges(count, Number(field(form, 'every').value) || 1).length;
  } catch { /* invalid ranges: reported on submit */ }
  $('#split-sub').textContent = `${plural(ctx.pages().length, 'page')} → ${parts === null ? '? files' : plural(parts, 'file')}`;
  parts ??= 2; // for the example names below
  $('#split-suffix').textContent = parts > 1 ? `${partName('', 0, parts)} …` : partName('', 0, parts);
  $('#split-every-unit').textContent = Number(field(form, 'every').value) === 1 ? 'page' : 'pages';
}

/** Validates the form; returns the page ranges, or null after showing the problem. */
export function splitRanges(ctx: ToolContext, form: HTMLFormElement): [number, number][] | null {
  const count = ctx.pages().length;
  if (new FormData(form).get('mode') !== 'ranges') return chunkRanges(count, Number(field(form, 'every').value) || 1);
  const input = field(form, 'ranges');
  try {
    input.setCustomValidity('');
    return parseRanges(input.value, count);
  } catch (e) {
    input.setCustomValidity(e instanceof Error ? e.message : String(e));
    input.reportValidity();
    return null;
  }
}

export async function runSplit(ctx: ToolContext, ranges: [number, number][], baseName: string, metadata: MetadataChoice): Promise<void> {
  const list = ctx.pages();
  const base = cleanFileName(baseName, 'document');
  try {
    // Build every part before the first download, so a problem never leaves half a set behind.
    const parts: Uint8Array[] = [];
    for (const [i, [a, b]] of ranges.entries()) {
      busy(`Building part ${i + 1} of ${ranges.length}`, a === b ? `Page ${a + 1}` : `Pages ${a + 1}–${b + 1}`, i / ranges.length);
      await nextFrame();
      parts.push(await ctx.build(list.slice(a, b + 1), metadata));
    }
    for (const [i, bytes] of parts.entries()) {
      busy(`Saving part ${i + 1} of ${ranges.length}`, partName(base, i, ranges.length), 1);
      download(bytes, partName(base, i, ranges.length));
      // A short pause lets the browser register each download separately.
      await new Promise((r) => setTimeout(r, 300));
    }
    toast(`Exported ${plural(ranges.length, 'file')}: ${partName(base, 0, ranges.length)} …`);
    const covered = new Set(ranges.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)));
    if (covered.size === list.length) ctx.saved(list);
  } catch (e) {
    console.error(e);
    toast(e instanceof ExportError ? e.message : 'Splitting failed. See the browser console for details.', 'error', 9000);
  } finally {
    busyDone();
  }
}
