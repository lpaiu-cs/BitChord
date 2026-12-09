/**
 * Cross-origin requests on iOS. A web view can't rewrite the headers of its
 * own requests (the extension does that with declarativeNetRequest, the
 * desktop app with webRequest), and YouTube answers neither its CORS
 * preflights nor requests from another Origin. So every cross-origin request
 * from the app is sent to its own origin instead, `bitchord://app/__bc/net`,
 * where the native side (ios/BitChord/NetProxy.swift) makes it with URLSession:
 * no CORS at all, and the headers the rules below call for.
 *
 * The headers a page can't set (Origin, Referer, User-Agent, Cookie) travel
 * as `X-Bc-*` instructions, which the native side turns into the real ones.
 *
 * Cookies are the app's sign-ins, so the native side attaches them, or a
 * Cookie header, only to requests carrying the proxy key: a secret the app
 * makes at launch and gives to the bridge's world alone
 * (WebViewController.swift). The page's world, and anything running in it,
 * gets the network but none of the accounts.
 */

type Rule = Browser.declarativeNetRequest.Rule;

/** The proxy key, in the bridge's world only; undefined in the page's. */
function proxyKey(): string | undefined {
  return (globalThis as { __bitchordProxyKey?: string }).__bitchordProxyKey;
}

/**
 * Who the requests say they are when the code doesn't say: the desktop
 * browser the web player was measured in. NetProxy.swift sends the same.
 */
export const DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';

/** The native proxy's path on the app's own origin. */
export const NET_PATH = '/__bc/net';

/** What the native side does with the identity headers of one request. */
export interface HeaderPlan {
  /** Sent as Origin. Absent or null: no Origin at all (a native client's request). */
  origin?: string | null;
  /** Sent as Referer. Absent or null: none. */
  referer?: string | null;
  /** Ordinary headers the rules set (a string) or remove (null). */
  headers?: Record<string, string | null>;
  /** Attach the app's cookies for the URL, and keep the ones the answer sets. */
  credentials?: boolean;
}

export function isProxyable(url: URL): boolean {
  return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin !== location.origin;
}

export function proxyUrl(target: string): string {
  return `${location.origin}${NET_PATH}?u=${encodeURIComponent(target)}`;
}

/**
 * The `X-Bc-*` instructions for a plan, plus the User-Agent and Cookie the
 * code or a rule set: a web view drops both from its own requests.
 */
export function controlHeaders(plan: HeaderPlan, userAgent?: string | null, cookie?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Bc-Origin': plan.origin ?? '-',
    'X-Bc-Referer': plan.referer ?? '-',
    'X-Bc-Credentials': plan.credentials ? 'include' : 'omit',
  };
  if (userAgent) headers['X-Bc-UA'] = userAgent;
  if (cookie) headers['X-Bc-Cookie'] = cookie;
  const key = proxyKey();
  if (key) headers['X-Bc-Key'] = key;
  return headers;
}

/**
 * A declarativeNetRequest `urlFilter` as a regular expression: `||` anchors
 * at a domain boundary, `|` at the start or end, `*` is anything and `^` a
 * separator. Enough for the rules in web/extension/lib/rules.ts.
 */
export function urlFilterMatches(filter: string | undefined, url: string): boolean {
  if (!filter) return true;
  let rest = filter;
  let pattern = '';
  if (rest.startsWith('||')) {
    pattern = '^[a-z][a-z0-9+.-]*://([^/?#]*\\.)?';
    rest = rest.slice(2);
  } else if (rest.startsWith('|')) {
    pattern = '^';
    rest = rest.slice(1);
  }
  let end = '';
  if (rest.endsWith('|')) {
    end = '$';
    rest = rest.slice(0, -1);
  }
  for (const c of rest) {
    if (c === '*') pattern += '.*';
    else if (c === '^') pattern += '(?:[^a-zA-Z0-9_.%-]|$)';
    else pattern += c.replace(/[.+?${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(pattern + end, 'i').test(url);
}

/**
 * The header plan the matching `modifyHeaders` rules make for [url]. As in a
 * browser, the higher priority wins a header both touch (rule 7, VISIONOS
 * without Origin, over rule 6, googlevideo as YouTube).
 */
export function planFor(url: string, rules: Iterable<Rule>): HeaderPlan {
  const plan: HeaderPlan = {};
  const decided = new Set<string>();
  const ordered = [...rules].sort((a, b) => (b.priority ?? 1) - (a.priority ?? 1));
  for (const rule of ordered) {
    if (rule.action.type !== 'modifyHeaders' || !urlFilterMatches(rule.condition.urlFilter, url)) continue;
    for (const op of rule.action.requestHeaders ?? []) {
      const name = op.header.toLowerCase();
      if (decided.has(name)) continue;
      decided.add(name);
      const value = op.operation === 'set' ? (op.value ?? null) : op.operation === 'remove' ? null : undefined;
      if (value === undefined) continue;
      if (name === 'origin') plan.origin = value;
      else if (name === 'referer') plan.referer = value;
      else (plan.headers ??= {})[op.header] = value;
    }
  }
  return plan;
}

/**
 * [request] through the native proxy, as [plan] says. The answer is the
 * remote one: its status, headers and body, and its own URL as `url`.
 */
export async function proxiedFetch(request: Request, plan: HeaderPlan, viaFetch: typeof fetch): Promise<Response> {
  const headers = new Headers(request.headers);
  for (const [name, value] of Object.entries(plan.headers ?? {})) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  // A User-Agent the code set itself (YouTube.js does for some clients) still
  // goes out, and so does a Cookie a rule set (Spotify's sp_dc, spotify.ts).
  const userAgent = headers.get('user-agent');
  const cookie = headers.get('cookie');
  headers.delete('user-agent');
  headers.delete('cookie');
  for (const [name, value] of Object.entries(controlHeaders(plan, userAgent, cookie))) headers.set(name, value);

  const method = request.method.toUpperCase();
  // In memory, so WebKit hands the native side an httpBody (it doesn't for a stream or a Blob).
  const body = method === 'GET' || method === 'HEAD' ? undefined : await request.arrayBuffer();
  const response = await viaFetch(proxyUrl(request.url), {
    method,
    headers,
    body,
    signal: request.signal,
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'follow',
  });
  const finalUrl = response.headers.get('X-Bc-Url') ?? request.url;
  Object.defineProperty(response, 'url', { value: finalUrl, configurable: true });
  return response;
}
