/**
 * Injected into the page's own world at document start, before the site's
 * scripts (ios/BitChord/WebViewController.swift).
 *
 * - `window.bitchordIOS` tells the site it runs in the iOS app (config.ios).
 * - fetch, XMLHttpRequest and sendBeacon send cross-origin requests through
 *   the native proxy (net.ts), with the extension's page rules applied: the
 *   same headers the extension's declarativeNetRequest rules would give them.
 */
import { youtubeRules } from '../../extension/lib/rules';
import { callNative, onNative } from './native';
import { controlHeaders, isProxyable, planFor, proxiedFetch, proxyUrl, type HeaderPlan } from './net';

const HANDLER = 'bitchordPage';

/** The rules the extension installs for the site's own requests, scoped here to this page. */
const PAGE_RULES = youtubeRules([location.hostname]);

function pagePlan(url: string): HeaderPlan {
  return planFor(url, PAGE_RULES);
}

function resolve(input: string | URL): URL | null {
  try {
    return new URL(String(input), location.href);
  } catch {
    return null;
  }
}

// ---- The flag the site looks for ---------------------------------------------------

/** What the page may ask of the app. */
const app = {
  platform: 'ios' as const,
  nativeQueue: true,
  audio(params: Record<string, unknown>): Promise<void> {
    return callNative(HANDLER, 'audio', params);
  },
  audioRouteRevision(): Promise<number> {
    return callNative(HANDLER, 'audioRouteRevision');
  },
  sleepTimer(params?: { endsAt: number | null; afterTrack: boolean }): Promise<unknown> {
    return callNative(HANDLER, 'sleepTimer', params);
  },
  detachedAudio(): Promise<unknown> {
    return callNative(HANDLER, 'detachedAudio');
  },
  onAudio(listener: (data: unknown) => void) {
    return onNative('audio.event', listener);
  },
  /**
   * Keeps the app running for [seconds] while it's in the background, so the
   * next track can load between two songs: iOS suspends an app whose audio
   * has stopped, and with it the page that would start the next one.
   */
  hold(seconds = 25): void {
    void callNative(HANDLER, 'hold', { seconds }).catch(() => undefined);
  },
  /** Audio is flowing again; the hold isn't needed. */
  release(): void {
    void callNative(HANDLER, 'release').catch(() => undefined);
  },
};

Object.defineProperty(window, 'bitchordIOS', { value: Object.freeze(app), configurable: false, writable: false });

// ---- navigator.connection ------------------------------------------------------------

/**
 * The Network Information API, which Chromium has and WebKit doesn't, from
 * iOS's own view of the link (NetworkWatch.swift): cellular or a hotspot is
 * `type: 'cellular'`, Low Data Mode is `saveData`. The site keeps Spotify
 * Canvas and motion artwork still on a metered link (data/spotify/canvas.ts).
 */
if (!('connection' in navigator)) {
  const link = { expensive: false, constrained: false };
  const connection = new EventTarget();
  Object.defineProperties(connection, {
    type: { get: () => (link.expensive ? 'cellular' : 'wifi'), enumerable: true },
    saveData: { get: () => link.constrained, enumerable: true },
  });
  Object.defineProperty(navigator, 'connection', { value: connection, configurable: true });
  const update = (state: unknown) => {
    const next = state as Partial<typeof link> | null;
    if (!next) return;
    link.expensive = !!next.expensive;
    link.constrained = !!next.constrained;
    connection.dispatchEvent(new Event('change'));
  };
  onNative('network.changed', update);
  void callNative(HANDLER, 'network').then(update, () => undefined);
}

// ---- An app, not a page --------------------------------------------------------------

/**
 * The page is laid out as a desktop site, so on a phone:
 * - no zooming, by pinch or by focusing a field (WebKit zooms into inputs
 *   whose text is under 16px, and the app's is 13px);
 * - no callout or text selection on a long press, except where text is typed;
 * - one theme colour, the app's own theme's. index.html has one per OS
 *   appearance, but the app has its own Light/Dark setting (dark by
 *   default), and the native side paints the bars around the page with it.
 */
function behaveLikeAnApp(): void {
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (viewport && !/maximum-scale/.test(viewport.content)) viewport.content += ', maximum-scale=1, user-scalable=no';

  const style = document.createElement('style');
  style.textContent = `
    html { -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; -webkit-tap-highlight-color: transparent; }
    input, textarea, [contenteditable]:not([contenteditable="false"]) { -webkit-touch-callout: default; -webkit-user-select: text; user-select: text; }
  `;
  document.head.append(style);

  const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
  const colorFor = (theme: 'light' | 'dark') =>
    metas.find((m) => m.media.includes(theme))?.content ?? metas.find((m) => !m.media)?.content ?? (theme === 'light' ? '#ffffff' : '#1f1f1f');
  const colors = { light: colorFor('light'), dark: colorFor('dark') };
  for (const meta of metas) meta.remove();
  const themeColor = document.createElement('meta');
  themeColor.name = 'theme-color';
  document.head.append(themeColor);
  const sync = () => {
    themeColor.content = document.documentElement.dataset.theme === 'light' ? colors.light : colors.dark;
  };
  sync();
  new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', behaveLikeAnApp, { once: true });
else behaveLikeAnApp();

// ---- fetch ---------------------------------------------------------------------------

const nativeFetch = window.fetch.bind(window);

window.fetch = function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const target = resolve(input instanceof Request ? input.url : input);
  if (!target || !isProxyable(target)) return nativeFetch(input, init);
  let request: Request;
  try {
    request = new Request(input instanceof Request ? input : target.href, init);
  } catch (error) {
    return Promise.reject(error);
  }
  return proxiedFetch(request, pagePlan(target.href), nativeFetch);
};

// ---- XMLHttpRequest ------------------------------------------------------------------

const plans = new WeakMap<XMLHttpRequest, HeaderPlan>();
const open = XMLHttpRequest.prototype.open;
const send = XMLHttpRequest.prototype.send;
const setRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
const userAgents = new WeakMap<XMLHttpRequest, string>();
const targets = new WeakMap<XMLHttpRequest, string>();

XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
  userAgents.delete(this);
  const target = resolve(url);
  if (target && isProxyable(target)) {
    plans.set(this, pagePlan(target.href));
    targets.set(this, target.href);
    return (open as (...args: unknown[]) => void).call(this, method, proxyUrl(target.href), ...rest);
  }
  plans.delete(this);
  targets.delete(this);
  return (open as (...args: unknown[]) => void).call(this, method, url, ...rest);
} as typeof XMLHttpRequest.prototype.open;

XMLHttpRequest.prototype.setRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
  if (plans.has(this) && name.toLowerCase() === 'user-agent') {
    userAgents.set(this, value);
    return;
  }
  return setRequestHeader.call(this, name, value);
};

XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
  const plan = plans.get(this);
  if (plan) {
    for (const [name, value] of Object.entries(plan.headers ?? {})) if (value !== null) setRequestHeader.call(this, name, value);
    for (const [name, value] of Object.entries(controlHeaders(plan, userAgents.get(this)))) setRequestHeader.call(this, name, value);
  }
  return send.call(this, body);
};

// The remote URL, not the proxy's: hls.js resolves a playlist's relative
// segment URLs against it (MotionArtwork.tsx).
const responseURL = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseURL');
if (responseURL?.get) {
  const read = responseURL.get;
  Object.defineProperty(XMLHttpRequest.prototype, 'responseURL', {
    ...responseURL,
    get(this: XMLHttpRequest): string {
      const own = read.call(this) as string;
      const target = targets.get(this);
      if (!target) return own;
      return (this.readyState >= XMLHttpRequest.HEADERS_RECEIVED && this.getResponseHeader('X-Bc-Url')) || target;
    },
  });
}

// ---- sendBeacon ------------------------------------------------------------------------

if (typeof navigator.sendBeacon === 'function') {
  const beacon = navigator.sendBeacon.bind(navigator);
  navigator.sendBeacon = (url: string | URL, data?: BodyInit | null): boolean => {
    const target = resolve(url);
    if (!target || !isProxyable(target)) return beacon(url, data);
    void window.fetch(target.href, { method: 'POST', body: data ?? null, keepalive: true }).catch(() => undefined);
    return true;
  };
}
