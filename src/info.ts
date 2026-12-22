// What the document info boxes in the Export and Split windows show (no DOM).
// Text from the user's files and text the user typed are kept apart, so that
// "Remove existing metadata" can drop everything that came from a file.
import { INFO_KEYS, type DocInfo, type InfoKey } from './export';
import { addInfoOwners, infoOwners, infoStillFits, type PageItem } from './model';

/** The file the boxes are filled in from */
export interface InfoFile { id: string; name: string; info: DocInfo }

const comesFrom = (list: readonly PageItem[], id: string) => list.some((p) => p.kind === 'source' && p.sourceId === id);

export class InfoBoxes {
  /** "Remove existing metadata" */
  strip = true;
  /** What the document consisted of when `strip` was turned off */
  private keptFor: string[] = [];
  /** Text typed into boxes that held nothing from a file */
  private typed: DocInfo = {};
  /** Per file: changes to boxes that were filled in from it ('' = emptied). Dropped when `strip` changes. */
  private edits = new Map<string, DocInfo>();
  /** What the typed text belongs to (see infoOwners); null when nothing was typed */
  private typedFor: string[] | null = null;
  private pages: readonly PageItem[] = [];
  private document: readonly PageItem[] = [];
  private file: InfoFile | null = null;
  private fileCount = 0;

  /** `fileOf` gives a source's name and current document info. */
  constructor(private readonly fileOf: (sourceId: string) => Omit<InfoFile, 'id'>) {}

  /** A window opens to save `pages`, all or part of `document`. */
  open(pages: readonly PageItem[], document: readonly PageItem[]): void {
    this.pages = pages;
    this.document = document;
    if (this.typedFor && !infoStillFits(this.typedFor, pages)) {
      this.typed = {};
      // Emptied boxes stay empty, so what the user took out doesn't come back.
      for (const edit of this.edits.values()) for (const key of INFO_KEYS) if (edit[key]) delete edit[key];
      this.typedFor = null;
    }
    // Keeping metadata was chosen for a document that is gone: back to the default.
    if (!this.strip && !this.keptFor.some((owner) => infoStillFits([owner], document))) this.setStrip(true);
    // The first file, in page order, that has any info
    const ids = [...new Set(pages.flatMap((p) => (p.kind === 'source' ? [p.sourceId] : [])))];
    this.fileCount = ids.length;
    this.file = null;
    for (const id of ids) {
      const file = { id, ...this.fileOf(id) };
      if (Object.keys(file.info).length) { this.file = file; break; }
    }
  }

  setStrip(strip: boolean): void {
    this.strip = strip;
    if (!strip) this.keptFor = infoOwners(this.document);
    this.edits.clear();
    if (!Object.keys(this.typed).length) this.typedFor = null;
  }

  type(key: InfoKey, value: string): void {
    const original = this.strip ? undefined : this.file?.info[key];
    const replacesTyped = this.typed[key] && value && value !== original;
    if (original && !replacesTyped) {
      delete this.typed[key];
      this.edits.set(this.file!.id, { ...this.edits.get(this.file!.id), [key]: value });
    } else if (value) this.typed[key] = value;
    else delete this.typed[key];
    const any = Object.keys(this.typed).length || [...this.edits.values()].some((edit) => INFO_KEYS.some((k) => edit[k]));
    this.typedFor = any ? addInfoOwners(this.typedFor, this.pages) : null;
  }

  private fromFile(key: InfoKey): string | undefined {
    if (this.strip || !this.file) return undefined;
    return this.edits.get(this.file.id)?.[key] ?? this.file.info[key];
  }

  value(key: InfoKey): string {
    return this.typed[key] ?? this.fromFile(key) ?? '';
  }

  /** The info for a file made of `pages`. What came from a file only goes where that file's pages go. */
  infoFor(pages: readonly PageItem[]): DocInfo {
    const own = !!this.file && comesFrom(pages, this.file.id);
    return Object.fromEntries(INFO_KEYS.map((key) => [key, this.typed[key] ?? (own ? this.fromFile(key) : undefined) ?? '']));
  }

  /** The sentence under the boxes */
  note(split: boolean): string {
    const readable = 'Anyone who gets the file can read what is in these boxes.';
    if (this.strip) return `${split ? 'What you type goes into every part. ' : ''}The original document info is not copied. ${readable}`;
    const parts: string[] = [];
    const { file } = this;
    const shown = INFO_KEYS.filter((key) => !this.typed[key] && this.fromFile(key));
    if (file && shown.length) {
      const untouched = shown.some((key) => this.fromFile(key) === file.info[key]);
      const which = `“${file.name}”${this.fileCount > 1 ? ', the first file here that has any' : ''}`;
      parts.push(untouched ? `Filled in from ${which}.` : `Your changes replace the info from ${which}.`);
      if (split) {
        parts.push(this.fileCount > 1
          ? 'This text, changes included, goes only into parts with pages from that file; anything else you type goes into every part.'
          : 'This text goes into every part with pages from that file; anything else you type goes into every part.');
      }
      parts.push('Ticking the option again drops it, changes included.');
    } else {
      if (!file && this.fileCount) parts.push('No current title, author, subject or keywords found.');
      const emptied = file && INFO_KEYS.some((key) => !this.typed[key] && file.info[key]);
      if (split && emptied) parts.push(`Text you type in place of the info from “${file.name}” goes only into parts with pages from that file; anything else you type goes into every part.`);
      else if (split) parts.push('What you type goes into every part.');
    }
    if (this.fileCount) parts.push('The original dates and program names are not kept.');
    return [...parts, readable].join(' ');
  }
}
