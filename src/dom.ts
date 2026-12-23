// Small DOM helpers shared by the UI modules.
import type { Icon } from './icons';

export const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => {
  const el = document.querySelector<T>(sel);
  if (!el) throw new Error(`Missing element ${sel}`);
  return el;
};

/** Modifier key label for shortcuts shown to the user. */
export const MOD = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl';

type Attrs = Record<string, string | boolean | undefined>;
type Child = Node | string | Icon;

/**
 * Creates an element. Text children are inserted as text, never as HTML.
 * Icons are passed as children and built as SVG nodes. Nothing is parsed as HTML.
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs: Attrs = {}, ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    // Styles go through the CSSOM: inline style attributes are blocked by our CSP.
    if (k === 'style') el.style.cssText = String(v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.map((c) => (typeof c === 'string' || c instanceof Node ? c : svgNode(c))));
  return el;
}

const SVG = 'http://www.w3.org/2000/svg';
/** Builds an icon as SVG DOM nodes. No markup is parsed anywhere in the app. */
export function svgNode(icon: Icon): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: '16', height: '16', fill: 'currentColor', 'shape-rendering': 'crispEdges', 'aria-hidden': 'true', focusable: 'false' })) svg.setAttribute(k, v);
  for (const { d, fill } of [icon, ...(icon.layers ?? [])]) {
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', d);
    if (fill) path.setAttribute('fill', fill);
    svg.append(path);
  }
  return svg;
}

export function toast(message: string, kind: 'info' | 'error' = 'info', ms = 3500): void {
  // #toasts is a persistent live region, so every toast is announced once.
  const t = h('div', { class: `toast ${kind}` }, message);
  const box = $('#toasts');
  // The same message again replaces the old one, and at most three are shown.
  for (const old of [...box.children]) if (old.textContent === message) old.remove();
  box.append(t);
  // At most three; errors stay longest (an info never pushes out an error).
  while (box.children.length > 3) {
    const victim = [...box.children].find((c) => !c.classList.contains('error')) ?? box.firstElementChild!;
    victim.remove();
  }
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
}

/** Lets other work run once. A message is used instead of setTimeout, which browsers slow down in hidden tabs. */
const macrotask = () => new Promise<void>((resolve) => {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
  channel.port2.postMessage(null);
});

/**
 * Lets the browser paint (e.g. the busy window) before heavy work. Animation frames
 * don't run while the window is hidden (minimised, background tab), so then it
 * only yields once and carries on.
 */
export function nextFrame(): Promise<void> {
  if (document.hidden) return macrotask();
  return new Promise<void>((resolve) => {
    const done = () => { document.removeEventListener('visibilitychange', done); clearTimeout(timer); resolve(); };
    document.addEventListener('visibilitychange', done); // hidden while waiting: don't wait for a frame
    const timer = setTimeout(done, 500); // no frame for another reason: never get stuck here
    requestAnimationFrame(done);
  }).then(macrotask);
}

/**
 * How many objects pdf-lib handles before it pauses for the browser. Its pauses use
 * setTimeout, which hidden tabs slow down to once a second or less, so while the
 * window is hidden it pauses less often. It must still pause: the number is fixed when
 * the work starts, and someone who comes back halfway needs working buttons.
 */
export const objectsPerPause = (): number => (typeof document !== 'undefined' && document.hidden ? 50_000 : 5000);

let focusBeforeBusy: HTMLElement | null = null;

export interface BusyAction { id: string; label: string; onClick: () => void }
let busyActions: BusyAction[] = [];

/**
 * Full-screen "Please wait" window. `progress` 0..1, or null for indeterminate.
 * `actions` are buttons such as Skip and Cancel; when they first appear they get
 * keyboard focus, and Esc presses the one with id "busy-cancel".
 */
export function busy(title: string, sub: string, progress: number | null, actions: BusyAction[] = []): void {
  const el = $('#busy');
  const app = $('#app');
  if (!app.inert) {
    const active = document.activeElement;
    focusBeforeBusy = active instanceof HTMLElement && app.contains(active) ? active : null;
    app.inert = true; // nothing behind the window can be clicked or focused
  }
  el.hidden = false;
  $('#busy-title').textContent = title;
  $('#busy-sub').textContent = sub;
  $('#busy-live').textContent = title;
  el.classList.toggle('indeterminate', progress === null);
  if (progress !== null) $('#busy-bar').style.width = `${Math.max(3, progress * 100)}%`;
  const box = $('#busy-actions');
  busyActions = actions; // buttons always call the latest handlers
  const ids = actions.map((a) => a.id).join();
  if (box.dataset.ids !== ids) {
    const hadFocus = box.contains(document.activeElement);
    box.replaceChildren(...actions.map((a) => {
      const b = h('button', { type: 'button', class: 'btn', id: a.id }, a.label);
      b.addEventListener('click', () => busyActions.find((x) => x.id === a.id)?.onClick());
      return b;
    }));
    box.dataset.ids = ids;
    box.hidden = !actions.length;
    if (actions.length && (hadFocus || !box.dataset.focused)) {
      (box.firstElementChild as HTMLElement).focus({ preventScroll: true });
      box.dataset.focused = '1';
    }
  }
}
export function busyDone(): void {
  $('#busy').hidden = true;
  const box = $('#busy-actions');
  busyActions = [];
  box.replaceChildren();
  box.hidden = true;
  delete box.dataset.ids;
  delete box.dataset.focused;
  $('#app').inert = false;
  $('#busy-live').textContent = '';
  // Give keyboard focus back to where it was, if that element still exists and can take it.
  const back = focusBeforeBusy;
  focusBeforeBusy = null;
  if (back?.isConnected && !(back as HTMLButtonElement).disabled) back.focus({ preventScroll: true });
}
export const isBusy = (): boolean => !$('#busy').hidden;

/** Animated placeholder drawn on a page while its preview renders. */
export const skeleton = () => h('div', { class: 'skel', 'aria-hidden': 'true' },
  h('i', { class: 'hd' }), h('i'), h('i'), h('i'), h('i'), h('i'), h('i'), h('i'));

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Hands a finished PDF to the browser's download mechanism. */
export function download(bytes: Uint8Array, name: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
