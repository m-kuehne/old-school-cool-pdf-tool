import './trusted-types'; // must run before pdf.js creates its worker
import './style.css';
import type { PDFDocument } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  History, PAPER_SIZES, deletePages, insertPages, isPaperName, mmToPt, movePages, moveToPosition, newId, cleanFileName, ptToMm, rotatePages,
  shapedSize, stripInvisible,
  type BlankPage, type PageItem, type PaperName, type SourcePage,
} from './model';
import { ExportError, INFO_KEYS, buildPdf, readInfo } from './export';
import { InfoBoxes } from './info';
import { imageFileToPdf, isImageFile, loadForEditing } from './load';
import { icons } from './icons';
import { shownSize } from './pdfobj';
import { $, MOD, busy, busyDone, download, h, isBusy, nextFrame, plural, skeleton, toast, type BusyAction } from './dom';
import { applyCrop, field, openCropDialog, openSplitDialog, runSplit, splitRanges, syncSplitForm, type MetadataChoice, type ToolContext } from './tools';
import { SIZES, ThumbRenderer, isSizeKey, renderPageToBlobUrl, type SizeKey } from './thumbs';
import { buildUi } from './ui';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
// One shared worker for all documents (instead of one per file).
const pdfWorker = new pdfjs.PDFWorker();
// pdf.js decoder files, served from our own origin (see vite.config.ts).
// Absolute, because the pdf.js worker would resolve a relative address from its own folder.
const PDFJS_BASE = new URL(`${import.meta.env.BASE_URL}pdfjs/`, document.baseURI).href;
const PDFJS_OPTIONS = {
  wasmUrl: `${PDFJS_BASE}wasm/`,
  standardFontDataUrl: `${PDFJS_BASE}standard_fonts/`,
  cMapUrl: `${PDFJS_BASE}cmaps/`,
  cMapPacked: true,
  iccUrl: `${PDFJS_BASE}iccs/`,
};

// ---------------------------------------------------------------- state ----
interface Source {
  id: string;
  name: string;
  color: string;
  lib: PDFDocument;
  js: PDFDocumentProxy;
  /** Displayed size of each page in points (own /Rotate already applied) */
  sizes: [number, number][];
}

const COLORS = ['#2f6fdf', '#e0712a', '#1f9d6b', '#8b5bd6', '#d64545', '#c29a12', '#1e9fb5', '#d6508f'];
const sources = new Map<string, Source>();
const history = new History();
let selection = new Set<string>();
let anchorId: string | null = null;
let sourceCounter = 0;

const pages = () => history.current;

// ------------------------------------------------------------- helpers ----
/** Effective (displayed) size of a page item, including user rotation. */
function pageSize(p: PageItem): [number, number] {
  const [w, h0] = p.kind === 'blank' ? [p.width, p.height] : shapedSize(sources.get(p.sourceId)!.sizes[p.index], p.crop, p.fit);
  return p.rotation % 180 === 0 ? [w, h0] : [h0, w];
}

function describeSize([w, h0]: [number, number]): string {
  const [a, b] = [Math.min(w, h0), Math.max(w, h0)];
  for (const [name, [pw, ph]] of Object.entries(PAPER_SIZES)) {
    if (Math.abs(a - pw) < 2 && Math.abs(b - ph) < 2) return `${name} ${w > h0 ? 'landscape' : 'portrait'}`;
  }
  return `${Math.round(ptToMm(w))} × ${Math.round(ptToMm(h0))} mm`;
}

// --------------------------------------------------------- loading files ----
/** Thrown inside readSource when the person pressed Skip or Cancel. */
class Stopped extends Error {}

type Loaded = Omit<Source, 'id' | 'color'>;

/**
 * Reads one PDF or picture. `step` reports each stage; `signal` stops it between
 * stages (and drops the pdf.js task) once the person skipped it or cancelled.
 */
async function readSource(file: File, name: string, signal: AbortSignal, step: (stage: string, done: number) => void): Promise<Loaded> {
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  const check = () => { if (signal.aborted) throw new Stopped(); };
  // Pictures become one-page PDFs first; from then on they are handled like any PDF.
  step(isPdf ? 'Reading the file' : 'Converting the picture', 0);
  const bytes = isPdf ? new Uint8Array(await file.arrayBuffer()) : await imageFileToPdf(file, name);
  check();
  step('Opening it for editing', 0.25);
  const lib: PDFDocument = await loadForEditing(bytes, name);
  check();
  step('Preparing page previews', 0.6);
  // pdf.js may transfer (detach) the buffer it gets, so hand it a copy.
  const task = pdfjs.getDocument({ data: bytes.slice(), worker: pdfWorker, ...PDFJS_OPTIONS });
  const drop = () => void task.destroy();
  signal.addEventListener('abort', drop);
  let js: PDFDocumentProxy;
  try {
    js = await task.promise;
  } catch (e) {
    if (signal.aborted) throw new Stopped();
    console.error(e);
    throw new Error(`“${name}” could not be read as a PDF.`);
  } finally {
    signal.removeEventListener('abort', drop);
  }
  check();
  step('Measuring pages', 0.9);
  let sizes: [number, number][];
  try {
    sizes = lib.getPages().map(shownSize);
  } catch (e) { // damaged page list
    console.error(e);
    void js.loadingTask.destroy();
    throw new Error(`“${name}” could not be read as a PDF.`);
  }
  if (!sizes.length) {
    void js.loadingTask.destroy();
    throw new Error(`“${name}” has no pages.`);
  }
  return { name, lib, js, sizes };
}

/** The files of the import that is running, or null. Files dropped meanwhile join it. */
let importing: File[] | null = null;
const isImporting = (): boolean => importing !== null;

/**
 * Adds files at position `at`. The busy window shows each file's stage and how
 * long it has taken, with buttons to skip a file that takes too long or to cancel
 * the whole import (then nothing is added). Loading goes on while the window is
 * hidden.
 */
async function addFiles(files: File[], at = pages().length): Promise<void> {
  const isPdf = (f: File) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
  const usable = files.filter((f) => isPdf(f) || isImageFile(f));
  if (usable.length < files.length) toast('Only PDFs and pictures (JPG, PNG, WebP, GIF, BMP) can be added.', 'error');
  if (!usable.length) return;
  if (importing) {
    importing.push(...usable); // read after the files already queued, inserted at the same place
    toast(`${plural(usable.length, 'more file')} will be added after the others.`);
    return;
  }
  importing = usable;
  try { await importFiles(usable, at); } finally { importing = null; }
}

/** `usable` may grow while this runs (files dropped during the import). */
async function importFiles(usable: File[], at: number): Promise<void> {
  const loaded: Loaded[] = [];
  const skipped: string[] = [];
  let cancelled = false;
  for (let k = 0; k < usable.length; k++) {
    const file = usable[k];
    const name = stripInvisible(file.name);
    const control = new AbortController();
    let pressed: (how: 'skip' | 'cancel') => void = () => {};
    const stop = new Promise<'skip' | 'cancel'>((resolve) => { pressed = resolve; });
    const actions = (): BusyAction[] => [
      ...(usable.length > 1 ? [{ id: 'busy-skip', label: 'Skip this file', onClick: () => pressed('skip') }] : []),
      { id: 'busy-cancel', label: 'Cancel', onClick: () => pressed('cancel') },
    ];
    const started = performance.now();
    let stage = '';
    let done = 0;
    const show = () => {
      const seconds = Math.round((performance.now() - started) / 1000);
      const where = usable.length > 1 ? `File ${k + 1} of ${usable.length} · ` : `${formatBytes(file.size)} · `;
      busy(`Reading ${name}`, `${where}${stage}${seconds >= 3 ? ` · ${seconds} s` : ''}`, (k + done) / usable.length, actions());
    };
    const step = (s: string, d: number) => { stage = s; done = d; show(); };
    const ticker = setInterval(show, 1000); // the seconds show it is still working
    step('Starting', 0);
    try {
      // Everything that takes time is inside the race, so Skip and Cancel always work.
      const work = nextFrame().then(() => readSource(file, name, control.signal, step));
      const result = await Promise.race([work, stop]);
      if (result === 'skip' || result === 'cancel') {
        control.abort();
        // pdf-lib can't be interrupted; when it finishes later, its result is dropped.
        work.then((l) => void l.js.loadingTask.destroy(), () => {});
        if (result === 'cancel') { cancelled = true; break; }
        skipped.push(name);
      } else {
        loaded.push(result);
      }
    } catch (e) {
      if (!(e instanceof Stopped)) toast(e instanceof Error ? e.message : String(e), 'error', 6000);
    } finally {
      clearInterval(ticker);
    }
  }

  importing = null; // the queue is closed: files dropped from here on are refused, not lost
  if (cancelled) {
    for (const l of loaded) void l.js.loadingTask.destroy();
    busyDone();
    toast('Import cancelled. Nothing was added.');
    return;
  }
  if (skipped.length) toast(`Skipped ${skipped.map((n) => `“${n}”`).join(', ')}.`, 'error', 6000);
  if (!loaded.length) { busyDone(); return; }
  busy('Almost there', 'Laying out pages', 1);
  await nextFrame();
  const added: PageItem[] = [];
  for (const l of loaded) {
    const id = `s${++sourceCounter}`;
    sources.set(id, { id, color: COLORS[(sourceCounter - 1) % COLORS.length], ...l });
    l.sizes.forEach((_, index) => added.push({ id: newId(), kind: 'source', sourceId: id, index, rotation: 0 }));
  }
  busyDone();
  selection = new Set();
  commit(insertPages(pages(), at, added));
  toast(`Added ${plural(added.length, 'page')}.`);
}

function formatBytes(n: number): string {
  return n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`;
}

// ----------------------------------------------------------- thumbnails ----
let thumbSize: SizeKey = (() => {
  try { const v = localStorage.getItem('thumbSize'); if (isSizeKey(v)) return v; } catch { /* storage unavailable */ }
  return innerWidth < 520 ? 's' : 'm'; // phones: two pages per row instead of one
})();
/** Small and medium share one render resolution; large gets sharper renders. */
const tier = (): SizeKey => (thumbSize === 'l' ? 'l' : 'm');
const thumbs = new ThumbRenderer(
  (sourceId) => sources.get(sourceId)?.js,
  (active) => document.body.classList.toggle('rendering', active),
);

const observer = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const id = (e.target as HTMLElement).dataset.id!;
    const p = pages().find((x) => x.id === id);
    if (p?.kind === 'source') thumbs.request(p, tier());
    observer.unobserve(e.target);
  }
}, { rootMargin: '400px' });

// --------------------------------------------------------------- render ----
function fitBox([w, h0]: [number, number]): [number, number] {
  const [tw, th] = SIZES[thumbSize];
  const s = Math.min(tw / w, th / h0);
  return [Math.round(w * s), Math.round(h0 * s)];
}

/** Mouse shortcut between pages. Keyboard users have the toolbar's "Blank page" (B). */
const insertButton = (side: 'before' | 'after', at: number) =>
  h('button', { class: `insert ${side}`, 'data-at': String(at), title: 'Insert blank page here', tabindex: '-1', 'aria-hidden': 'true' }, icons.plus);

function renderCard(p: PageItem, i: number): HTMLElement {
  const [bw, bh] = fitBox(pageSize(p));
  const paper = h('div', { class: 'paper', style: `width:${bw}px;height:${bh}px` });
  let title: string;
  if (p.kind === 'blank') {
    paper.classList.add('blank');
    paper.append(h('span', {}, 'Blank'));
    title = `Blank page · ${describeSize(pageSize(p))}`;
  } else {
    const src = sources.get(p.sourceId)!;
    const key = ThumbRenderer.key(p, tier());
    const cached = thumbs.get(key);
    const img = h('img', { alt: '', 'data-key': key, draggable: 'false', src: cached });
    paper.append(img);
    if (!cached) { paper.classList.add('loading'); paper.append(skeleton()); }
    title = `${src.name} · page ${p.index + 1} · ${describeSize(pageSize(p))}`;
  }

  const card = h('div', {
    class: `card${selection.has(p.id) ? ' selected' : ''}`,
    'data-id': p.id, 'data-index': String(i), draggable: 'true', role: 'option',
    'aria-selected': String(selection.has(p.id)), tabindex: '-1', title,
    'aria-label': `Page ${i + 1}: ${title}${p.rotation ? `, rotated ${p.rotation}°` : ''}`,
  },
  h('div', { class: 'frame' }, paper),
  h('div', { class: 'meta' },
    h('span', { class: 'dot', style: `background:${p.kind === 'blank' ? 'var(--muted)' : sources.get(p.sourceId)!.color}` }),
    h('span', { class: 'num' }, String(i + 1)),
    p.rotation ? h('span', { class: 'rot' }, `${p.rotation}°`) : ''),
  insertButton('after', i + 1));
  if (i === 0) {
    card.append(insertButton('before', 0));
  }
  return card;
}

function render(): void {
  const list = pages();
  // Drop selection entries that no longer exist (e.g. after undo).
  const ids = new Set(list.map((p) => p.id));
  selection = new Set([...selection].filter((id) => ids.has(id)));

  document.body.classList.toggle('has-pages', list.length > 0);
  // Keep the toolbar (Undo, Redo) reachable when no pages are shown but history exists.
  document.body.classList.toggle('has-history', history.canUndo || history.canRedo);
  const grid = $('#grid');
  grid.style.setProperty('--tw', `${SIZES[thumbSize][0]}px`);
  grid.style.setProperty('--th', `${SIZES[thumbSize][1]}px`);
  grid.dataset.size = thumbSize;
  observer.disconnect();
  grid.replaceChildren(...list.map(renderCard));
  grid.querySelectorAll<HTMLElement>('.card').forEach((c) => {
    if (!c.querySelector('img[src]') && !c.querySelector('.blank')) observer.observe(c);
  });

  // Legend of source files still in use
  const used = new Map<string, number>();
  for (const p of list) if (p.kind === 'source') used.set(p.sourceId, (used.get(p.sourceId) ?? 0) + 1);
  $('#legend').replaceChildren(...[...used].map(([sid, n]) => {
    const s = sources.get(sid)!;
    return h('span', { class: 'chip', title: `${s.name} · ${plural(n, 'page')}` }, h('span', { class: 'dot', style: `background:${s.color}` }), h('span', { class: 'name' }, s.name), h('span', { class: 'count' }, String(n)));
  }));
  updateLegendFade();

  thumbs.prune();
  renderSelection();
}

/** Fade the legend's right edge only when it is actually cut off. */
function updateLegendFade(): void {
  const legend = $('#legend');
  legend.classList.toggle('fade', legend.scrollWidth > legend.clientWidth);
}

/** Cheap update for selection-only changes: keeps the DOM (and double-clicks) intact. */
function renderSelection(): void {
  const list = pages();
  document.querySelectorAll<HTMLElement>('#grid .card').forEach((c) => {
    const on = selection.has(c.dataset.id!);
    c.classList.toggle('selected', on);
    c.setAttribute('aria-selected', String(on));
  });
  const sel = selection.size;
  $('#status').textContent = plural(list.length, 'page') + (sel ? ` · ${sel} selected` : '');
  document.querySelectorAll<HTMLElement>('.sizes button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.size === thumbSize)));
  const set = (id: string, enabled: boolean) => (($(id) as HTMLButtonElement).disabled = !enabled);
  set('#btn-undo', history.canUndo);
  set('#btn-redo', history.canRedo);
  set('#btn-rotl', sel > 0);
  set('#btn-rotr', sel > 0);
  set('#btn-delete', sel > 0);
  set('#btn-move', sel > 0 && sel < list.length);
  set('#btn-extract', sel > 0);
  set('#btn-crop', sel > 0);
  set('#btn-split', list.length > 1);
  set('#btn-export', list.length > 0);
  set('#btn-clear', list.length > 0);
}

// ------------------------------------------------------------ selection ----
function selectClick(id: string, e: MouseEvent | KeyboardEvent): void {
  const list = pages();
  const a = anchorId ? list.findIndex((p) => p.id === anchorId) : -1;
  if (e.shiftKey && a >= 0) {
    const b = list.findIndex((p) => p.id === id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const range = list.slice(lo, hi + 1).map((p) => p.id);
    selection = (e.ctrlKey || e.metaKey) ? new Set([...selection, ...range]) : new Set(range);
  } else if (e.ctrlKey || e.metaKey) {
    if (selection.has(id)) selection.delete(id);
    else selection.add(id);
    anchorId = id;
  } else {
    selection = new Set([id]);
    anchorId = id;
  }
  renderSelection();
  focusCard(id);
}

function toggleSelected(id: string): void {
  if (selection.has(id)) selection.delete(id);
  else selection.add(id);
  anchorId = id;
  renderSelection();
}

/** The card in the row above/below whose centre is closest horizontally, or null at the edge. */
function cardInNextRow(from: HTMLElement, dir: -1 | 1): HTMLElement | null {
  const cards = [...document.querySelectorAll<HTMLElement>('#grid .card')];
  const top = from.offsetTop;
  const rows = [...new Set(cards.map((c) => c.offsetTop))].sort((a, b) => a - b);
  const row = rows[rows.indexOf(top) + dir];
  if (row === undefined) return null;
  const x = from.offsetLeft + from.offsetWidth / 2;
  let best: HTMLElement | null = null;
  for (const c of cards) {
    if (c.offsetTop !== row) continue;
    if (!best || Math.abs(c.offsetLeft + c.offsetWidth / 2 - x) < Math.abs(best.offsetLeft + best.offsetWidth / 2 - x)) best = c;
  }
  return best;
}

function focusCard(id: string): void {
  const el = document.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(id)}"]`);
  el?.focus({ preventScroll: true });
  el?.scrollIntoView({ block: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

// ---------------------------------------------------------------- edits ----
/** Re-renders the grid and puts keyboard focus back on the same page (or the one now in its place). */
function renderKeepingFocus(): void {
  const card = document.activeElement instanceof HTMLElement ? document.activeElement.closest<HTMLElement>('#grid .card') : null;
  render();
  if (!card) return;
  const list = pages();
  const id = list.some((p) => p.id === card.dataset.id) ? card.dataset.id : list[Math.min(Number(card.dataset.index), list.length - 1)]?.id;
  if (id) focusCard(id);
  else $('#grid').focus();
}

/** The page list at the last full export. Any other non-empty state counts as unsaved work. */
let exportedState: PageItem[] = [];
const hasUnsavedWork = () => pages().length > 0 && pages() !== exportedState;

function commit(next: PageItem[]): void {
  history.commit(next);
  releaseUnusedSources();
  renderKeepingFocus();
}

/** Frees PDFs that no page in the undo/redo history refers to any more. */
function releaseUnusedSources(): void {
  const used = new Set<string>();
  for (const state of history.allStates()) for (const p of state) if (p.kind === 'source') used.add(p.sourceId);
  for (const [id, src] of sources) {
    if (used.has(id)) continue;
    sources.delete(id);
    void src.js.loadingTask.destroy(); // the shared worker stays alive
  }
}

const doDelete = () => {
  if (!selection.size) return;
  const n = selection.size;
  const list = pages();
  const first = list.findIndex((p) => selection.has(p.id));
  const next = deletePages(list, selection);
  selection = new Set();
  commit(next);
  // Pressed from the toolbar, the Delete button just disabled itself: focus the page now in that place.
  const active = document.activeElement;
  if (active === document.body || (active instanceof HTMLButtonElement && active.disabled)) {
    const target = next[Math.min(first, next.length - 1)];
    if (target) focusCard(target.id);
    else $('#grid').focus();
  }
  toast(`Deleted ${plural(n, 'page')} · ${MOD}+Z to undo`);
};
function doRotate(d: 90 | -90): void {
  if (selection.size) commit(rotatePages(pages(), selection, d));
}
function doUndo(): void {
  if (history.undo()) renderKeepingFocus();
}
function doRedo(): void {
  if (history.redo()) renderKeepingFocus();
}

function moveSelectionBy(delta: -1 | 1): void {
  const list = pages();
  const idx = list.map((p, i) => (selection.has(p.id) ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return;
  const to = delta < 0 ? Math.max(0, idx[0] - 1) : Math.min(list.length, idx[idx.length - 1] + 2);
  const next = movePages(list, selection, to);
  if (next.every((p, i) => p === list[i])) return;
  commit(next);
  const first = [...selection][0];
  if (first) focusCard(first);
}

function setThumbSize(size: SizeKey): void {
  if (size === thumbSize) return;
  thumbSize = size;
  try { localStorage.setItem('thumbSize', size); } catch { /* storage unavailable */ }
  renderKeepingFocus();
}

// ------------------------------------------------------------- move dialog ----
function openMoveDialog(): void {
  const list = pages();
  const n = selection.size;
  if (!n) { toast('Select the pages to move first.'); return; }
  if (n >= list.length) { toast('All pages are selected, so there is nothing to move them past.'); return; }
  const dlg = $('#move-dialog') as HTMLDialogElement;
  const input = dlg.querySelector<HTMLInputElement>('input[name="position"]')!;
  const max = list.length - n + 1;
  const current = list.findIndex((p) => selection.has(p.id)) + 1;
  input.max = String(max);
  input.value = String(current);
  $('#move-title').textContent = `Move ${plural(n, 'page')}`;
  $('#move-range').textContent = `1 – ${max}`;
  dlg.showModal();
  input.select();
}

function confirmMove(position: number): void {
  const list = pages();
  const next = moveToPosition(list, selection, position);
  if (next.every((p, i) => p === list[i])) return;
  commit(next);
  const first = next.find((p) => selection.has(p.id));
  if (first) focusCard(first.id);
}

// --------------------------------------------------------------- export ----
let exportOnlySelected = false;
/** The name chosen at the last full export, reused while the document still starts with the same file. */
let lastExport: { name: string; key: string } | null = null;
const exportKey = () => pages().find((p): p is SourcePage => p.kind === 'source')?.sourceId ?? '';

function defaultExportName(onlySelected: boolean): string {
  const list = onlySelected ? pages().filter((p) => selection.has(p.id)) : pages();
  const first = list.find((p): p is SourcePage => p.kind === 'source');
  const base = first ? sources.get(first.sourceId)!.name.replace(/\.(pdf|jpe?g|png|webp|gif|bmp)$/i, '') : 'document';
  return `${base}-${onlySelected && list.length < pages().length ? 'selection' : 'edited'}`;
}

/** The document info boxes, shared by the Export and Split windows */
const infoBoxes = new InfoBoxes((id) => {
  const { lib, name } = sources.get(id)!;
  return { name, info: readInfo(lib) };
});

function showInfo(): void {
  for (const id of ['#export-dialog', '#split-dialog']) {
    const form = $(id).querySelector('form')!;
    field(form, 'strip').checked = infoBoxes.strip;
    for (const key of INFO_KEYS) {
      const input = field(form, `info-${key}`);
      if (input.value !== infoBoxes.value(key)) input.value = infoBoxes.value(key);
    }
    const about = form.querySelector('.info-about')!;
    const note = infoBoxes.note(id === '#split-dialog');
    if (about.textContent !== note) about.textContent = note; // a live region: only touched when it changes
  }
}

/** Before showing Export or Split for `list` */
function refreshInfoFields(list: PageItem[]): void {
  infoBoxes.open(list, pages());
  showInfo();
}

function openExportDialog(onlySelected: boolean): void {
  const count = onlySelected ? selection.size : pages().length;
  if (!count) { toast(onlySelected ? 'Select some pages first.' : 'Nothing to export yet. Add a PDF first.'); return; }
  exportOnlySelected = onlySelected;
  const dlg = $('#export-dialog') as HTMLDialogElement;
  const input = dlg.querySelector<HTMLInputElement>('input[name="filename"]')!;
  const reuse = !onlySelected && lastExport?.key === exportKey() ? lastExport.name : '';
  input.value = reuse || defaultExportName(onlySelected);
  $('#export-title').textContent = onlySelected ? 'Export selected pages' : 'Export PDF';
  $('#export-sub').textContent = plural(count, 'page');
  refreshInfoFields(onlySelected ? pages().filter((p) => selection.has(p.id)) : pages());
  dlg.showModal();
  dlg.scrollTop = 0;
  input.select();
}

const metadataChoice = (): MetadataChoice => ({ strip: infoBoxes.strip, infoFor: (list) => infoBoxes.infoFor(list) });

function buildFrom(list: PageItem[], { strip, infoFor }: MetadataChoice): Promise<Uint8Array> {
  return buildPdf(list, new Map([...sources].map(([id, s]) => [id, s.lib])), {
    stripMetadata: strip,
    info: infoFor(list),
    positionOf: (p) => pages().indexOf(p) + 1,
    onKeptWhole: () => toast('Note: some pages use an unusual encoding, so pictures or fonts from pages you left out may still be inside the file.', 'info', 9000),
  });
}

async function doExport(onlySelected: boolean, fileName: string, metadata: MetadataChoice): Promise<void> {
  const list = onlySelected ? pages().filter((p) => selection.has(p.id)) : pages();
  if (!list.length) return;
  const btn = $(onlySelected ? '#btn-extract' : '#btn-export') as HTMLButtonElement;
  btn.classList.add('busy');
  btn.disabled = true;
  busy('Building your PDF', plural(list.length, 'page'), null);
  await nextFrame();
  try {
    const bytes = await buildFrom(list, metadata);
    download(bytes, `${fileName}.pdf`);
    if (list.length === pages().length) exportedState = pages(); // everything was saved
    toast(`Exported ${fileName}.pdf · ${plural(list.length, 'page')}`);
  } catch (e) {
    console.error(e);
    toast(e instanceof ExportError ? e.message : 'Export failed. See the browser console for details.', 'error', 9000);
  } finally {
    btn.classList.remove('busy');
    renderSelection(); // re-enables the buttons; only their state changed, so focus stays
    busyDone();
  }
}

// ------------------------------------------------------ blank-page dialog ----
let blankAt = 0;
type BlankSize = PaperName | 'match' | 'custom';
type Orientation = 'portrait' | 'landscape';
let lastBlank: { size: BlankSize; orientation: Orientation; w: number; h: number; count: number } =
  { size: 'match', orientation: 'portrait', w: 210, h: 297, count: 1 };

function neighbourSize(at: number): [number, number] | null {
  const list = pages();
  const n = list[at - 1] ?? list[at];
  return n ? pageSize(n) : null;
}

function openBlankDialog(at: number): void {
  blankAt = at;
  const dlg = $('#blank-dialog') as HTMLDialogElement;
  const form = dlg.querySelector('form')!;
  const neighbour = neighbourSize(at);
  const matchInput = form.querySelector<HTMLInputElement>('input[value="match"]')!;
  matchInput.disabled = !neighbour;
  $('#match-desc').textContent = neighbour ? describeSize(neighbour) : 'no pages yet';
  const size = lastBlank.size === 'match' && !neighbour ? 'A4' : lastBlank.size;
  form.querySelector<HTMLInputElement>(`input[name="size"][value="${size}"]`)!.checked = true;
  form.querySelector<HTMLInputElement>(`input[name="orientation"][value="${lastBlank.orientation}"]`)!.checked = true;
  (form.elements.namedItem('cw') as HTMLInputElement).value = String(lastBlank.w);
  (form.elements.namedItem('ch') as HTMLInputElement).value = String(lastBlank.h);
  (form.elements.namedItem('count') as HTMLInputElement).value = String(lastBlank.count);
  $('#blank-pos').textContent = at === 0 ? 'at the start' : at >= pages().length ? 'at the end' : `after page ${at}`;
  syncBlankForm();
  dlg.showModal();
}

function syncBlankForm(): void {
  const form = $('#blank-dialog').querySelector('form')!;
  const size = (form.elements.namedItem('size') as RadioNodeList).value;
  form.classList.toggle('custom', size === 'custom');
  form.classList.toggle('match', size === 'match');
  // Hidden inputs must not block submit with validation errors nobody can see.
  for (const name of ['cw', 'ch']) (form.elements.namedItem(name) as HTMLInputElement).disabled = size !== 'custom';
}

function confirmBlank(form: HTMLFormElement): void {
  const fd = new FormData(form);
  const rawSize = fd.get('size');
  const size: BlankSize = rawSize === 'match' || rawSize === 'custom' || isPaperName(rawSize) ? rawSize : 'A4';
  const orientation: Orientation = fd.get('orientation') === 'landscape' ? 'landscape' : 'portrait';
  const count = Math.max(1, Math.min(100, Number(fd.get('count')) || 1));
  const cw = Math.max(10, Math.min(5000, Number(fd.get('cw')) || 210));
  const ch = Math.max(10, Math.min(5000, Number(fd.get('ch')) || 297));
  lastBlank = { size, orientation, w: cw, h: ch, count };

  let w: number, hh: number;
  if (size === 'match') [w, hh] = neighbourSize(blankAt) ?? PAPER_SIZES.A4;
  else if (size === 'custom') [w, hh] = [mmToPt(cw), mmToPt(ch)];
  else {
    [w, hh] = PAPER_SIZES[size];
    if ((orientation === 'landscape') !== (w > hh)) [w, hh] = [hh, w];
  }
  const items: BlankPage[] = Array.from({ length: count }, () => ({ id: newId(), kind: 'blank', width: w, height: hh, rotation: 0 }));
  selection = new Set(items.map((i) => i.id));
  commit(insertPages(pages(), blankAt, items));
  focusCard(items[0].id);
}

// -------------------------------------------------------- preview dialog ----
let previewId: string | null = null;
let previewToken = 0;

async function openPreview(id: string): Promise<void> {
  previewId = id;
  const token = ++previewToken; // a page still being drawn for an earlier view is dropped
  const dlg = $('#preview-dialog') as HTMLDialogElement;
  const list = pages();
  const i = list.findIndex((p) => p.id === id);
  const p = list[i];
  const stage = $('#preview-stage');
  $('#preview-title').textContent = `Page ${i + 1} of ${list.length}`;
  $<HTMLButtonElement>('#preview-prev').disabled = i <= 0;
  $<HTMLButtonElement>('#preview-next').disabled = i >= list.length - 1;
  if (!dlg.open) dlg.showModal();
  // A focused prev/next button that just became disabled drops focus to <body>.
  const active = document.activeElement;
  if (!dlg.contains(active) || (active instanceof HTMLButtonElement && active.disabled)) $('#preview-close').focus();
  const maxW = Math.min(window.innerWidth - 96, 1000);
  const maxH = window.innerHeight - 160;
  const [w, hh] = pageSize(p);
  const s = Math.min(maxW / w, maxH / hh);
  const paper = h('div', { class: 'paper loading', style: `width:${Math.round(w * s)}px;height:${Math.round(hh * s)}px` });
  stage.replaceChildren(paper);
  if (p.kind === 'blank') { paper.classList.remove('loading'); paper.classList.add('blank'); return; }
  paper.append(skeleton());
  let url: string;
  try {
    url = await renderPageToBlobUrl(sources.get(p.sourceId)!.js, p, w * s, hh * s);
  } catch (e) {
    console.error(e);
    if (token !== previewToken) return;
    paper.classList.remove('loading');
    paper.querySelector('.skel')?.remove();
    paper.classList.add('failed');
    toast(`Page ${i + 1} could not be shown.`, 'error');
    return;
  }
  if (token !== previewToken) { URL.revokeObjectURL(url); return; }
  paper.classList.remove('loading');
  paper.querySelector('.skel')?.remove();
  const img = h('img', { src: url, alt: `Page ${i + 1}` });
  const release = () => URL.revokeObjectURL(url);
  img.addEventListener('load', release, { once: true });
  img.addEventListener('error', release, { once: true });
  paper.append(img);
}

function stepPreview(d: -1 | 1): void {
  const list = pages();
  const i = list.findIndex((p) => p.id === previewId);
  const next = list[i + d];
  if (next) openPreview(next.id);
}

// ------------------------------------------------------------ drag & drop ----
const INTERNAL = 'application/x-old-school-cool-pdf-tool-pages';
let dragging = false;

// Auto-scroll: while dragging, hovering near the top or bottom edge scrolls the
// page. Speed grows the closer the pointer gets to the edge.
const pointer = { x: 0, y: 0 };
let dragActive = false;
let scrollRaf = 0;
const EDGE = 96;

function scrollZoneTop(): number {
  const tb = document.querySelector('.toolbar')?.getBoundingClientRect();
  return tb && tb.height ? tb.bottom : (document.querySelector('.topbar')?.getBoundingClientRect().bottom ?? 0);
}

function autoScrollTick(): void {
  if (!dragActive) { scrollRaf = 0; return; }
  const top = scrollZoneTop();
  const canUp = window.scrollY > 0;
  const canDown = window.scrollY + window.innerHeight < document.documentElement.scrollHeight - 1;
  let v = 0;
  if (canUp && pointer.y < top + EDGE) v = -Math.min(1, (top + EDGE - pointer.y) / EDGE);
  else if (canDown && pointer.y > window.innerHeight - EDGE) v = Math.min(1, (pointer.y - (window.innerHeight - EDGE)) / EDGE);
  const edges = document.querySelectorAll<HTMLElement>('.edge');
  edges[0]?.classList.toggle('hot', v < 0);
  edges[1]?.classList.toggle('hot', v > 0);
  if (v) {
    window.scrollBy(0, Math.sign(v) * (4 + 30 * v * v));
    if (pages().length) showIndicator(dropIndex(pointer.x, pointer.y));
  }
  scrollRaf = requestAnimationFrame(autoScrollTick);
}

function startAutoScroll(): void {
  dragActive = true;
  document.body.classList.add('drag-active');
  const top = document.querySelector<HTMLElement>('.edge.top');
  if (top) top.style.top = `${scrollZoneTop()}px`;
  if (!scrollRaf) scrollRaf = requestAnimationFrame(autoScrollTick);
}

function stopAutoScroll(): void {
  dragActive = false;
  document.body.classList.remove('drag-active');
  document.querySelectorAll('.edge').forEach((e) => e.classList.remove('hot'));
}

/** Insertion index for a pointer position over the grid. */
function dropIndex(x: number, y: number): number {
  const cards = [...document.querySelectorAll<HTMLElement>('#grid .card')];
  if (!cards.length) return 0;
  let best = cards.length, bestDist = Infinity;
  cards.forEach((c, i) => {
    const r = c.getBoundingClientRect();
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const dist = dy * 4 + dx; // prefer the same row
    if (dist < bestDist) { bestDist = dist; best = x < r.left + r.width / 2 ? i : i + 1; }
  });
  return best;
}

function showIndicator(index: number): void {
  const ind = $('#drop-indicator');
  const cards = document.querySelectorAll<HTMLElement>('#grid .card');
  const grid = $('#grid').getBoundingClientRect();
  const ref = cards[index] ?? cards[cards.length - 1];
  if (!ref) { ind.hidden = true; return; }
  const r = ref.getBoundingClientRect();
  const x = cards[index] ? r.left - 9 : r.right + 7;
  ind.hidden = false;
  ind.style.transform = `translate(${x - grid.left}px, ${r.top - grid.top}px)`;
  ind.style.height = `${r.height}px`;
}

function setupDragAndDrop(): void {
  const grid = $('#grid');
  const overlay = $('#file-overlay');
  let fileDepth = 0;

  grid.addEventListener('dragstart', (e) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>('.card');
    if (!card || !e.dataTransfer) return;
    const id = card.dataset.id!;
    if (!selection.has(id)) { selection = new Set([id]); anchorId = id; renderSelection(); }
    dragging = true;
    e.dataTransfer.setData(INTERNAL, '1');
    e.dataTransfer.effectAllowed = 'move';
    const n = selection.size;
    if (n > 1) {
      const ghost = h('div', { class: 'drag-ghost' }, `${n} pages`);
      document.body.append(ghost);
      e.dataTransfer.setDragImage(ghost, 20, 20);
      setTimeout(() => ghost.remove(), 0);
    }
    requestAnimationFrame(() => document.querySelectorAll('.card.selected').forEach((c) => c.classList.add('dragging')));
    startAutoScroll();
  });

  grid.addEventListener('dragend', () => {
    dragging = false;
    stopAutoScroll();
    $('#drop-indicator').hidden = true;
    document.querySelectorAll('.card.dragging').forEach((c) => c.classList.remove('dragging'));
  });

  // Files dropped during an import join it. While saving or with a dialog open they are refused
  // (the dialog would show stale numbers). Either way the app takes the drop, so the browser
  // never opens the file itself, which would take the page away mid-import.
  const blocked = () => (isBusy() && !isImporting()) || !!document.querySelector('dialog[open]');
  const hasFiles = (e: DragEvent) => !dragging && !!e.dataTransfer?.types.includes('Files');
  const isFiles = (e: DragEvent) => hasFiles(e) && !isBusy() && !document.querySelector('dialog[open]');

  window.addEventListener('dragenter', (e) => {
    if (!isFiles(e)) return;
    fileDepth++;
    overlay.hidden = false;
    startAutoScroll();
  });
  window.addEventListener('dragleave', (e) => {
    if (!isFiles(e)) return;
    if (--fileDepth <= 0) { fileDepth = 0; overlay.hidden = true; $('#drop-indicator').hidden = true; stopAutoScroll(); }
  });
  window.addEventListener('dragover', (e) => {
    if (hasFiles(e) && !isFiles(e)) { // busy or a dialog: take or refuse it here, no drop marker
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = blocked() ? 'none' : 'copy';
      return;
    }
    if (!dragging && !isFiles(e)) return;
    e.preventDefault();
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    if (e.dataTransfer) e.dataTransfer.dropEffect = dragging ? 'move' : 'copy';
    if (pages().length) showIndicator(dropIndex(e.clientX, e.clientY));
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    $('#drop-indicator').hidden = true;
    overlay.hidden = true;
    fileDepth = 0;
    stopAutoScroll();
    if (blocked()) return; // saving, or a dialog is open
    if (isImporting()) { if (e.dataTransfer?.files.length) addFiles([...e.dataTransfer.files]); return; }
    const at = pages().length ? dropIndex(e.clientX, e.clientY) : 0;
    if (dragging) {
      dragging = false;
      const list = pages();
      const next = movePages(list, selection, at);
      if (!next.every((p, i) => p === list[i])) commit(next); // dropped on its own spot: no undo step
    } else if (e.dataTransfer?.files.length) {
      addFiles([...e.dataTransfer.files], at);
    }
  });
}

// ---------------------------------------------------------- crop / split ----

const tools: ToolContext = {
  pages,
  selection: () => selection,
  baseSize: (p) => sources.get(p.sourceId)!.sizes[p.index],
  commit,
  build: buildFrom,
  baseName: () => defaultExportName(false),
  saved: (list) => { exportedState = list; },
};

// ------------------------------------------------------------ install app ----
/** Chrome/Edge's install prompt, kept until the person clicks "Install app". */
interface InstallPrompt extends Event { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> }
let installPrompt: InstallPrompt | null = null;

function setupInstall(): void {
  const button = $<HTMLButtonElement>('#btn-install');
  button.hidden = true;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // show our own button instead of the browser's mini bar
    installPrompt = e as InstallPrompt;
    button.hidden = false;
  });
  window.addEventListener('appinstalled', () => { installPrompt = null; button.hidden = true; });
  button.addEventListener('click', async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    button.hidden = true;
  });
  // The service worker only stores this app's own files, for offline use (see vite.config.ts).
  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch((e) => console.error('Offline mode unavailable', e));
  }
}

// ------------------------------------------------------------------ init ----
function wireEvents(): void {
  window.addEventListener('beforeunload', (e) => { if (hasUnsavedWork()) e.preventDefault(); });
  window.addEventListener('resize', updateLegendFade);
  const fileInput = $('#file-input') as HTMLInputElement;
  const pick = () => fileInput.click();
  $('#btn-add').addEventListener('click', pick);
  $('#btn-add-empty').addEventListener('click', pick);
  fileInput.addEventListener('change', () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = '';
    addFiles(files);
  });

  $('#btn-undo').addEventListener('click', doUndo);
  $('#btn-redo').addEventListener('click', doRedo);
  $('#btn-rotl').addEventListener('click', () => doRotate(-90));
  $('#btn-rotr').addEventListener('click', () => doRotate(90));
  $('#btn-delete').addEventListener('click', doDelete);
  $('#btn-export').addEventListener('click', () => openExportDialog(false));
  $('#btn-extract').addEventListener('click', () => openExportDialog(true));
  $('#btn-move').addEventListener('click', openMoveDialog);
  document.querySelectorAll<HTMLElement>('.sizes button').forEach((b) =>
    b.addEventListener('click', () => setThumbSize(b.dataset.size as SizeKey)));
  $('#btn-clear').addEventListener('click', () => {
    commit([]);
    toast(`All pages removed · ${MOD}+Z to undo`);
  });
  $('#btn-blank').addEventListener('click', () => {
    const list = pages();
    const last = list.reduce((acc, p, i) => (selection.has(p.id) ? i : acc), -1);
    openBlankDialog(last >= 0 ? last + 1 : list.length);
  });

  const grid = $('#grid');
  grid.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    const ins = target.closest<HTMLElement>('.insert');
    if (ins) { openBlankDialog(Number(ins.dataset.at)); return; }
    const card = target.closest<HTMLElement>('.card');
    if (card) selectClick(card.dataset.id!, e);
    else if (selection.size) { selection = new Set(); renderSelection(); }
  });
  grid.addEventListener('dblclick', (e) => {
    const card = (e.target as HTMLElement).closest<HTMLElement>('.card');
    if (card && !(e.target as HTMLElement).closest('.insert')) openPreview(card.dataset.id!);
  });
  // Click on empty page area clears selection
  $('main').addEventListener('click', (e) => {
    if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('grid-wrap')) {
      if (selection.size) { selection = new Set(); renderSelection(); }
    }
  });

  // Blank dialog
  const blankDlg = $('#blank-dialog') as HTMLDialogElement;
  const blankForm = blankDlg.querySelector('form')!;
  blankForm.addEventListener('change', syncBlankForm);
  blankForm.addEventListener('submit', (e) => {
    e.preventDefault();
    blankDlg.close();
    confirmBlank(blankForm);
  });
  $('#blank-cancel').addEventListener('click', () => blankDlg.close());

  // Export dialog
  const exportDlg = $('#export-dialog') as HTMLDialogElement;
  const exportForm = exportDlg.querySelector('form')!;
  exportForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = exportForm.querySelector<HTMLInputElement>('input[name="filename"]')!;
    const name = cleanFileName(input.value, cleanFileName(defaultExportName(exportOnlySelected), 'document'));
    if (!exportOnlySelected) lastExport = { name, key: exportKey() };
    exportDlg.close();
    doExport(exportOnlySelected, name, metadataChoice());
  });
  $('#export-cancel').addEventListener('click', () => exportDlg.close());

  // Crop & size dialog
  const cropDlg = $<HTMLDialogElement>('#crop-dialog');
  const cropForm = cropDlg.querySelector('form')!;
  cropForm.addEventListener('submit', (e) => { e.preventDefault(); cropDlg.close(); applyCrop(tools, cropForm); });
  $('#crop-cancel').addEventListener('click', () => cropDlg.close());
  $('#btn-crop').addEventListener('click', () => openCropDialog(tools));

  // Split dialog
  const splitDlg = $<HTMLDialogElement>('#split-dialog');
  const splitForm = splitDlg.querySelector('form')!;
  // Export and Split share their metadata choices.
  for (const form of [exportForm, splitForm]) {
    const strip = field(form, 'strip');
    strip.addEventListener('change', () => { infoBoxes.setStrip(strip.checked); showInfo(); });
    for (const key of INFO_KEYS) {
      const input = field(form, `info-${key}`);
      input.addEventListener('input', () => { infoBoxes.type(key, input.value); showInfo(); });
    }
  }
  // Typing in a mode's own box picks that mode.
  splitForm.addEventListener('focusin', (e) => {
    const name = (e.target as HTMLInputElement).name;
    if (name === 'every' || name === 'ranges') {
      splitForm.querySelector<HTMLInputElement>(`input[name="mode"][value="${name}"]`)!.checked = true;
      syncSplitForm(tools, splitForm);
    }
  });
  splitForm.addEventListener('input', () => { field(splitForm, 'ranges').setCustomValidity(''); syncSplitForm(tools, splitForm); });
  splitForm.addEventListener('change', () => syncSplitForm(tools, splitForm));
  splitForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const ranges = splitRanges(tools, splitForm);
    if (!ranges) return;
    splitDlg.close();
    void runSplit(tools, ranges, field(splitForm, 'basename').value, metadataChoice());
  });
  $('#split-cancel').addEventListener('click', () => splitDlg.close());
  $('#btn-split').addEventListener('click', () => { refreshInfoFields(pages()); openSplitDialog(tools); });

  // Move dialog
  const moveDlg = $('#move-dialog') as HTMLDialogElement;
  const moveForm = moveDlg.querySelector('form')!;
  const posInput = moveForm.querySelector<HTMLInputElement>('input[name="position"]')!;
  moveForm.addEventListener('submit', (e) => {
    e.preventDefault();
    moveDlg.close();
    confirmMove(Number(posInput.value) || 1);
  });
  $('#move-first').addEventListener('click', () => { posInput.value = '1'; moveForm.requestSubmit(); });
  $('#move-last').addEventListener('click', () => { posInput.value = posInput.max; moveForm.requestSubmit(); });
  $('#move-cancel').addEventListener('click', () => moveDlg.close());

  // Preview dialog
  const prev = $('#preview-dialog') as HTMLDialogElement;
  $('#preview-close').addEventListener('click', () => prev.close());
  $('#preview-prev').addEventListener('click', () => stepPreview(-1));
  $('#preview-next').addEventListener('click', () => stepPreview(1));
  prev.addEventListener('click', (e) => { if (e.target === prev || (e.target as HTMLElement).id === 'preview-stage') prev.close(); });
  prev.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') stepPreview(-1);
    if (e.key === 'ArrowRight') stepPreview(1);
  });
  prev.addEventListener('close', () => { previewToken++; if (previewId) focusCard(previewId); });

  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    // While a dialog or the busy window is up, only keep the browser's own
    // Save/Open dialogs from popping up; the app ignores everything else.
    if (isBusy() || document.querySelector('dialog[open]')) {
      if (mod && (key === 's' || key === 'o')) e.preventDefault();
      if (isBusy() && e.key === 'Escape') document.querySelector<HTMLButtonElement>('#busy-cancel')?.click();
      return;
    }
    const t = e.target as HTMLElement;
    if (t.matches('input, textarea, select')) return;
    const list = pages();

    if (mod && key === 'z' && !e.shiftKey) { e.preventDefault(); doUndo(); return; }
    if ((mod && key === 'z' && e.shiftKey) || (mod && key === 'y')) { e.preventDefault(); doRedo(); return; }
    if (mod && key === 'a' && list.length) { e.preventDefault(); selection = new Set(list.map((p) => p.id)); renderSelection(); return; }
    if (mod && key === 'o') { e.preventDefault(); pick(); return; }
    if (mod && key === 's') { e.preventDefault(); openExportDialog(false); return; }
    // Ctrl/⌘ + arrows move focus without changing the selection (then Space adds or removes).
    if (mod && key.startsWith('arrow') && (t === document.body || t.closest('#grid'))) {
      e.preventDefault();
      const from = t.closest<HTMLElement>('.card');
      const cards = [...document.querySelectorAll<HTMLElement>('#grid .card')];
      const i = from ? cards.indexOf(from) : -1;
      const target = !from ? cards[0]
        : key === 'arrowleft' ? cards[i - 1]
        : key === 'arrowright' ? cards[i + 1]
        : cardInNextRow(from, key === 'arrowup' ? -1 : 1);
      if (target) focusCard(target.dataset.id!);
      return;
    }
    if (mod) return;
    if (key === 'escape') { selection = new Set(); renderSelection(); return; }
    if (key === 'delete' || key === 'backspace') { e.preventDefault(); doDelete(); return; }
    if (key === 'r') { doRotate(e.shiftKey ? -90 : 90); return; }
    if (key === 'm') { e.preventDefault(); openMoveDialog(); return; }
    if (key === 'c') { e.preventDefault(); openCropDialog(tools); return; } // says so when nothing is selected
    if (key === 'b') { e.preventDefault(); $('#btn-blank').click(); return; }
    if (key === '-') { setThumbSize(thumbSize === 'l' ? 'm' : 's'); return; }
    if (key === '+' || key === '=') { setThumbSize(thumbSize === 's' ? 'm' : 'l'); return; }
    const focused = t.closest<HTMLElement>('.card');
    if (key === 'enter') {
      if (focused) { e.preventDefault(); openPreview(focused.dataset.id!); }
      return;
    }
    if (key === ' ') {
      // Space toggles the focused page, like Ctrl+click.
      if (focused) { e.preventDefault(); toggleSelected(focused.dataset.id!); }
      return;
    }
    // Arrow keys move through pages only when the page list (or nothing) has focus.
    const inGrid = t === document.body || !!t.closest('#grid');
    if (!inGrid) return;
    if (key === 'arrowleft' || key === 'arrowright') {
      e.preventDefault();
      const d = key === 'arrowleft' ? -1 : 1;
      if (e.altKey) { moveSelectionBy(d); return; }
      const focusId = focused?.dataset.id ?? anchorId;
      let i = list.findIndex((p) => p.id === focusId);
      i = i < 0 ? (d > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, i + d));
      if (list[i]) selectClick(list[i].id, e);
      return;
    }
    if ((key === 'arrowup' || key === 'arrowdown') && list.length) {
      e.preventDefault();
      const from = focused ?? (anchorId ? document.querySelector<HTMLElement>(`.card[data-id="${CSS.escape(anchorId)}"]`) : null);
      const target = from ? cardInNextRow(from, key === 'arrowup' ? -1 : 1) : document.querySelector<HTMLElement>('#grid .card');
      if (target) selectClick(target.dataset.id!, e);
    }
  });
}

buildUi();
wireEvents();
setupInstall();
setupDragAndDrop();
render();
