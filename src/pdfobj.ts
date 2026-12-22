// Type-checked access to PDF objects. pdf-lib's lookupMaybe throws when an object
// has an unexpected type, which malformed (or just unusual) files do have. These
// return undefined instead, so odd input is skipped rather than failing an export.
import { PDFName, PDFNumber, type PDFContext, type PDFDict, type PDFObject, type PDFPage } from 'pdf-lib';

type Kind<T> = { prototype: T };

/** `dict[key]`, resolved, if it has the given type */
export function get<T>(dict: PDFDict | undefined, key: string, type: Kind<T>): T | undefined {
  const value = dict?.lookup(PDFName.of(key));
  return value instanceof (type as unknown as abstract new () => T) ? value : undefined;
}

/** The object behind a reference (or the object itself), if it has the given type */
export function deref<T>(context: PDFContext, obj: PDFObject | undefined, type: Kind<T>): T | undefined {
  const value = obj === undefined ? undefined : context.lookup(obj);
  return value instanceof (type as unknown as abstract new () => T) ? value : undefined;
}

export interface Box { x: number; y: number; width: number; height: number }

/** The same box with its corners in the usual order (files may list them either way round). */
const upright = ({ x, y, width, height }: Box): Box =>
  ({ x: Math.min(x, x + width), y: Math.min(y, y + height), width: Math.abs(width), height: Math.abs(height) });

/**
 * The part of a page that viewers (and pdf.js) show, in the page's own units and before
 * /Rotate: the crop box, but never more than the media box.
 */
export function visibleBox(page: PDFPage): Box {
  const media = upright(page.getMediaBox());
  const crop = upright(page.getCropBox());
  const x = Math.max(media.x, crop.x);
  const y = Math.max(media.y, crop.y);
  const width = Math.min(media.x + media.width, crop.x + crop.width) - x;
  const height = Math.min(media.y + media.height, crop.y + crop.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : media;
}

/** Points per page unit: 1, except in files that set /UserUnit (very large drawings). */
export function userUnit(page: PDFPage): number {
  const unit = get(page.node, 'UserUnit', PDFNumber)?.asNumber() ?? 1;
  return unit > 0 ? unit : 1;
}

/** A page's size in points as it is shown (own /Rotate applied) */
export function shownSize(page: PDFPage): [number, number] {
  const { width, height } = visibleBox(page);
  const unit = userUnit(page);
  return page.getRotation().angle % 180 === 0 ? [width * unit, height * unit] : [height * unit, width * unit];
}
