// Builds the output PDF from the page model. Runs entirely in memory.
import { deref, get, userUnit, visibleBox } from './pdfobj';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFPage, PDFRawStream, PDFRef, PDFStream, PDFString, degrees, type PDFObject } from 'pdf-lib';
import { objectsPerPause } from './dom';
import { pruneResources, streamBytes } from './prune';
import { orientPaper, stripInvisible, type Margins, type PageItem, type SourcePage } from './model';

/** A problem with the user's file, with a message that can be shown as is. */
export class ExportError extends Error {}

/** Document info as shown in the Export and Split windows. Empty values are not written. */
export const INFO_KEYS = ['title', 'author', 'subject', 'keywords'] as const;
export type InfoKey = (typeof INFO_KEYS)[number];
export type DocInfo = Partial<Record<InfoKey, string>>;

export interface BuildOptions {
  /** Leave out the document info (app name, dates) and per-page metadata / editing history. */
  stripMetadata?: boolean;
  /** Written to the new file, whether or not the old metadata is removed. */
  info?: DocInfo;
  /** The page's number as the user sees it, for error messages (default: its place in `pages`) */
  positionOf?: (p: PageItem) => number;
  /** Called when some page's unused resources could not be removed (see prune.ts). */
  onKeptWhole?: (count: number) => void;
}

const norm = (deg: number) => (((deg % 360) + 360) % 360);

/** Crop margins as shown (own /Rotate applied, in points) turned into the page's unrotated user space. */
function marginsInUserSpace(m: Margins, ownRotation: number, unit: number): Margins {
  const shown = [m.t, m.r, m.b, m.l].map((v) => v / unit);
  const k = norm(ownRotation) / 90;
  const at = (i: number) => shown[(i + k) % 4];
  return { t: at(0), r: at(1), b: at(2), l: at(3) };
}

/** The visible box of a source page after cropping, in user space. */
function croppedBox(page: PDFPage, crop: Margins | undefined) {
  const box = visibleBox(page);
  const m = crop ? marginsInUserSpace(crop, page.getRotation().angle, userUnit(page)) : { t: 0, r: 0, b: 0, l: 0 };
  return { x: box.x + m.l, y: box.y + m.b, width: box.width - m.l - m.r, height: box.height - m.t - m.b };
}

/** Draws a source page (already copied into `out`) scaled to fit new paper, centred, with its own rotation baked in. */
async function addFittedPage(out: PDFDocument, copied: PDFPage, p: SourcePage, position: number): Promise<PDFPage> {
  // Work on a second page object with its drawing instructions decoded here:
  // pdf-lib's own decoding ignores predictors, which would leave the page blank.
  // (It is never added to the page list, so it isn't saved. Its fonts and images stay shared.)
  const node = copied.node.clone();
  const src = PDFPage.of(node, out.context.register(node), out);
  const contents = src.node.get(PDFName.of('Contents'));
  const resolved = contents instanceof PDFRef ? out.context.lookup(contents) : contents;
  const parts = (resolved instanceof PDFArray ? resolved.asArray() : resolved ? [resolved] : [])
    .map((s) => (s instanceof PDFRef ? out.context.lookup(s) : s));
  const decoded = parts.map((s) => (s instanceof PDFStream ? streamBytes(out.context, s) : null));
  if (decoded.some((d) => !d)) {
    throw new ExportError(`Page ${position} can’t be resized: its drawing instructions use an encoding this app can’t read. Set its page size back to Keep and export again.`);
  }
  src.node.set(PDFName.of('Contents'), out.context.obj(decoded.map((d) => out.context.register(PDFRawStream.of(out.context.obj({}), d!)))));
  const box = croppedBox(src, p.crop);
  const own = norm(src.getRotation().angle);
  const [shownW, shownH] = own % 180 ? [box.height, box.width] : [box.width, box.height];
  const [W, H] = orientPaper(p.fit!, shownW, shownH);
  const s = Math.min(W / shownW, H / shownH);
  const embedded = await out.embedPage(src, { left: box.x, bottom: box.y, right: box.x + box.width, top: box.y + box.height });
  // pdf-lib rotates counter-clockwise; /Rotate turns clockwise.
  const a = (-own * Math.PI) / 180;
  const corners = [[0, 0], [box.width * s, 0], [0, box.height * s], [box.width * s, box.height * s]]
    .map(([x, y]) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)]);
  const minX = Math.min(...corners.map((c) => c[0]));
  const minY = Math.min(...corners.map((c) => c[1]));
  const page = out.addPage([W, H]);
  page.drawPage(embedded, {
    x: (W - shownW * s) / 2 - minX,
    y: (H - shownH * s) / 2 - minY,
    xScale: s, yScale: s, rotate: degrees(-own),
  });
  return page;
}

export async function buildPdf(
  pages: PageItem[],
  sources: ReadonlyMap<string, PDFDocument>,
  options: BuildOptions = {},
): Promise<Uint8Array> {
  // updateMetadata: false stops pdf-lib from stamping its own name and URL.
  const out = await PDFDocument.create({ updateMetadata: false });
  const source = (id: string) => {
    const doc = sources.get(id);
    if (!doc) throw new Error(`Missing source ${id}`);
    return doc;
  };

  const used = new Set<PDFPage>();
  const copiedFrom: CopiedPage[] = []; // for re-pointing links, see cleanAnnotations
  const marked = markLayers(pages, sources);
  try {
    // Copy each source's pages in one call so shared resources (fonts, images)
    // are copied only once instead of once per page.
    const needed = new Map<string, number[]>();
    for (const p of pages) {
      if (p.kind !== 'source') continue;
      const list = needed.get(p.sourceId) ?? [];
      if (!list.includes(p.index)) list.push(p.index);
      needed.set(p.sourceId, list);
    }
    const copied = new Map<string, Map<number, PDFPage>>();
    for (const [sourceId, indices] of needed) {
      const result = await out.copyPages(source(sourceId), indices);
      copied.set(sourceId, new Map(indices.map((idx, i) => [idx, result[i]])));
    }

    for (const [position, p] of pages.entries()) {
      if (p.kind === 'blank') {
        const page = out.addPage([p.width, p.height]);
        if (p.rotation) page.setRotation(degrees(p.rotation));
        continue;
      }
      let page: PDFPage;
      const original = copied.get(p.sourceId)!.get(p.index)!;
      if (p.fit) {
        page = await addFittedPage(out, original, p, options.positionOf?.(p) ?? position + 1);
      } else {
        // The same source page used twice with different crops needs its own copy.
        page = used.has(original) ? (await out.copyPages(source(p.sourceId), [p.index]))[0] : original;
        used.add(page);
        out.addPage(page);
        copiedFrom.push({ page, sourceId: p.sourceId, index: p.index });
        if (p.crop) {
          const b = croppedBox(page, p.crop);
          page.setCropBox(b.x, b.y, b.width, b.height);
        }
      }
      page.setRotation(degrees(norm(page.getRotation().angle + p.rotation)));
    }

    await out.flush(); // embed resized pages now, so the clean-up below sees everything
  } finally {
    unmarkLayers(marked); // leave the loaded files as they were
  }
  cleanAnnotations(out, copiedFrom, sources, !!options.stripMetadata);
  if (!options.stripMetadata) {
    const now = new Date();
    out.setProducer('old-school-cool-pdf-tool (runs locally in your browser)');
    out.setCreator('old-school-cool-pdf-tool');
    out.setCreationDate(now);
    out.setModificationDate(now);
  }
  writeInfo(out, options.info ?? {});
  // Article threads (/B beads) belong to the source's catalog, which isn't copied; their info names an author.
  // Page-level actions (on open/close) can point anywhere, like annotation actions.
  // Presentation steps (/PresSteps) can hold scripts too.
  for (const page of out.getPages()) for (const key of ['B', 'AA', 'PresSteps']) page.node.delete(PDFName.of(key));
  const keptWhole = pruneResources(out);
  if (keptWhole) options.onKeptWhole?.(keptWhole);
  removeUnreachable(out);
  if (options.stripMetadata) stripMetadata(out);
  writeLayers(out);
  removeUnreachable(out); // what stripping and merging layers left behind
  return out.save({ objectsPerTick: objectsPerPause() });
}

/** The title, author, subject and keywords in a loaded file's document info (not XMP). Missing, empty or damaged ones are left out. */
export function readInfo(doc: PDFDocument): DocInfo {
  const dict = deref(doc.context, doc.context.trailerInfo.Info, PDFDict);
  const info: DocInfo = {};
  for (const [key, name] of [['title', 'Title'], ['author', 'Author'], ['subject', 'Subject'], ['keywords', 'Keywords']] as const) {
    const value = get(dict, name, PDFString) ?? get(dict, name, PDFHexString);
    if (!value) continue;
    try {
      // PDF 2.0 also allows UTF-8, marked by its first three bytes; pdf-lib doesn't know that.
      const bytes = value.asBytes();
      const utf8 = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
      // What is saved must be visible in the box: no invisible characters, one line, no long gaps.
      const text = (utf8 ? new TextDecoder().decode(bytes) : value.decodeText())
        .replace(/\u001b[\w-]{2,12}\u001b/g, '') // language codes, not part of the text
        .replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]/gu, '')
        .replace(/[\p{Cc}\s]+/gu, ' ')
        .trim();
      if (text) info[key] = text;
    } catch (e) { console.warn(e); }
  }
  return info;
}

/** Writes only what is in the boxes; with nothing there, no info dictionary is created here. */
function writeInfo(out: PDFDocument, info: DocInfo): void {
  const [title, author, subject, keywords] = INFO_KEYS.map((key) => {
    const text = info[key]?.trim() ?? '';
    return stripInvisible(text).trim() ? text : ''; // only invisible marks counts as empty
  });
  if (title) out.setTitle(title);
  if (author) out.setAuthor(author);
  if (subject) out.setSubject(subject);
  if (keywords) out.setKeywords([keywords]); // one entry: pdf-lib joins several with spaces, losing the commas
}

const N = (name: string) => PDFName.of(name);

/** Calls `fn` for every dictionary in the document, direct or indirect (stream dictionaries included). */
function forEachDict(out: PDFDocument, fn: (dict: PDFDict) => void): void {
  const seen = new Set<PDFObject>();
  const visit = (o: PDFObject): void => {
    if (seen.has(o)) return;
    seen.add(o);
    const dict = o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : undefined;
    if (dict) { fn(dict); for (const [, v] of dict.entries()) visit(v); }
    else if (o instanceof PDFArray) for (const v of o.asArray()) visit(v);
  };
  for (const [, o] of out.context.enumerateIndirectObjects()) visit(o);
}

/** Replaces references everywhere, however deeply nested in dictionaries and arrays. */
function replaceRefs(out: PDFDocument, replace: ReadonlyMap<PDFRef, PDFRef>): void {
  const seen = new Set<PDFObject>();
  const visit = (o: PDFObject): void => {
    if (seen.has(o)) return;
    seen.add(o);
    const dict = o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : undefined;
    if (dict) {
      for (const [key, v] of dict.entries()) {
        if (v instanceof PDFRef && replace.has(v)) dict.set(key, replace.get(v)!);
        else visit(v);
      }
    } else if (o instanceof PDFArray) {
      o.asArray().forEach((v, i) => {
        if (v instanceof PDFRef && replace.has(v)) o.set(i, replace.get(v)!);
        else visit(v);
      });
    }
  };
  for (const [, o] of out.context.enumerateIndirectObjects()) visit(o);
}

/**
 * Removes XMP metadata, editing-application data and last-modified dates from
 * every object (pages, embedded graphics, images, …), the dates and sizes stored
 * with attached files, and the creator info of layers.
 */
function stripMetadata(out: PDFDocument): void {
  forEachDict(out, (dict) => {
    if (dict === out.catalog) return;
    for (const key of ['Metadata', 'PieceInfo', 'LastModified']) dict.delete(N(key));
    if (get(dict, 'Type', PDFName) === N('OCG')) dict.delete(N('Usage'));
    dict.delete(N('OPI')); // prepress links: file paths of high-resolution originals
    // Attached files: their streams are listed under /EF (and related files under /RF) of a
    // file specification; their /Type is optional. /CI holds custom fields like author and date.
    const params = (file: PDFObject) => deref(out.context, file, PDFStream)?.dict.delete(N('Params'));
    for (const [, file] of get(dict, 'EF', PDFDict)?.entries() ?? []) params(file);
    for (const [, list] of get(dict, 'RF', PDFDict)?.entries() ?? []) {
      for (const item of deref(out.context, list, PDFArray)?.asArray() ?? []) params(item);
    }
    if (dict.has(N('EF'))) dict.delete(N('CI'));
    if (get(dict, 'Type', PDFName) === N('EmbeddedFile')) dict.delete(N('Params'));
  });
}

// ---- Layers (optional content) ----------------------------------------------
// Which layers are shown lives in the source's catalog, which isn't copied. So the
// layers are marked with their visibility before copying, and the output gets its
// own layer list from the marked layers that the exported pages still use.
const LAYER_MARK = N('OSCVisible');
/** Which source layer a copy came from, so copies made by separate copyPages calls can be merged */
const LAYER_ID = N('OSCLayer');

/** Marks every layer of the sources used; returns them so the marks can be removed again. */
function markLayers(pages: PageItem[], sources: ReadonlyMap<string, PDFDocument>): PDFDict[] {
  const marked: PDFDict[] = [];
  for (const id of new Set(pages.flatMap((p) => (p.kind === 'source' ? [p.sourceId] : [])))) {
    const doc = sources.get(id);
    const props = get(doc?.catalog, 'OCProperties', PDFDict);
    if (!doc || !props) continue;
    const config = get(props, 'D', PDFDict);
    const refs = (key: string) => new Set(get(config, key, PDFArray)?.asArray() ?? []);
    const [on, off] = [refs('ON'), refs('OFF')];
    const baseOff = get(config, 'BaseState', PDFName) === N('OFF');
    for (const ref of get(props, 'OCGs', PDFArray)?.asArray() ?? []) {
      const layer = deref(doc.context, ref, PDFDict);
      if (!layer) continue;
      layer.set(LAYER_MARK, doc.context.obj(baseOff ? on.has(ref) : !off.has(ref)));
      layer.set(LAYER_ID, PDFString.of(`${id}/${ref.toString()}`));
      marked.push(layer);
    }
  }
  return marked;
}

function unmarkLayers(marked: PDFDict[]): void {
  for (const layer of marked) { layer.delete(LAYER_MARK); layer.delete(LAYER_ID); }
}

/** Gives the output a layer list: one entry per source layer its pages still use. */
function writeLayers(out: PDFDocument): void {
  const copies = out.context.enumerateIndirectObjects()
    .filter((e): e is [PDFRef, PDFDict] => e[1] instanceof PDFDict && e[1].has(LAYER_MARK));
  if (!copies.length) return;
  // A page copied twice (or resized) brings its own copy of each layer: point all uses at the first one.
  const first = new Map<string, PDFRef>();
  const replace = new Map<PDFRef, PDFRef>();
  for (const [ref, layer] of copies) {
    const id = layer.lookup(LAYER_ID, PDFString).asString();
    const keep = first.get(id);
    if (keep) replace.set(ref, keep); else first.set(id, ref);
  }
  if (replace.size) replaceRefs(out, replace);
  const layers = [...first.values()];
  const off = layers.filter((ref) => String(out.context.lookup(ref, PDFDict).get(LAYER_MARK)) === 'false');
  for (const [, layer] of copies) {
    layer.delete(LAYER_MARK);
    layer.delete(LAYER_ID);
  }
  out.catalog.set(N('OCProperties'), out.context.obj({ OCGs: layers, D: { Order: layers, OFF: off } }));
}

interface CopiedPage { page: PDFPage; sourceId: string; index: number }

/** A destination as an array [page, /Fit …], looked up through references. */
function destArray(doc: PDFDocument, dest: PDFObject | undefined): PDFArray | undefined {
  const d = dest instanceof PDFRef ? doc.context.lookup(dest) : dest;
  return d instanceof PDFArray ? d : undefined;
}

/**
 * Copied annotations can point at pages that are not in the output (links to a
 * deleted page, a table of contents), and pdf-lib copies those target pages along
 * as hidden extra objects. So every link is re-pointed: to the exported copy of its
 * target page when there is one, otherwise the link is removed. Every annotation is
 * tied to its new page. With `strip`, comment author names and dates are removed.
 */
function cleanAnnotations(out: PDFDocument, copied: CopiedPage[], sources: ReadonlyMap<string, PDFDocument>, strip: boolean): void {
  // Output page for each source page (the first copy, if a page is used twice)
  const target = new Map<string, PDFRef>();
  for (const c of copied) {
    const key = `${c.sourceId}:${c.index}`;
    if (!target.has(key)) target.set(key, c.page.ref);
  }
  const indexOf = new Map<string, Map<PDFRef, number>>();
  const pageIndex = (sourceId: string, ref: PDFObject | undefined) => {
    const doc = sources.get(sourceId)!;
    if (!indexOf.has(sourceId)) indexOf.set(sourceId, new Map(doc.getPages().map((pg, i) => [pg.ref, i])));
    return ref instanceof PDFRef ? indexOf.get(sourceId)!.get(ref) : undefined;
  };
  const origin = new Map(copied.map((c) => [c.page, c]));
  const kept: PDFObject[] = [];

  for (const page of out.getPages()) {
    const annots = get(page.node, 'Annots', PDFArray);
    if (!annots) continue;
    const from = origin.get(page);
    const srcAnnots = from && get(sources.get(from.sourceId)!.getPage(from.index).node, 'Annots', PDFArray);
    /** New destination for a copied one, or null when its page isn't exported. */
    const retarget = (outDest: PDFObject | undefined, srcDest: PDFObject | undefined): PDFArray | null => {
      const o = destArray(out, outDest);
      const s = from && destArray(sources.get(from.sourceId)!, srcDest);
      if (!o || !s || !from) return null; // named destinations live in the source's catalog, which isn't copied
      const idx = pageIndex(from.sourceId, s.get(0));
      const ref = idx === undefined ? undefined : target.get(`${from.sourceId}:${idx}`);
      if (!ref) return null;
      return out.context.obj([ref, ...o.asArray().slice(1)]);
    };
    const keep: PDFObject[] = [];
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i);
      const annot = deref(out.context, ref, PDFDict);
      if (!annot) continue;
      const src = srcAnnots ? deref(sources.get(from!.sourceId)!.context, srcAnnots.get(i), PDFDict) : undefined;
      if (annot.has(N('Dest'))) {
        const dest = retarget(annot.get(N('Dest')), src?.get(N('Dest')));
        if (!dest) continue;
        annot.set(N('Dest'), dest);
      }
      // Only simple actions are kept: go to a page, open a web address, a viewer command.
      // Form actions (reset, submit, hide, import), article threads, scripts and so on
      // can name fields or objects on other pages, which would then travel along.
      annot.delete(N('AA'));
      const action = get(annot, 'A', PDFDict);
      if (action) {
        action.delete(N('Next')); // chained actions could point anywhere
        const kind = get(action, 'S', PDFName);
        if (kind === N('GoTo')) {
          const dest = retarget(action.get(N('D')), get(src, 'A', PDFDict)?.get(N('D')));
          if (!dest) continue;
          action.set(N('D'), dest);
          action.delete(N('SD')); // a structure destination leads into the whole tag tree, which isn't exported
        } else if (kind !== N('URI') && kind !== N('Named')) {
          annot.delete(N('A'));
        }
      }
      annot.set(N('P'), page.ref);
      // Form widgets lose their link to the form (which isn't exported); for them /T is the field name.
      const widget = get(annot, 'Subtype', PDFName) === N('Widget');
      if (widget) annot.delete(N('Parent'));
      if (strip) {
        for (const key of widget ? ['M'] : ['T', 'M', 'CreationDate']) annot.delete(N(key));
        // A signature names the signer and the date (and no longer matches the edited file anyway).
        if (widget && get(annot, 'FT', PDFName) === N('Sig')) annot.delete(N('V'));
      }
      keep.push(ref);
    }
    if (keep.length) page.node.set(N('Annots'), out.context.obj(keep));
    else page.node.delete(N('Annots'));
    kept.push(...keep);
  }
  // Replies and pop-ups may refer to comments that were left behind.
  const keptSet = new Set(kept);
  for (const ref of kept) {
    const annot = deref(out.context, ref, PDFDict)!;
    for (const key of ['IRT', 'Parent', 'Popup']) {
      const other = annot.get(N(key));
      if (other !== undefined && !(other instanceof PDFRef && keptSet.has(other))) annot.delete(N(key));
    }
  }
}

/**
 * Deletes every object the document no longer refers to, so nothing unused is
 * saved. As a safety net, a page, annotation or form field that isn't part of
 * the output is never kept, even if something still points at it (that
 * reference then reads as null).
 */
function removeUnreachable(out: PDFDocument): void {
  const { context } = out;
  const pages = new Set(out.getPages().map((p) => p.ref));
  const annots = new Set(out.getPages().flatMap((p) => get(p.node, 'Annots', PDFArray)?.asArray() ?? []));
  /** Pages, annotations and form fields that aren't part of the output, and article threads */
  const leftOut = (ref: PDFRef, value: PDFObject | undefined) => {
    if (!(value instanceof PDFDict)) return false;
    const type = get(value, 'Type', PDFName);
    if (type === N('Page')) return !pages.has(ref);
    // Article threads and the tag (structure) tree belong to the source's catalog, which isn't copied.
    if (type && ['Thread', 'Bead', 'StructTreeRoot', 'StructElem', 'MCR', 'OBJR'].includes(type.decodeText())) return true;
    const isAnnot = type === N('Annot') || (value.has(N('Subtype')) && value.has(N('Rect')));
    return (isAnnot || value.has(N('FT'))) && !annots.has(ref);
  };
  const seen = new Set<PDFRef>();
  const visit = (obj: PDFObject | undefined): void => {
    if (obj instanceof PDFRef) {
      if (seen.has(obj)) return;
      const value = context.lookup(obj);
      if (leftOut(obj, value)) return;
      seen.add(obj);
      visit(value);
    } else if (obj instanceof PDFDict) {
      for (const [, value] of obj.entries()) visit(value);
    } else if (obj instanceof PDFArray) {
      for (let i = 0; i < obj.size(); i++) visit(obj.get(i));
    } else if (obj instanceof PDFStream) {
      visit(obj.dict);
    }
  };
  visit(context.trailerInfo.Root);
  visit(context.trailerInfo.Info);
  for (const [ref] of context.enumerateIndirectObjects()) if (!seen.has(ref)) context.delete(ref);
}
