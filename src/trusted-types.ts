// Trusted Types: the CSP (vite.config.ts) sets `require-trusted-types-for 'script'`,
// so the browser rejects every string that would be turned into HTML or script.
// The app itself never needs that (icons are built as DOM nodes). The only
// remaining sink is pdf.js starting its Web Worker from a URL, so this default
// policy accepts script URLs from our own origin and nothing else.

interface TrustedTypesLike {
  createPolicy(name: string, rules: { createScriptURL?: (url: string) => string }): unknown;
}

const tt = (globalThis as { trustedTypes?: TrustedTypesLike }).trustedTypes;
tt?.createPolicy('default', {
  createScriptURL(url) {
    const parsed = new URL(url, document.baseURI);
    if (parsed.origin !== location.origin) throw new TypeError(`Blocked script URL: ${parsed.origin}`);
    return parsed.href;
  },
});

export {};
