// Static page structure: title bar, toolbar, start screen, overlays and dialogs.
import { $, MOD, h } from './dom';
import { icons, type Icon } from './icons';
import type { DocInfo } from './export';
import type { SizeKey } from './thumbs';

export const APP_NAME = 'old-school-cool-pdf-tool';
const DISCLAIMER = 'the claims this tool makes, for example about privacy and removed metadata, are a best effort by Opus 5.6, an AI model. They have not been checked in detail by a human.';

/** Asks the browser not to remember typed text, or check or complete it (some browsers use an online service for that). */
const PRIVATE_TEXT = { spellcheck: 'false', autocomplete: 'off', writingsuggestions: 'false' };

export function buildUi(): void {
  const btn = (id: string, icon: Icon, label: string, hint: string, cls = '') =>
    h('button', { id, class: `btn ${cls}`.trim(), title: hint, 'aria-label': label }, icon, h('span', { class: 'label' }, label));
  const sizeBtn = (key: SizeKey, label: string, w: number, hh: number) =>
    h('button', { 'data-size': key, 'aria-pressed': 'false', title: `${label} thumbnails`, 'aria-label': `${label} thumbnails` }, icons.size(w, hh));

  $('#app').append(
    h('header', { class: 'topbar' },
      h('div', { class: 'brand' },
        h('span', { class: 'logo' }, icons.logo),
        h('span', { class: 'title' }, APP_NAME),
        h('span', { class: 'tag', title: `Your files are processed in this browser tab and never uploaded. Please note: ${DISCLAIMER}` }, 'Runs in your browser · nothing is uploaded')),
      h('div', { class: 'actions' },
        btn('btn-install', icons.install, 'Install app', 'Install as an app that also works offline'),
        btn('btn-add', icons.upload, 'Add files', `Add PDFs or pictures (${MOD}+O)`),
        btn('btn-export', icons.download, 'Export', `Save the result as a PDF (${MOD}+S)`, 'primary'))),
    h('div', { class: 'toolbar', role: 'group', 'aria-label': 'Page tools' },
      h('div', { class: 'group' },
        btn('btn-undo', icons.undo, 'Undo', `Undo (${MOD}+Z)`, 'icon'),
        btn('btn-redo', icons.redo, 'Redo', `Redo (${MOD}+Shift+Z)`, 'icon')),
      h('div', { class: 'group' },
        btn('btn-blank', icons.blank, 'Blank page', 'Insert blank page after the selection (B)'),
        btn('btn-move', icons.move, 'Move to…', 'Move selected pages to a position (M)'),
        btn('btn-rotl', icons.rotateLeft, 'Rotate left', 'Rotate left (Shift+R)', 'icon'),
        btn('btn-rotr', icons.rotateRight, 'Rotate right', 'Rotate right (R)', 'icon'),
        btn('btn-crop', icons.crop, 'Crop & size…', 'Trim margins or resize the selected pages (C)'),
        btn('btn-delete', icons.trash, 'Delete', 'Delete selected pages (Del)', 'danger')),
      h('div', { class: 'group last' },
        btn('btn-extract', icons.extract, 'Export selection', 'Save only the selected pages'),
        btn('btn-split', icons.scissors, 'Split…', 'Save the document as several files')),
      h('div', { class: 'spacer' }),
      h('div', { id: 'legend', class: 'legend' }),
      h('span', { id: 'status', class: 'status', 'aria-live': 'polite' }),
      h('div', { class: 'sizes', role: 'group', 'aria-label': 'Thumbnail size' },
        sizeBtn('s', 'Small', 6, 7), sizeBtn('m', 'Medium', 8, 10), sizeBtn('l', 'Large', 10, 13)),
      btn('btn-clear', icons.eraser, 'Clear', 'Remove all pages (undoable)', 'icon'),
      h('div', { class: 'render-bar', title: 'Rendering previews' })),
    h('main', {},
      h('section', { class: 'empty' },
        h('div', { class: 'window' },
          h('div', { class: 'titlebar' }, icons.logo, `Welcome to ${APP_NAME}`),
          h('div', { class: 'empty-inner' },
            h('h1', {}, 'Drop PDFs or pictures anywhere.'),
            h('p', { class: 'lead' }, 'Merge, reorder, rotate, crop, resize and split PDFs, or turn photos and scans into PDF pages. Everything happens inside this browser tab, and your files are never uploaded.'),
            h('div', { class: 'cta' },
              h('button', { id: 'btn-add-empty', class: 'btn primary lg' }, 'Choose files'),
              h('span', { class: 'hint' }, 'or press ', h('kbd', {}, MOD), ' ', h('kbd', {}, 'O'))),
            h('fieldset', { class: 'what' }, h('legend', {}, 'What it does'),
              h('ul', { class: 'features' }, ...['Merge files', 'Reorder pages', 'Rotate pages', 'Crop and resize', 'Insert blank pages', 'Delete pages', 'Split into files', 'Pictures to PDF', 'Remove or set metadata'].map((t) => h('li', {}, t)))),
            h('ul', { class: 'badges', 'aria-label': 'Promises' },
              ...([['b1', '100%', 'Local'], ['b2', 'No', 'Uploads'], ['b3', 'No', 'Tracking'], ['b4', 'No', 'Cookies'], ['b5', 'MIT', 'License']] as const)
                .map(([c, a, b]) => h('li', { class: `badge ${c}` }, h('b', {}, a), h('span', {}, b)))),
            h('p', { class: 'colophon' }, 'No account, no ads, no backend. The page only loads its own files (code, styles, icons, PDF decoders, app manifest and offline worker) from the site it came from, and your PDFs never leave this device. It keeps a copy of its own files so it also works offline, and remembers your thumbnail size. Nothing else is stored.'),
            h('p', { class: 'disclaimer', role: 'note' }, h('b', {}, 'Please note: '), DISCLAIMER)))),
      h('div', { class: 'grid-wrap' },
        h('h1', { class: 'sr-only' }, 'Pages'),
        h('div', { id: 'grid', class: 'grid', role: 'listbox', 'aria-multiselectable': 'true', 'aria-label': 'Pages', tabindex: '0' }),
        h('div', { id: 'drop-indicator', class: 'drop-indicator', hidden: true }))),
    h('div', { class: 'edge top', 'aria-hidden': 'true' }, h('span', {}, icons.left)),
    h('div', { class: 'edge bottom', 'aria-hidden': 'true' }, h('span', {}, icons.right)),
    h('div', { id: 'file-overlay', class: 'file-overlay', hidden: true }, h('div', {}, icons.upload, 'Drop to add PDFs or pictures')),
    h('div', { id: 'toasts', class: 'toasts', 'aria-live': 'polite' }),
    h('div', { id: 'busy-live', class: 'sr-only', role: 'status', 'aria-live': 'polite' }),
    h('div', { id: 'busy', class: 'busy', hidden: true },
      h('div', { class: 'busy-card' },
        h('div', { class: 'titlebar' }, icons.logo, 'Please wait…'),
        h('div', { class: 'busy-body' },
          h('div', { class: 'deck', 'aria-hidden': 'true' }, h('span'), h('span'), h('span'), h('span')),
          h('b', { id: 'busy-title' }),
          h('small', { id: 'busy-sub' }),
          h('div', { class: 'bar' }, h('i', { id: 'busy-bar' })),
          h('div', { id: 'busy-actions', class: 'busy-actions', hidden: true })))),
    h('input', { id: 'file-input', type: 'file', accept: 'application/pdf,.pdf,image/jpeg,image/png,image/webp,image/gif,image/bmp', multiple: true, hidden: true }),
  );
  $('#drop-indicator').hidden = true;
  // Outside #app, which is made inert while busy: these must stay visible to assistive tech.
  document.body.append($('#toasts'), $('#busy-live'), $('#busy'));

  const stripBox = () => h('label', { class: 'check' },
    h('input', { type: 'checkbox', name: 'strip', checked: true }),
    ' Remove existing metadata', h('small', {}, ' (document info, page metadata, editing history, and comment authors and dates; also leaves out this app’s name and the export date)'));
  const infoInput = (key: keyof DocInfo, label: string) =>
    h('label', {}, label, h('input', { type: 'text', name: `info-${key}`, ...PRIVATE_TEXT }));
  const infoFields = () => h('fieldset', { class: 'info' }, h('legend', {}, 'Document info (optional)'),
    h('div', { class: 'row two' }, infoInput('title', 'Title'), infoInput('author', 'Author'), infoInput('subject', 'Subject'), infoInput('keywords', 'Keywords')),
    h('p', { class: 'note info-about', 'aria-live': 'polite' }));
  const footer = (cancelId: string, okLabel: string) => h('footer', {},
    h('button', { type: 'button', class: 'btn', id: cancelId }, 'Cancel'),
    h('button', { type: 'submit', class: 'btn primary' }, okLabel));

  // Blank-page dialog
  const sizeOpt = (value: string, label: string, sub = '') =>
    h('label', { class: 'opt' }, h('input', { type: 'radio', name: 'size', value }), h('span', {}, h('b', {}, label), sub ? h('small', { id: value === 'match' ? 'match-desc' : undefined }, sub) : ''));
  const blankDlg = h('dialog', { id: 'blank-dialog', class: 'dialog', 'aria-labelledby': 'blank-title' },
    h('form', { method: 'dialog' },
      h('header', {}, h('h2', { id: 'blank-title' }, 'Insert blank page'), h('p', { class: 'sub' }, 'Position: ', h('span', { id: 'blank-pos' }))),
      h('fieldset', {}, h('legend', {}, 'Format'),
        h('div', { class: 'opts' },
          sizeOpt('match', 'Match neighbour', '—'),
          sizeOpt('A4', 'A4', '210 × 297 mm'),
          sizeOpt('A5', 'A5', '148 × 210 mm'),
          sizeOpt('A3', 'A3', '297 × 420 mm'),
          sizeOpt('Letter', 'Letter', '8.5 × 11 in'),
          sizeOpt('Legal', 'Legal', '8.5 × 14 in'),
          sizeOpt('custom', 'Custom', 'width × height'))),
      h('div', { class: 'row custom-only' },
        h('label', {}, 'Width (mm)', h('input', { type: 'number', name: 'cw', min: '10', max: '5000', step: '1' })),
        h('label', {}, 'Height (mm)', h('input', { type: 'number', name: 'ch', min: '10', max: '5000', step: '1' }))),
      h('fieldset', { class: 'orient' }, h('legend', {}, 'Orientation'),
        h('div', { class: 'seg' },
          h('label', {}, h('input', { type: 'radio', name: 'orientation', value: 'portrait' }), h('span', {}, 'Portrait')),
          h('label', {}, h('input', { type: 'radio', name: 'orientation', value: 'landscape' }), h('span', {}, 'Landscape')))),
      h('div', { class: 'row' }, h('label', {}, 'Number of pages', h('input', { type: 'number', name: 'count', min: '1', max: '100', step: '1' }))),
      footer('blank-cancel', 'Insert')));

  // Export dialog
  const exportDlg = h('dialog', { id: 'export-dialog', class: 'dialog narrow', 'aria-labelledby': 'export-title' },
    h('form', { method: 'dialog' },
      h('header', {}, h('h2', { id: 'export-title' }, 'Export PDF'), h('p', { class: 'sub', id: 'export-sub' })),
      h('label', { class: 'field' }, h('span', { class: 'flabel' }, 'File name'),
        h('span', { class: 'suffixed' },
          h('input', { type: 'text', name: 'filename', required: true, ...PRIVATE_TEXT }),
          h('span', { class: 'suffix' }, '.pdf'))),
      stripBox(),
      infoFields(),
      h('p', { class: 'note' }, 'Your browser saves it to its download folder, or asks where to save it, depending on your browser settings.'),
      footer('export-cancel', 'Save PDF')));

  // Crop & size dialog
  const mmInput = (k: string, label: string) =>
    h('label', {}, label, h('input', { type: 'number', name: `m${k}`, min: '0', max: '1000', step: 'any' }));
  const fitOpt = (value: string, label: string, sub: string) =>
    h('label', { class: 'opt' }, h('input', { type: 'radio', name: 'fit', value }), h('span', {}, h('b', {}, label), h('small', {}, sub)));
  const cropDlg = h('dialog', { id: 'crop-dialog', class: 'dialog', 'aria-labelledby': 'crop-title' },
    h('form', { method: 'dialog' },
      h('header', {}, h('h2', { id: 'crop-title' }, 'Crop & size'), h('p', { class: 'sub', id: 'crop-sub' })),
      h('fieldset', {}, h('legend', {}, 'Trim margins (mm)'),
        h('div', { class: 'row four' }, mmInput('t', 'Top'), mmInput('r', 'Right'), mmInput('b', 'Bottom'), mmInput('l', 'Left'))),
      h('fieldset', {}, h('legend', {}, 'Page size'),
        h('div', { class: 'opts' },
          fitOpt('keep', 'Keep', 'as trimmed'),
          fitOpt('A4', 'A4', '210 × 297 mm'),
          fitOpt('A5', 'A5', '148 × 210 mm'),
          fitOpt('A3', 'A3', '297 × 420 mm'),
          fitOpt('Letter', 'Letter', '8.5 × 11 in'),
          fitOpt('Legal', 'Legal', '8.5 × 14 in'))),
      h('p', { class: 'note' }, 'Margins are measured on the page as it looks before your rotation. A new size scales the page to fit, centred, in the same orientation; links, comments and form fields on resized pages are not kept. On PDF pages, 0 margins and Keep undo the effect; blank pages are simply resized (use Undo). Trimmed areas are hidden, not deleted: text there can still be copied or found by searching.'),
      footer('crop-cancel', 'Apply')));

  // Split dialog
  const splitDlg = h('dialog', { id: 'split-dialog', class: 'dialog narrow', 'aria-labelledby': 'split-title' },
    h('form', { method: 'dialog' },
      h('header', {}, h('h2', { id: 'split-title' }, 'Split into files'), h('p', { class: 'sub', id: 'split-sub' })),
      h('fieldset', {}, h('legend', {}, 'Split'),
        h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'mode', value: 'every', checked: true }), ' Every ',
          h('input', { type: 'number', name: 'every', min: '1', step: '1', value: '1', 'aria-label': 'Pages per file', class: 'short' }), h('span', { id: 'split-every-unit' }, 'page')),
        h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'mode', value: 'ranges' }), ' By page ranges'),
        h('input', { type: 'text', name: 'ranges', 'aria-label': 'Page ranges', ...PRIVATE_TEXT, class: 'ranges' })),
      h('label', { class: 'field' }, h('span', { class: 'flabel' }, 'File names'),
        h('span', { class: 'suffixed' },
          h('input', { type: 'text', name: 'basename', required: true, ...PRIVATE_TEXT }),
          h('span', { class: 'suffix', id: 'split-suffix' }, '-1.pdf …'))),
      stripBox(),
      infoFields(),
      h('p', { class: 'note' }, 'Each part is a separate download. Your browser may ask once whether this page may download several files.'),
      footer('split-cancel', 'Save files')));

  // Move dialog
  const moveDlg = h('dialog', { id: 'move-dialog', class: 'dialog narrow', 'aria-labelledby': 'move-title' },
    h('form', { method: 'dialog' },
      h('header', {}, h('h2', { id: 'move-title' }, 'Move pages'), h('p', { class: 'sub' }, 'Keeps the selected pages in their current order.')),
      h('label', { class: 'field' }, h('span', { class: 'flabel' }, 'New position ', h('span', { class: 'muted', id: 'move-range' })),
        h('input', { type: 'number', name: 'position', min: '1', step: '1', required: true })),
      h('div', { class: 'quick' },
        h('button', { type: 'button', class: 'btn', id: 'move-first' }, 'To the start'),
        h('button', { type: 'button', class: 'btn', id: 'move-last' }, 'To the end')),
      footer('move-cancel', 'Move')));

  const previewDlg = h('dialog', { id: 'preview-dialog', class: 'dialog preview', 'aria-labelledby': 'preview-title' },
    h('header', {},
      h('button', { id: 'preview-prev', class: 'btn icon', title: 'Previous page (←)', 'aria-label': 'Previous page' }, icons.left),
      h('h2', { id: 'preview-title' }),
      h('button', { id: 'preview-next', class: 'btn icon', title: 'Next page (→)', 'aria-label': 'Next page' }, icons.right),
      h('button', { id: 'preview-close', class: 'btn icon close', title: 'Close (Esc)', 'aria-label': 'Close' }, icons.close)),
    h('div', { id: 'preview-stage', class: 'stage' }));
  document.body.append(blankDlg, exportDlg, moveDlg, previewDlg, cropDlg, splitDlg);
}
