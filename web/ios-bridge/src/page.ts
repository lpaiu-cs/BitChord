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
import { callNative } from './native';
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

XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
  const target = resolve(url);
  if (target && isProxyable(target)) {
    plans.set(this, pagePlan(target.href));
    return (open as (...args: unknown[]) => void).call(this, method, proxyUrl(target.href), ...rest);
  }
  plans.delete(this);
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
