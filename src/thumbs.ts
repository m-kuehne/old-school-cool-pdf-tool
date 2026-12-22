// Page rendering with pdf.js: thumbnails (queued, cached) and one-off previews.
import { AnnotationMode, type PDFDocumentProxy } from 'pdfjs-dist';
import { shapedSize, type SourcePage } from './model';

export const SIZES = { s: [92, 118], m: [148, 190], l: [224, 288] } as const;
export type SizeKey = keyof typeof SIZES;
export const isSizeKey = (v: unknown): v is SizeKey => v === 's' || v === 'm' || v === 'l';

/**
 * Renders one page, with its crop, resize and rotation, to a PNG blob URL that
 * fits in maxW × maxH CSS pixels. The caller owns (and must revoke) the URL.
 */
export async function renderPageToBlobUrl(
  doc: PDFDocumentProxy, item: SourcePage, maxW: number, maxH: number,
): Promise<string> {
  const page = await doc.getPage(item.index + 1);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvases: HTMLCanvasElement[] = [];
  const canvas = (w: number, h: number) => {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.ceil(w));
    c.height = Math.max(1, Math.ceil(h));
    canvases.push(c);
    return c;
  };
  try {
    let out: HTMLCanvasElement;
    if (!item.crop && !item.fit) {
      // Fast path: pdf.js applies both rotations itself.
      const rot = (page.rotate + item.rotation) % 360;
      const base = page.getViewport({ scale: 1, rotation: rot });
      const viewport = page.getViewport({ scale: Math.min(maxW / base.width, maxH / base.height) * dpr, rotation: rot });
      out = canvas(viewport.width, viewport.height);
      await page.render({ canvas: out, viewport }).promise;
    } else {
      const base = page.getViewport({ scale: 1, rotation: page.rotate });
      const m = item.crop ?? { t: 0, r: 0, b: 0, l: 0 };
      const [cw, ch] = [base.width - m.l - m.r, base.height - m.t - m.b];
      const [sw, sh] = shapedSize([base.width, base.height], item.crop, item.fit);
      const turned = item.rotation % 180 !== 0;
      const [fw, fh] = turned ? [sh, sw] : [sw, sh];
      const k = Math.min(maxW / fw, maxH / fh) * dpr; // device pixels per point
      const f = Math.min(sw / cw, sh / ch);           // content scale inside the new paper (1 without resize)
      const r = k * f;
      // Render only the part that is left: a small crop is magnified, and the whole page at
      // that scale could be larger than the browser allows a canvas to be.
      const viewport = page.getViewport({ scale: r, rotation: page.rotate, offsetX: -m.l * r, offsetY: -m.t * r });
      const part = canvas(cw * r, ch * r);
      // A resized page is exported without its comments and form fields, so don't show them.
      const annotationMode = item.fit ? AnnotationMode.DISABLE : AnnotationMode.ENABLE;
      await page.render({ canvas: part, viewport, annotationMode }).promise;
      // Centre it on the (resized) paper.
      const shaped = canvas(sw * k, sh * k);
      const sctx = shaped.getContext('2d')!;
      sctx.fillStyle = '#fff';
      sctx.fillRect(0, 0, shaped.width, shaped.height);
      sctx.drawImage(part, (shaped.width - cw * r) / 2, (shaped.height - ch * r) / 2);
      if (!item.rotation) out = shaped;
      else {
        out = canvas(turned ? shaped.height : shaped.width, turned ? shaped.width : shaped.height);
        const octx = out.getContext('2d')!;
        octx.translate(out.width / 2, out.height / 2);
        octx.rotate((item.rotation * Math.PI) / 180);
        octx.drawImage(shaped, -shaped.width / 2, -shaped.height / 2);
      }
    }
    const blob = await new Promise<Blob | null>((res) => out.toBlob(res, 'image/png'));
    if (!blob) throw new Error('Could not encode the page image');
    return URL.createObjectURL(blob);
  } finally {
    for (const c of canvases) c.width = c.height = 0; // release the bitmaps right away
    page.cleanup();
  }
}

interface Job { key: string; page: SourcePage; size: SizeKey }

/**
 * Renders thumbnails two at a time, visible pages first, and keeps them as blob URLs in a bounded
 * LRU cache. Finished images are filled into every `<img data-key>` on screen.
 */
export class ThumbRenderer {
  private readonly cache = new Map<string, string>(); // Map order = least recently used first
  private readonly pending = new Set<string>();
  private queue: Job[] = [];
  private active = 0;

  constructor(
    private readonly getDoc: (sourceId: string) => PDFDocumentProxy | undefined,
    private readonly onActivity: (busy: boolean) => void,
    private readonly limit = 400,
  ) {}

  static key(p: SourcePage, size: SizeKey): string {
    const crop = p.crop ? [p.crop.t, p.crop.r, p.crop.b, p.crop.l].map((v) => v.toFixed(1)).join(',') : '';
    return `${size}:${p.sourceId}:${p.index}:${p.rotation}:${crop}:${p.fit ?? ''}`;
  }

  /** Cached URL for a key, marking it as recently used. */
  get(key: string): string | undefined {
    const url = this.cache.get(key);
    if (url) { this.cache.delete(key); this.cache.set(key, url); }
    return url;
  }

  request(page: SourcePage, size: SizeKey): void {
    const key = ThumbRenderer.key(page, size);
    if (this.cache.has(key) || this.pending.has(key)) return;
    this.pending.add(key);
    this.queue.push({ key, page, size });
    this.pump();
  }

  /** Drops queued jobs whose image is no longer on screen (after delete, clear, rotate, resize). */
  prune(): void {
    this.queue = this.queue.filter((j) => {
      const keep = imagesFor(j.key).length > 0;
      if (!keep) this.pending.delete(j.key);
      return keep;
    });
    this.onActivity(this.active > 0 || this.queue.length > 0);
  }

  private pump(): void {
    while (this.active < 2 && this.queue.length) {
      const job = this.next();
      const doc = this.getDoc(job.page.sourceId);
      if (!doc) { this.pending.delete(job.key); continue; }
      this.active++;
      const [w, h] = SIZES[job.size];
      renderPageToBlobUrl(doc, job.page, w, h)
        .then((url) => { this.store(job.key, url); show(job.key, url); })
        .catch(() => show(job.key, null))
        .finally(() => { this.pending.delete(job.key); this.active--; this.pump(); });
    }
    this.onActivity(this.active > 0 || this.queue.length > 0);
  }

  /**
   * Pages on screen first, top to bottom, then the newest request: after a jump to the end of a
   * long document, or an edit, those pages don't wait behind earlier ones.
   */
  private next(): Job {
    let best = this.queue.length - 1;
    let bestTop = Infinity;
    this.queue.forEach((job, i) => {
      for (const img of imagesFor(job.key)) {
        const top = screenTop(img);
        if (top !== null && top < bestTop) { best = i; bestTop = top; }
      }
    });
    return this.queue.splice(best, 1)[0];
  }

  private store(key: string, url: string): void {
    this.cache.set(key, url);
    for (const [old, oldUrl] of this.cache) {
      if (this.cache.size <= this.limit) break;
      if (imagesFor(old).length) continue; // still on screen: keep it
      this.cache.delete(old);
      URL.revokeObjectURL(oldUrl);
    }
  }
}

/** Where a thumbnail is in the window (its top edge, in px), or null when it is off screen. */
const screenTop = (el: Element) => {
  const r = el.closest('.paper')?.getBoundingClientRect();
  return r && r.bottom > 0 && r.top < innerHeight ? r.top + r.left / 1e4 : null;
};
const imagesFor = (key: string) => document.querySelectorAll<HTMLImageElement>(`img[data-key="${CSS.escape(key)}"]`);

/** Swaps the loading skeleton on every matching card for the image (or a "No preview" note). */
function show(key: string, url: string | null): void {
  imagesFor(key).forEach((img) => {
    if (url) img.src = url;
    const paper = img.closest('.paper');
    paper?.classList.remove('loading');
    paper?.querySelector('.skel')?.remove();
    if (!url) paper?.classList.add('failed');
  });
}
