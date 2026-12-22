import { defineConfig, type Plugin } from 'vite';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { createHash } from 'node:crypto';

// Content-Security-Policy for the production build.
// `connect-src 'self'` means the page can only fetch files from the same server
// it was loaded from (pdf.js's own decoder files under /pdfjs/). No other host can
// be contacted, so your PDFs cannot leave the browser.
// `'wasm-unsafe-eval'` lets pdf.js run its WebAssembly image decoders (JPEG 2000,
// JBIG2 — common in scanned PDFs). It does NOT allow eval() of JavaScript.
// Trusted Types: no string can become HTML or script (see src/trusted-types.ts).
//
// The policy is applied twice: as a <meta> tag added to the built dist/index.html (protects the page
// on any host) and as HTTP headers (the only way to also cover the pdf.js Web
// Worker and to set frame-ancestors). The headers are written to dist/_headers
// for Cloudflare Pages / Netlify and are sent by `npm run preview`.
// (Neither is applied in `npm run dev`, because Vite's hot reload needs a websocket.)
export const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "require-trusted-types-for 'script'",
  "trusted-types default",
].join('; ');

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': `${CSP}; frame-ancestors 'none'`,
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), browsing-topics=(), usb=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

export const securityPlugin = (): Plugin => ({
  name: 'security-policy',
  apply: 'build',
  // A tag descriptor (not a string replace), so the CSP can't silently go missing.
  transformIndexHtml: () => [
    { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP }, injectTo: 'head-prepend' },
  ],
  generateBundle() {
    const lines = Object.entries(SECURITY_HEADERS).map(([k, v]) => `  ${k}: ${v}`);
    this.emitFile({
      type: 'asset',
      fileName: '_headers',
      source: `# Generated from vite.config.ts. Read by Cloudflare Pages / Netlify.\n/*\n${lines.join('\n')}\n`,
    });
  },
});

// Serves pdf.js's decoder files (WebAssembly image decoders, standard fonts,
// character maps, colour profiles) from our own origin at /pdfjs/*.
// Without them, scanned PDFs and some fonts render as blank pages.
const PDFJS_DIR = join(import.meta.dirname, 'node_modules/pdfjs-dist');
const PDFJS_ASSETS = ['wasm', 'standard_fonts', 'cmaps', 'iccs'];
const skip = (f: string) => f.startsWith('quickjs'); // JS sandbox for forms: not needed

const MIME: Record<string, string> = {
  '.wasm': 'application/wasm', '.js': 'text/javascript', '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream', '.ttf': 'font/ttf', '.icc': 'application/octet-stream',
};

const pdfjsAssetsPlugin = (): Plugin => ({
  name: 'pdfjs-assets',
  configureServer(server) {
    server.middlewares.use('/pdfjs/', (req, res, next) => {
      const [dir, file] = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\//, '').split('/');
      if (!PDFJS_ASSETS.includes(dir) || !file || file.includes('..') || skip(file)) return next();
      const path = join(PDFJS_DIR, dir, file);
      if (!existsSync(path) || !statSync(path).isFile()) return next();
      res.setHeader('Content-Type', MIME[extname(file)] ?? 'application/octet-stream');
      res.end(readFileSync(path));
    });
  },
  generateBundle() {
    for (const dir of PDFJS_ASSETS) {
      for (const file of readdirSync(join(PDFJS_DIR, dir))) {
        if (skip(file)) continue;
        this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${file}`, source: readFileSync(join(PDFJS_DIR, dir, file)) });
      }
    }
  },
});

// "Install app" support. The manifest describes the app to the browser; the service
// worker keeps a copy of this app's own files (and nothing else) so it opens offline.
// Both are generated here so the file list always matches the build.
export const APP_NAME = 'old-school-cool-pdf-tool';
const THEME = '#0a246a';

export const MANIFEST = {
  name: APP_NAME,
  short_name: 'PDF tool',
  description: 'Merge, split, crop and rearrange PDF pages in your browser. Files are never uploaded.',
  start_url: './',
  scope: './',
  display: 'standalone',
  background_color: '#c0c0c0',
  theme_color: THEME,
  icons: [
    { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    // Android crops this one to its own shape (circle, squircle); the drawing stays inside the safe area.
    { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
};

// The worker only answers same-origin GET requests, from its cache first. It never
// builds a request to any other host, and the CSP (connect-src 'self') would block one.
// `version` must change whenever any file changes (see pwaPlugin), so browsers pick up a new build.
export const serviceWorkerSource = (files: string[], version: string): string => {
  return `// Generated by vite.config.ts. Keeps a copy of this app's own files so it also
// works offline. It only answers requests for this site's own files.
// A new version waits until every window of the app is closed, so a page that
// is open never mixes old and new files.
const CACHE = 'osc-pdf-${version.slice(0, 16)}';
const FILES = ${JSON.stringify(['./', ...files])};

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) =>
    // no-cache: ask the server, so a new version never stores an old file from the browser's own cache
    c.addAll(FILES.map((f) => new Request(f, { cache: 'no-cache' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('osc-pdf-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  const options = { ignoreSearch: true, ignoreVary: true };
  event.respondWith(caches.open(CACHE).then(async (c) =>
    (await c.match(request, options))
    // Any other page address under the app leads to the app itself.
    || (request.mode === 'navigate' ? Response.redirect(self.registration.scope) : undefined)
    || fetch(request)));
});
`;
};

const pwaPlugin = (): Plugin => ({
  name: 'pwa',
  apply: 'build',
  transformIndexHtml: () => [
    { tag: 'link', attrs: { rel: 'manifest', href: 'manifest.webmanifest' }, injectTo: 'head' },
    { tag: 'meta', attrs: { name: 'theme-color', content: THEME }, injectTo: 'head' },
  ],
  generateBundle: {
    order: 'post',
    handler(_options, bundle) {
      this.emitFile({ type: 'asset', fileName: 'manifest.webmanifest', source: JSON.stringify(MANIFEST, null, 2) });
      const files = [
        ...Object.keys(bundle),
        'manifest.webmanifest',
        ...MANIFEST.icons.map((i) => i.src),
      ].filter((f) => !f.endsWith('.map') && f !== '_headers' && f !== 'index.html' && f !== 'sw.js');
      const unique = [...new Set(files)].sort();
      // Hash every file's contents (index.html and public/ files included), not just the names.
      // _headers counts too: the cached copies keep the response headers (the CSP).
      const hash = createHash('sha256');
      const add = (name: string, data: string | Uint8Array) => hash.update(name).update('\0').update(data).update('\0');
      for (const [name, item] of Object.entries(bundle).sort(([x], [y]) => x.localeCompare(y))) {
        if (!name.endsWith('.map')) add(name, item.type === 'chunk' ? item.code : item.source);
      }
      for (const icon of MANIFEST.icons) add(icon.src, readFileSync(join(import.meta.dirname, 'public', icon.src)));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: serviceWorkerSource(unique.map((f) => `./${f}`), hash.digest('hex')) });
    },
  },
});

export default defineConfig({
  base: './', // relative addresses, so the build also works in a subfolder (e.g. GitHub Pages)
  plugins: [securityPlugin(), pdfjsAssetsPlugin(), pwaPlugin()],
  build: { target: 'es2022', sourcemap: true, chunkSizeWarningLimit: 1500 },
  server: { port: 5173, open: true },
  preview: { headers: SECURITY_HEADERS },
});
