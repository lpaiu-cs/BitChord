/**
 * The `browser` global the extension's lib code (web/extension/lib) is
 * written against, backed by the iOS app, as web/desktop/src/browserShim.ts
 * backs it with Electron. Only what those modules call is here. It runs in
 * the app's own content world (not the page's), and bridge.ts imports it
 * before them, so the global exists when they load.
 *
 * - fetch: the native proxy (net.ts), with the session rules applied and the
 *   app's cookies when a request asks for credentials.
 * - cookies: the web views' shared cookie store (WKHTTPCookieStore), which
 *   the sign-in sheets write to.
 * - storage.local: a JSON file in the app's Application Support folder.
 * - tabs and scripting: the app's sign-in sheets.
 * - permissions: always granted; an app has no per-host prompt.
 */
import { callNative, onNative } from './native';
import { isProxyable, planFor, proxiedFetch } from './net';

type Rule = Browser.declarativeNetRequest.Rule;
type Cookie = Browser.cookies.Cookie;
type CookieChange = { cookie: Cookie; removed: boolean; cause: string };

const HANDLER = 'bitchord';
const call = <T>(method: string, params: unknown = {}) => callNative<T>(HANDLER, method, params);

export const EXTENSION_ORIGIN = 'bitchord-extension://app';

/** How the shim reaches pages the app serves itself (bridge.ts provides it). */
export interface TabsHost {
  openExtensionPage(path: string): Promise<void>;
}

let tabsHost: TabsHost | null = null;
export function setTabsHost(host: TabsHost): void {
  tabsHost = host;
}

// ---- fetch: the native proxy, with the session rules -----------------------------

/** Session rules: the extension's own requests (tabId -1), dressed as YouTube's, Spotify's or Discord's web clients. */
const sessionRules = new Map<number, Rule>();

const worldFetch = globalThis.fetch.bind(globalThis);

async function bridgeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (!isProxyable(url)) return worldFetch(request);
  const plan = planFor(request.url, sessionRules.values());
  plan.credentials = request.credentials === 'include';
  return proxiedFetch(request, plan, worldFetch);
}

function updateRules(options: { removeRuleIds?: number[]; addRules?: Rule[] }, into: Map<number, Rule> | null): void {
  if (!into) return;
  for (const id of options.removeRuleIds ?? []) into.delete(id);
  for (const rule of options.addRules ?? []) into.set(rule.id, rule);
}

// ---- cookies -------------------------------------------------------------------------

/** A cookie as NativeBridge.swift sends it. */
interface NativeCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string | null;
  /** Seconds since 1970; null for a session cookie. */
  expires: number | null;
}

function toCookie(cookie: NativeCookie): Cookie {
  const sameSite = cookie.sameSite?.toLowerCase();
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    hostOnly: !cookie.domain.startsWith('.'),
    path: cookie.path || '/',
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: sameSite === 'lax' ? 'lax' : sameSite === 'strict' ? 'strict' : sameSite === 'none' ? 'no_restriction' : 'unspecified',
    session: cookie.expires === null,
    expirationDate: cookie.expires ?? undefined,
    storeId: '0',
  } as Cookie;
}

async function cookiesFor(filter: { url?: string; name?: string; domain?: string }): Promise<Cookie[]> {
  const cookies = await call<NativeCookie[]>('cookies.getAll', { url: filter.url ?? null, domain: filter.domain ?? null });
  return cookies.filter((c) => filter.name === undefined || c.name === filter.name).map(toCookie);
}

type CookieListener = (info: CookieChange) => void;
const cookieListeners = new Set<CookieListener>();
const cookieKey = (c: Cookie) => `${c.domain}|${c.path}|${c.name}`;
let cookieSnapshot: Map<string, Cookie> | null = null;
let cookieRead: Promise<void> | null = null;
/** A change came in while a reading was under way, which may have missed it. */
let cookiesDirty = false;

/**
 * WKHTTPCookieStore only says that something changed, so the store is read
 * again and compared with the last reading: one event per cookie that
 * appeared, changed or went, as `cookies.onChanged` would give. A change
 * during a reading gets a reading of its own once that one is done.
 */
function rereadCookies(): Promise<void> {
  if (cookieRead) {
    cookiesDirty = true;
    return cookieRead;
  }
  cookieRead = (async () => {
    try {
      do {
        cookiesDirty = false;
        await readCookiesOnce();
      } while (cookiesDirty);
    } finally {
      cookieRead = null;
    }
  })();
  return cookieRead;
}

async function readCookiesOnce(): Promise<void> {
  const next = new Map((await cookiesFor({})).map((c) => [cookieKey(c), c]));
  const previous = cookieSnapshot;
  cookieSnapshot = next;
  if (!previous) return;
  const emit = (info: CookieChange) => {
    for (const listener of cookieListeners) listener(info);
  };
  for (const [key, cookie] of next) {
    const before = previous.get(key);
    if (!before || before.value !== cookie.value) emit({ cookie, removed: false, cause: 'explicit' });
  }
  for (const [key, cookie] of previous) if (!next.has(key)) emit({ cookie, removed: true, cause: 'explicit' });
}

let watchingCookies = false;
function watchCookies(): void {
  if (watchingCookies) return;
  watchingCookies = true;
  void rereadCookies();
  onNative('cookies.changed', () => void rereadCookies());
}

// ---- storage.local -------------------------------------------------------------------

type StorageListener = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void;
const storageListeners = new Set<StorageListener>();

async function storageGet(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>> {
  const names = keys === null || keys === undefined ? null : typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
  const found = await call<Record<string, unknown>>('storage.get', { keys: names });
  if (keys && typeof keys === 'object' && !Array.isArray(keys)) return { ...keys, ...found };
  return found;
}

function notifyStorage(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>): void {
  if (!Object.keys(changes).length) return;
  for (const listener of storageListeners) {
    try {
      listener(changes, 'local');
    } catch (error) {
      console.error('BitChord: a storage listener failed', error);
    }
  }
}

async function storageSet(items: Record<string, unknown>): Promise<void> {
  const before = await call<Record<string, unknown>>('storage.get', { keys: Object.keys(items) });
  // Through JSON, as chrome.storage stores it: undefined values drop out.
  const values = JSON.parse(JSON.stringify(items)) as Record<string, unknown>;
  await call('storage.set', { items: values });
  notifyStorage(Object.fromEntries(Object.keys(values).map((key) => [key, { oldValue: before[key], newValue: values[key] }])));
}

async function storageRemove(keys: string | string[]): Promise<void> {
  const names = typeof keys === 'string' ? [keys] : keys;
  const before = await call<Record<string, unknown>>('storage.get', { keys: names });
  await call('storage.remove', { keys: names });
  notifyStorage(Object.fromEntries(Object.keys(before).map((key) => [key, { oldValue: before[key] }])));
}

async function storageClear(): Promise<void> {
  const before = await call<Record<string, unknown>>('storage.get', { keys: null });
  await call('storage.clear');
  notifyStorage(Object.fromEntries(Object.keys(before).map((key) => [key, { oldValue: before[key] }])));
}

// ---- match patterns (tabs.query) -------------------------------------------------------

function patternMatches(pattern: string, url: string): boolean {
  const regex = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\/]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return regex.test(url);
}

// ---- the global ----------------------------------------------------------------------

const shim = {
  runtime: {
    id: 'bitchord-ios',
    getURL: (path: string) => `${EXTENSION_ORIGIN}${path.startsWith('/') ? '' : '/'}${path}`,
    getManifest: () => ({ version: __BRIDGE_VERSION__, manifest_version: 3, name: 'BitChord' }),
    getPlatformInfo: async () => ({ os: 'ios', arch: 'arm64' }),
  },
  cookies: {
    async get({ url, name }: { url: string; name: string }) {
      return (await cookiesFor({ url, name }))[0] ?? null;
    },
    getAll: (filter: { url?: string; name?: string; domain?: string } = {}) => cookiesFor(filter),
    onChanged: {
      addListener(listener: CookieListener) {
        cookieListeners.add(listener);
        watchCookies();
      },
      removeListener(listener: CookieListener) {
        cookieListeners.delete(listener);
      },
    },
  },
  declarativeNetRequest: {
    // The page's rules are applied by the page's own shim (page.ts), from the same module.
    async updateDynamicRules(options: { removeRuleIds?: number[]; addRules?: Rule[] }) {
      updateRules(options, null);
    },
    async updateSessionRules(options: { removeRuleIds?: number[]; addRules?: Rule[] }) {
      updateRules(options, sessionRules);
    },
  },
  storage: {
    local: { get: storageGet, set: storageSet, remove: storageRemove, clear: storageClear },
    onChanged: {
      addListener(listener: StorageListener) {
        storageListeners.add(listener);
      },
      removeListener(listener: StorageListener) {
        storageListeners.delete(listener);
      },
    },
  },
  permissions: {
    contains: async () => true,
    request: async () => true,
  },
  tabs: {
    async create({ url }: { url: string; active?: boolean }) {
      if (url.startsWith(EXTENSION_ORIGIN)) {
        await tabsHost?.openExtensionPage(url.slice(EXTENSION_ORIGIN.length));
        return { id: undefined, url };
      }
      return { id: await call<number>('tabs.open', { url }), url };
    },
    async query({ url }: { url?: string | string[] } = {}) {
      const patterns = url === undefined ? null : Array.isArray(url) ? url : [url];
      const tabs = await call<{ id: number; url: string }[]>('tabs.list');
      return tabs.filter((tab) => !patterns || patterns.some((p) => patternMatches(p, tab.url)));
    },
    async remove(ids: number | number[]) {
      for (const id of Array.isArray(ids) ? ids : [ids]) await call('tabs.close', { id });
    },
  },
  scripting: {
    async executeScript({
      target,
      func,
      args = [],
    }: {
      target: { tabId: number };
      func: (...args: unknown[]) => unknown;
      args?: unknown[];
      world?: string;
    }) {
      // callAsyncJavaScript's body: a function body, so the result is returned.
      const source = `return await (${func.toString()})(...${JSON.stringify(args)});`;
      const result = await call<unknown>('tabs.exec', { id: target.tabId, source });
      return [{ frameId: 0, result }];
    },
  },
};

/**
 * Discord sees one browser: this web view, which says it's Safari on an
 * iPhone (WebViewController.swift), as the sign-in sheet that gave the token
 * does. Its gateway socket can't be dressed (a web view's WebSocket keeps the
 * view's own User-Agent), so discord.ts describes the client from this
 * navigator.userAgent and its REST calls go out with it too. Other requests
 * keep the desktop browser the proxy names by default (NetProxy.swift).
 */
const DISCORD_AS_THIS_WEB_VIEW: Rule = {
  id: 9400,
  priority: 1,
  condition: { urlFilter: '||discord.com/' },
  action: { type: 'modifyHeaders', requestHeaders: [{ header: 'User-Agent', operation: 'set', value: navigator.userAgent }] },
};
sessionRules.set(DISCORD_AS_THIS_WEB_VIEW.id, DISCORD_AS_THIS_WEB_VIEW);

const globals = globalThis as Record<string, unknown>;
globals.browser = shim;
globals.chrome = shim;
globals.fetch = bridgeFetch;
