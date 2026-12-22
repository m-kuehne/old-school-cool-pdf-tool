# old-school-cool-pdf-tool – v1 Scope

## Principles
- **100% client-side.** PDFs never leave the user's device. No backend, no uploads, no analytics, no cookies.
- **Auditable.** MIT license, few pinned dependencies, lockfile in the project, public GitHub repo.
  A strict Content-Security-Policy (`connect-src 'self'`) means the page can only fetch from its own origin
  (its code, styles, icons, app manifest, offline worker and pdf.js decoder files), never from another host.
- **Static hosting.** Static build on a host that serves the generated `_headers` (e.g. Cloudflare Pages or Netlify),
  so the CSP also covers the pdf.js worker.

## Must-haves (v1)
1. **Merge** – drop or pick multiple PDFs; their pages are added to one workspace. Each page gets a colour tag for its source file.
2. **Reorder** – drag-and-drop page thumbnails, with multi-select (Shift/Ctrl) to move groups.
3. **Add blank page** – insert after the selection (toolbar or B), or between any two pages with the hover +. Size matches the neighbouring page by default (fallback A4).
4. **Delete** – delete selected pages (button + `Del` key).
5. **Export** – download the result as a new PDF (`<first-file>-edited.pdf`).

## Cheap additions (same building blocks, recommended for v1)
- **Rotate** pages 90° (left/right).
- **Undo/redo** (state is just an ordered list of page refs, so this is trivial).
- **Export selection** – export only the selected pages (= "split" for free).
- **Page preview** – double-click a page for a large view.

## v2 additions (built)
- **Split** into several files (every n pages or by ranges), each a separate download.
- **Pictures to PDF** – JPEG/PNG/WebP/GIF/BMP become one page each, fitted to A4.
- **Remove existing metadata** – option (on by default) in Export and Split.
- **Set document info** – optional title, author, subject and keywords in Export and Split, filled in from the file when existing metadata isn't removed.
- **Install as an app** – web app manifest + a generated service worker that keeps only the app's own files for offline use.
- **Crop & size** – trim margins (crop box) and/or fit pages onto A3/A4/A5/Letter/Legal.

## Explicitly out of scope for v1
- Editing text or images, annotations, signatures, form filling
- OCR, compression, conversion (Word ↔ PDF, PDF → images)
- Opening password-protected PDFs (detect them and show a clear message)
- Accounts, cloud storage, mobile-first layout (it should still work on a tablet)

## Known limitations to document
- Bookmarks/outlines are not carried over, and interactive form fields stop working (their look is kept).
- Very large files (>300 pages / >100 MB) may be slow, so thumbnails render lazily.
- Cropping hides the trimmed area but doesn't delete it; resized pages lose links, comments and form fields.
- Fonts shared with left-out pages are kept whole; pages with unreadable drawing-instruction encodings keep their full resource list (the app says so).

## Tech
- **Vite + TypeScript**, no UI framework. Keeps the bundle small and reviewable.
- **pdf-lib** – building the output PDF (copy, insert, delete, rotate pages).
- **pdf.js** – parsing in a Web Worker; thumbnails and previews drawn to canvas.
- Native HTML drag-and-drop for reordering.
- Tests: Vitest for the page model, export (PDFs generated in the test) and the security policy.

## Data model
```
PageItem = { id, kind: 'source', sourceId, index, rotation, crop?, fit? } | { id, kind: 'blank', width, height, rotation }
Sources  = Map<sourceId, { name, color, lib (pdf-lib document), js (pdf.js document), sizes }>
```
All operations produce a new page list (kept in an undo history); export walks it once with pdf-lib.

## Acceptance criteria
- Merge 3 PDFs, reorder, insert a blank, delete 2 pages, export → the result opens correctly in Acrobat, Chrome and macOS Preview.
- With DevTools open, the network tab shows no request to any host other than the app's own origin.
- PDFs are never sent anywhere: the app only requests its own files (code, styles, icons, app manifest, service worker, the pdf.js worker and decoder files under `/pdfjs/`) from its own origin.
- Exported files contain only the exported pages: no hidden copies of deleted or unselected pages.

## Decisions
- Blank pages: format chosen in a dialog (match neighbour, A3/A4/A5, Letter, Legal, custom mm; portrait/landscape; count).
- Framework: vanilla TypeScript + Vite (no UI framework).
- License: MIT.
