// Removes resources (images, fonts, …) that a page lists but never uses.
//
// Many PDFs share one resource dictionary between all pages. Copying a page then
// copies everything in it, so an exported page could carry the pictures and fonts
// of pages that were deleted. Here every object that draws something with named
// resources (pages, forms, patterns, soft masks, Type3 fonts, annotation
// appearances, …) gets its own resource dictionary that keeps only the names its
// drawing instructions mention. Anything left over is then dropped by
// removeUnreachable in export.ts.
//
// The check is deliberately generous: a resource is kept when its name appears
// anywhere in the instructions as a /Name token. That can keep a little too much
// (never too little), and it needs no full content-stream parser.
import { deref, get } from './pdfobj';
import {
  PDFArray, PDFDict, PDFFlateStream, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream,
  decodePDFRawStream, type PDFContext, type PDFDocument, type PDFObject,
} from 'pdf-lib';

const N = (name: string) => PDFName.of(name);
const CATEGORIES = ['XObject', 'Font', 'ExtGState', 'Shading', 'Pattern', 'ColorSpace', 'Properties'];
/** Colour spaces used implicitly, without being named in the instructions */
const ALWAYS_KEPT = ['DefaultGray', 'DefaultRGB', 'DefaultCMYK'];
const READABLE_FILTERS = new Set(['FlateDecode', 'LZWDecode', 'ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode']);

/** Undoes a PNG (10–15) or TIFF (2) predictor. Returns null for layouts it doesn't know. */
export function unpredict(data: Uint8Array, parms: PDFDict | undefined): Uint8Array | null {
  const num = (key: string, fallback: number) => get(parms, key, PDFNumber)?.asNumber() ?? fallback;
  const predictor = num('Predictor', 1);
  if (predictor === 1) return data;
  const colors = num('Colors', 1);
  const bpc = num('BitsPerComponent', 8);
  const columns = num('Columns', 1);
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((columns * colors * bpc) / 8);
  if (predictor === 2) {
    if (bpc !== 8) return null;
    const out = data.slice();
    for (let row = 0; row < out.length; row += rowLen) {
      for (let i = bpp; i < rowLen && row + i < out.length; i++) out[row + i] = (out[row + i] + out[row + i - bpp]) & 0xff;
    }
    return out;
  }
  if (predictor < 10) return null;
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(rows * rowLen);
  let prev = new Uint8Array(rowLen);
  for (let r = 0; r < rows; r++) {
    const src = r * (rowLen + 1);
    const row = out.subarray(r * rowLen, (r + 1) * rowLen);
    for (let i = 0; i < rowLen; i++) {
      const x = data[src + 1 + i];
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v: number;
      switch (data[src]) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: return null;
      }
      row[i] = v & 0xff;
    }
    prev = row;
  }
  return out;
}

/** The decoded bytes of a stream, or null if they can't be read. */
export function streamBytes(context: PDFContext, stream: PDFStream): Uint8Array | null {
  try {
    if (stream instanceof PDFFlateStream) return stream.getUnencodedContents(); // made by pdf-lib itself
    if (!(stream instanceof PDFRawStream)) return stream.getContents();
    const filter = stream.dict.lookup(N('Filter'));
    const filters = filter instanceof PDFArray ? filter.asArray().map((f) => context.lookup(f)) : filter ? [filter] : [];
    if (!filters.every((f) => f instanceof PDFName && READABLE_FILTERS.has(f.decodeText()))) return null;
    const parms = stream.dict.lookup(N('DecodeParms'));
    const decoded = decodePDFRawStream(stream).decode();
    if (parms instanceof PDFDict) return filters.length === 1 ? unpredict(decoded, parms) : null;
    if (parms instanceof PDFArray && parms.asArray().some((p) => context.lookup(p) instanceof PDFDict)) return null;
    return decoded;
  } catch {
    return null;
  }
}

/** Every /Name token in some content, with #xx escapes decoded. */
export function nameTokens(bytes: Uint8Array): Set<string> {
  // One character per byte (TextDecoder's "latin1" is really windows-1252), split
  // only on PDF whitespace and delimiters, so raw bytes 0x80–0xFF stay as they are.
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const names = new Set<string>();
  for (const m of text.matchAll(/\/([^\0\t\n\f\r /[\]<>(){}%]*)/g)) {
    names.add(m[1].replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));
  }
  return names;
}

/**
 * Prunes the resources of everything the document refers to. Returns how many
 * resource dictionaries had to be kept whole because their drawing instructions
 * use an encoding this code can't read (rare; reported to the console).
 */
export function pruneResources(doc: PDFDocument): number {
  const { context } = doc;
  const pages = new Set<PDFObject>(doc.getPages().map((p) => p.node));
  const resolve = (o: PDFObject | undefined) => (o instanceof PDFRef ? context.lookup(o) : o);
  const dictOf = (o: PDFObject | undefined) => (o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : undefined);
  const isOtherPage = (o: PDFObject | undefined) =>
    o instanceof PDFDict && get(o, 'Type', PDFName) === N('Page') && !pages.has(o);
  let unreadable = 0;

  /** The drawing instructions of something that may use named resources. */
  const contentOf = (o: PDFObject): PDFStream[] | undefined => {
    if (o instanceof PDFStream) return [o]; // form, pattern, soft-mask group, appearance …
    if (!(o instanceof PDFDict)) return undefined;
    const streams = (x: PDFObject[]) => x.map(resolve).filter((s): s is PDFStream => s instanceof PDFStream);
    if (pages.has(o)) {
      const c = resolve(o.get(N('Contents')));
      return streams(c instanceof PDFArray ? c.asArray() : c ? [c] : []);
    }
    const procs = get(o, 'CharProcs', PDFDict); // Type3 font: its glyphs draw
    return procs ? streams(procs.entries().map(([, s]) => s)) : undefined;
  };

  const tokensOf = (streams: PDFStream[], into: Set<string>): boolean => {
    for (const s of streams) {
      const bytes = streamBytes(context, s);
      if (!bytes) return false;
      for (const name of nameTokens(bytes)) into.add(name);
    }
    return true;
  };

  /**
   * Adds the names used by drawings inside `o` that have no resources of their
   * own: by the PDF rules those borrow the resources of whatever draws them.
   * False if some of those instructions can't be read.
   */
  const borrowed = (o: PDFObject | undefined, into: Set<string>, seen: Set<PDFObject>): boolean => {
    const v = resolve(o);
    if (!v || seen.has(v) || isOtherPage(v)) return true;
    seen.add(v);
    const dict = dictOf(v);
    if (dict?.has(N('Resources'))) return true; // has its own: pruned when the walk reaches it
    // Forms (incl. soft-mask groups and appearances), tiling patterns and Type3 glyphs draw; images don't.
    const draws = (v instanceof PDFStream && (get(dict!, 'Subtype', PDFName) === N('Form') || dict!.has(N('PatternType'))))
      || !!dict?.has(N('CharProcs'));
    if (draws && !tokensOf(contentOf(v) ?? [], into)) return false;
    const children = dict ? dict.entries().map(([, x]) => x) : v instanceof PDFArray ? v.asArray() : [];
    return children.every((c) => borrowed(c, into, seen));
  };

  /** Gives `dict` its own resource dictionary with only the entries its drawing uses. */
  const prune = (dict: PDFDict, content: PDFStream[]): void => {
    const resources = get(dict, 'Resources', PDFDict);
    if (!resources) return;
    const used = new Set(ALWAYS_KEPT);
    const fail = () => { unreadable++; };
    if (!tokensOf(content, used)) return fail();
    // Add what kept resources borrow, until nothing new turns up.
    const expanded = new Set<string>();
    for (let grew = true; grew;) {
      grew = false;
      for (const category of CATEGORIES) {
        for (const [key, value] of get(resources, category, PDFDict)?.entries() ?? []) {
          const id = `${category}/${key.decodeText()}`;
          if (!used.has(key.decodeText()) || expanded.has(id)) continue;
          expanded.add(id);
          const before = used.size;
          if (!borrowed(value, used, new Set())) return fail();
          if (used.size > before) grew = true;
        }
      }
    }
    const own = context.obj({});
    for (const [key, value] of resources.entries()) {
      const sub = CATEGORIES.includes(key.decodeText()) ? deref(context, value, PDFDict) : undefined;
      if (!sub) { own.set(key, value); continue; } // ProcSet etc.
      const kept = context.obj({});
      for (const [name, ref] of sub.entries()) if (used.has(name.decodeText())) kept.set(name, ref);
      own.set(key, kept);
    }
    dict.set(N('Resources'), own);
  };

  // Walk everything the output refers to (never into pages that aren't exported),
  // pruning each drawing's resources before following them.
  const seen = new Set<PDFObject>();
  const walk = (o: PDFObject | undefined): void => {
    const v = resolve(o);
    if (!v || seen.has(v) || isOtherPage(v)) return;
    seen.add(v);
    const dict = dictOf(v);
    if (dict?.has(N('Resources'))) {
      const content = contentOf(v);
      if (content) prune(dict, content);
    }
    if (dict) for (const [, x] of dict.entries()) walk(x);
    else if (v instanceof PDFArray) for (const x of v.asArray()) walk(x);
  };
  walk(context.trailerInfo.Root);
  if (unreadable) console.warn(`Kept ${unreadable} resource list(s) whole: their drawing instructions use an encoding this app can't read.`);
  return unreadable;
}
