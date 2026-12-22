# old-school-cool-pdf-tool

Merge, split, crop, resize, reorder, rotate, insert blank pages and delete pages in PDFs, and turn pictures
into PDF pages — **entirely in your browser**.
Your files are never uploaded: there is no backend, no analytics and no cookies. The only requests go to the site the app
is served from, and only for its own files (code, styles, icons, app manifest, service worker and pdf.js decoder files).

> **Please note:** the claims in this README and in the app, for example about privacy, security and removed metadata,
> are a best effort by Opus 5.6, an AI model. They have not been checked in detail by a human.

**Try it:** <https://m-kuehne.github.io/old-school-cool-pdf-tool/> (built from `main` by `.github/workflows/pages.yml`)

## Run locally

Requires [Node.js](https://nodejs.org) 20.19 or newer.

```bash
npm install
npm run dev        # opens http://localhost:5173
```

Other scripts:

| Command | What it does |
|---|---|
| `npm test` | Unit tests: page model, crop/resize/split, PDF export and metadata, pictures, file loading (incl. encrypted files), the security policy and the generated service worker |
| `npm run build` | Production build into `dist/` (type-checks first) |
| `npm run preview` | Serves the production build **with** the security headers (CSP incl. the pdf.js worker) |

## Features

- **Merge** – add several PDFs (button or drag & drop onto the window, also between pages)
  While files load, the window shows which file and step it is on and how long it has taken, with **Skip this file**
  and **Cancel** (Esc; nothing is added). Loading carries on while the window is minimised or in a background tab.
  Files dropped while others are loading are added to the same import, after the others.
- **Pictures to PDF** – add JPEG, PNG, WebP, GIF or BMP files like PDFs; each becomes one page with the picture's
  proportions, scaled to fit A4. The browser decodes the picture (so phone photos come out the right way up) and the app
  stores it again: JPEG photos as JPEG at quality 92 (a slight re-compression), everything else as lossless PNG.
  Animated GIFs keep only their first frame.
- **Reorder** – drag pages; select several with Ctrl/⌘-click or Shift-click and drag them together.
  While dragging, hold near the top or bottom edge to scroll. For long documents use **Move to…** (M) to send
  the selection to a page number, the start or the end, or switch to small thumbnails
- **Blank pages** – hover between two pages and click **+**, or use *Blank page* in the toolbar.
  Choose the format: match the neighbouring page, A3/A4/A5, Letter, Legal or a custom size in mm; portrait or landscape; several at once
- **Delete**, **rotate**, **undo/redo**
- **Crop & size** (C) – trim the margins of the selected pages (in mm) and/or put them on new paper
  (A3/A4/A5/Letter/Legal): the page is scaled to fit, centred, in its own orientation. On PDF pages, 0 margins and *Keep*
  undo it; blank pages are simply resized (use Undo). Margins are reduced if less than about 7 mm of a page would remain.
- **Export** the whole document or only the selected pages, with a file name of your choice
- **Split** – save the document as several files: every *n* pages, or by ranges such as `1-3, 4-10, 11-`.
  Each part is a separate download named `name-1.pdf`, `name-2.pdf` … (zero-padded from ten parts on, so they sort)
- **Remove existing metadata** (on by default when exporting or splitting) – the file gets no document info except what you
  type in yourself (no app name, no dates),
  each page loses its XMP metadata, editing-application data (`PieceInfo`) and last-modified date, and comments lose
  their author name and dates (the comment text stays). Turn it off to have the app write its name and the export date.
  Embedded graphics and images lose the same kinds of metadata, files attached to comments lose their stored dates
  (the attached file and its name stay), layers lose their creator info, and images lose prepress links (`/OPI`, file paths of high-resolution originals). The original files' creation and change dates and
  program names are never copied either way. Form fields lose their change dates and signature fields their signature (signer name, date,
  certificate), which no longer matches the edited file anyway. Metadata stored inside image or font data itself
  (such as EXIF in a JPEG) is left as it is.
- **Set document info** – when exporting or splitting you can type a title, author, subject and keywords. They are
  written to the PDF's document info (the `Info` dictionary, not XMP), whether or not the existing metadata is removed;
  empty boxes are left out, and spaces at either end are trimmed.
  - While existing metadata is removed, the boxes hold only what you type.
  - Untick *Remove existing metadata* and they also show the current title, author, subject and keywords, which are saved
    unless you change them. With several files, they come from the first file, in page order, that has any. Most
    invisible characters are taken out and line breaks become spaces. Only the `Info` dictionary is read, so values stored only
    in XMP are not shown or kept. Ticking the option again drops them, including any changes you made to them.
  - When splitting, what came from a file goes only into parts with pages from it, and so does any text you replace
    it with after unticking. Everything else you typed goes into every part.
  - Text you typed is offered again only while every file it was typed for is still part of what you are saving (for a
    document of only blank pages: every one of those pages). It is gone when you close or reload the page.
  - Once none of the files you unticked *Remove existing metadata* for is open any more, it is ticked again.
- **Layers** – PDFs with layers (optional content) keep them, with the same layers shown or hidden by default.
  Layer groupings, locked layers and print-only/view-only settings are not carried over.
- **Nothing left out sneaks along** – pages you deleted or didn't select are not in the file, even when a kept page
  links to them, and pictures, fonts and other resources that only those pages used are left out too (see *Known
  limitations* for the two exceptions). Links that point
  straight at a page you kept are re-pointed to it; links to other pages, and links through named destinations, are removed.
- **Install as an app** – in browsers that offer it (Chrome, Edge), *Install app* in the title bar adds it to your
  desktop or start menu; it then also opens without a connection (see *Offline copy* below)
- Double-click a page for a large preview
- Light and dark mode follow your system setting

### Keyboard shortcuts

| Key | Action |
|---|---|
| ← / → / ↑ / ↓ | Move selection (Shift extends it) |
| Ctrl/⌘ + ← / → / ↑ / ↓ | Move focus without changing the selection |
| Space | Add or remove the focused page from the selection |
| Alt + ← / → | Move selected pages |
| Esc | Clear the selection |
| Del / Backspace | Delete selected pages |
| R / Shift+R | Rotate right / left |
| M | Move selected pages to a position |
| C | Crop or resize the selected pages |
| B | Insert blank pages after the selection |
| − / + | Smaller / larger thumbnails |
| Ctrl/⌘ + Z, Ctrl/⌘ + Shift + Z | Undo / redo |
| Ctrl/⌘ + A | Select all |
| Ctrl/⌘ + O / S | Add files / export (asks for a file name) |
| Enter | Preview focused page |

## Privacy and auditability

- All processing happens in the browser tab with [pdf-lib](https://github.com/Hopding/pdf-lib) (building the PDF)
  and [pdf.js](https://github.com/mozilla/pdf.js) (thumbnails and preview). Those are the only direct runtime dependencies, pinned to exact versions.
- The production build ships a strict Content-Security-Policy, defined once in `vite.config.ts`:
  `connect-src 'self'` means the app can only fetch from the server it was loaded from, and the only files it
  fetches are its own: code, styles, icons, the app manifest (`manifest-src 'self'`) and pdf.js's decoders under
  `/pdfjs/` (WebAssembly image decoders, standard fonts, character maps, colour profiles).
  Check it yourself in the DevTools network tab.
- The policy is applied in two ways. A `<meta>` tag, added to the built `dist/index.html` by `vite.config.ts`,
  protects the page on any host. The same policy
  as HTTP headers (`dist/_headers`, used by Cloudflare Pages and Netlify, and sent by `npm run preview`) also covers
  the pdf.js Web Worker and adds `frame-ancestors 'none'`. Host it somewhere that serves those headers; on a host
  that can't (e.g. GitHub Pages) only the page itself is locked down, not the worker.
  The build uses relative addresses, so it also works in a subfolder of a site.
- `'wasm-unsafe-eval'` is allowed so pdf.js can run those WebAssembly decoders (needed for scanned PDFs:
  CCITT fax, JBIG2, JPEG 2000). It does not allow `eval()` of JavaScript.
- Trusted Types are enforced in browsers that support them (`require-trusted-types-for 'script'`): no string can be
  turned into HTML or script.
  The UI builds every element, icons included, as DOM nodes. The one allowed exception is pdf.js starting its
  worker from a same-origin URL (`src/trusted-types.ts`).
- No cookies. The page keeps one value in `localStorage`: your thumbnail size (`thumbSize`).
- **Offline copy.** The production build registers a service worker (`sw.js`, generated by `vite.config.ts` with the exact
  file list of the build). On first visit it stores a copy of the app's own files (code, styles, icons, manifest and the
  pdf.js decoder files, a little over 5 MB) in the browser's Cache Storage, and afterwards answers requests for those
  files from there, so the app also opens offline. It only handles `GET` requests to its own origin, never stores your
  PDFs or pictures, and has no push, sync or messaging code. Any change to any file gives a new cache name; the new
  version takes over the next time the app is opened after all its tabs and windows were closed, and the old copy is
  then deleted.
  You can see and delete it in DevTools → Application → Cache Storage / Service workers.
  On the very first visit, until that copy is stored, pdf.js fetches a decoder file from the app's own server only when
  a PDF needs it, so that server could tell which kinds were needed (for example a Japanese character map). Nothing
  about the PDF itself is sent.
- Export copies the original page objects; nothing is re-rendered and images are not re-compressed, so quality is
  unchanged. (Drawing instructions of resized pages are decompressed and compressed again, losslessly.)
  Cropping sets the page's crop box, or, together with a new paper size, the bounding box of the scaled copy: either way
  the trimmed part is hidden, not removed from the file. Resized pages are embedded as a scaled copy of the original
  vector page (still not rasterised).

## Known limitations

- Password-protected / encrypted PDFs can't be edited yet (you get a clear message).
- Bookmarks (outline) and document-level XMP metadata are not carried over to the exported PDF. The original title, author,
  subject and keywords are kept only if you untick *Remove existing metadata*, and then from one file. Form fields keep
  their look but can no longer be filled in. Links and buttons keep only simple actions (go to a page, open a web
  address, viewer commands); form actions, scripts, presentation steps, article threads and links into the tag
  structure are removed, because they can name content on other pages.
- On resized pages, links, comments and form fields are not kept (the page content is drawn onto new paper).
- A font shared by kept and left-out pages is kept whole, so it can still contain the letter shapes that only the
  left-out pages used (not their text).
- If a page's drawing instructions are stored in an encoding the app can't read (very rare; it reads the usual
  compressions and PNG/TIFF predictors), that page keeps its full list of pictures and fonts, which may include ones
  from left-out pages. The app then says so in a note after exporting.
- Cropping hides the trimmed area but does not delete it: text there can still be found by copying or searching the file.
- Split downloads several files one after another; your browser may ask once whether the page may download multiple files.
- *Install app* appears only in browsers that support installing web apps and when the site is served over HTTPS
  (or `localhost`). The offline copy only works in the production build (`npm run build`, `npm run preview`).

## Project layout

```
src/model.ts    page model: move, delete, rotate, insert, crop/resize, split ranges, undo/redo (pure, no DOM)
src/export.ts   builds the output PDF with pdf-lib (crop, resize, metadata)
src/tools.ts    Crop & size and Split dialogs
src/info.ts     document info boxes: what was typed, what came from a file (no DOM)
src/prune.ts    drops images, fonts etc. that an exported page lists but doesn't use
src/main.ts     app logic: grid, selection, drag & drop, dialogs, keyboard
src/ui.ts       static page structure (title bar, toolbar, start screen, dialogs)
src/thumbs.ts   page rendering with pdf.js, thumbnail queue and cache
src/load.ts     opens PDFs with pdf-lib (rejects encrypted files with a clear message), turns pictures into PDF pages
src/pdfobj.ts   type-checked access to PDF objects, visible page area and size
src/dom.ts      small DOM helpers (element builder, toasts, busy window)
src/icons.ts    16 × 16 pixel icons as bitmaps
src/trusted-types.ts  Trusted Types policy for the pdf.js worker
src/style.css   styles, light + dark theme
public/icons/   app icons for the install manifest and the iPhone home screen
test/           Vitest tests
```

## License

MIT
