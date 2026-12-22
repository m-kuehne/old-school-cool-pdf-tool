// Opens a PDF for editing with pdf-lib and turns failures into messages a person can act on.
import { PDFDocument } from 'pdf-lib';
import { objectsPerPause } from './dom';

export async function loadForEditing(bytes: Uint8Array, displayName: string): Promise<PDFDocument> {
  let doc: PDFDocument;
  try {
    // ignoreEncryption lets us detect encryption reliably via isEncrypted instead of parsing error text.
    doc = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true, parseSpeed: objectsPerPause() });
  } catch (e) {
    console.error(e);
    throw new Error(`“${displayName}” could not be read as a PDF.`);
  }
  // Encrypted content (even "owner password only") can't be copied correctly, so refuse it.
  if (doc.isEncrypted) throw new Error(`“${displayName}” is password-protected or encrypted and can’t be edited yet.`);
  return doc;
}

// ---- Images ---------------------------------------------------------------
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp'];
export const isImageFile = (f: File) => IMAGE_TYPES.includes(f.type) || /\.(jpe?g|png|webp|gif|bmp)$/i.test(f.name);

/**
 * One-page PDF showing an encoded JPEG or PNG. The page keeps the picture's
 * proportions and is scaled to fit A4 (portrait or landscape, as the picture).
 */
export async function imagePdf(bytes: Uint8Array, kind: 'jpg' | 'png'): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const img = kind === 'jpg' ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
  const [W, H] = img.width > img.height ? [842, 595] : [595, 842];
  const s = Math.min(W / img.width, H / img.height);
  const page = doc.addPage([img.width * s, img.height * s]);
  page.drawImage(img, { x: 0, y: 0, width: img.width * s, height: img.height * s });
  return doc.save();
}

/**
 * Turns a picture file into a one-page PDF. It is decoded by the browser first,
 * so phone photos come out the right way up (EXIF orientation) and any format
 * the browser can show works. Photos stay JPEG; other pictures become PNG.
 */
export async function imageFileToPdf(file: File, displayName: string): Promise<Uint8Array> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch (e) {
    console.warn(e);
    throw new Error(`“${displayName}” could not be read as a picture.`);
  }
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  try {
    const ctx = canvas.getContext('2d')!;
    const photo = file.type === 'image/jpeg' || /\.jpe?g$/i.test(file.name);
    if (photo) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
    ctx.drawImage(bitmap, 0, 0);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, photo ? 'image/jpeg' : 'image/png', 0.92));
    if (!blob) throw new Error(`“${displayName}” could not be converted.`);
    return await imagePdf(new Uint8Array(await blob.arrayBuffer()), photo ? 'jpg' : 'png');
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}
