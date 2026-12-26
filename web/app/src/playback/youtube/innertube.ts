import type { Innertube, Types } from 'youtubei.js/web';
import { isYouTubeAccessDenied, MusicMembershipNotice, YouTubeAccessError } from './access';
import { config } from '@/config';
import { getBridge } from '@/extension/bridge';
import { confirmedYtIdentity, ensureYtAuth, identityOf, noteMusicIdentity } from '@/extension/useYtAuth';
import { trackLog } from '../trackLog';

/**
 * The page's YouTube.js instance, created on first use (YouTube.js is large,
 * prompt §3). All of its requests leave from the browser itself; the
 * extension's declarativeNetRequest rules supply the YouTube headers
 * (web/extension/lib/rules.ts).
 */
let instance: Promise<Innertube> | null = null;

export function getInnertube(): Promise<Innertube> {
  instance ??= create().catch((error: unknown) => {
    instance = null;
    throw error;
  });
  return instance;
}

/**
 * A second instance for signed-in requests (prompt §5.3). Its InnerTube calls
 * go through the extension (`yt.fetch` with `auth`), which adds the user's
 * session; everything else (the session bootstrap, the player script) loads
 * like the anonymous instance's. The page never holds a cookie, so YouTube.js
 * is told it is signed in rather than given one.
 */
let signedInstance: Promise<Innertube> | null = null;
let signedOwner: string | undefined;

function scopedFetch(owner: string | null | undefined): typeof fetch {
  return (input, init) => signedFetch(input, init, owner);
}

export function getSignedInnertube(): Promise<Innertube> {
  const id = config.ios ? confirmedYtIdentity() : null;
  const owner = id && id !== 'anonymous' ? id : undefined;
  if (owner !== signedOwner) {
    signedOwner = owner;
    signedInstance = null;
  }
  signedInstance ??= create(scopedFetch(owner)).then(
    (yt) => {
      // Lifts YouTube.js's "must be signed in" checks (library pages). With
      // no cookie and no OAuth token it adds no credentials of its own.
      yt.session.logged_in = true;
      return yt;
    },
    (error: unknown) => {
      if (signedOwner === owner) signedInstance = null;
      throw error;
    },
  );
  return signedInstance;
}

async function signedInForBrowse(): Promise<boolean> {
  const auth = await ensureYtAuth().catch((error: unknown) => {
    if (config.ios && isYouTubeAccessDenied(error)) throw error;
    return null;
  });
  // A failed auth read browses anonymously, and says so, so the answer that
  // does come later reloads what was read meanwhile (useYtAuth.adopt).
  noteMusicIdentity(auth ? identityOf(auth) : 'anonymous');
  return !!auth?.signedIn;
}

/** The instance browse requests should use: signed in when the user is, anonymous otherwise. */
export async function getMusicClient(): Promise<Innertube> {
  return await signedInForBrowse() ? getSignedInnertube() : getInnertube();
}

// WEB search, watch queues and lists need neither the player script nor its
// IndexedDB cache. They can run while the streaming client is starting up.
const discovery = new Map<boolean, Promise<Innertube>>();

export async function getDiscoveryClient(as: 'public' | 'current' | 'signed', owner?: string | null): Promise<Innertube> {
  const signed = as === 'signed' || (as === 'current' && await signedInForBrowse());
  // A history continuation retains this client's fetch function. Never
  // put an owner-bound client into the shared signed discovery cache.
  const existing = owner === undefined && discovery.get(signed);
  if (existing) return existing;
  const creating = import('youtubei.js/web').then(async ({ Innertube }) => {
    const yt = await Innertube.create({
      fetch: checkBrowseAccess(signed ? scopedFetch(owner) : discoveryFetch, signed),
      generate_session_locally: true,
      retrieve_innertube_config: false,
      retrieve_player: false,
    });
    yt.session.logged_in = signed;
    return yt;
  }).catch((error: unknown) => {
    if (owner === undefined) discovery.delete(signed);
    throw error;
  });
  if (owner === undefined) discovery.set(signed, creating);
  return creating;
}

// youtubei.js can discard a top-level error before getUpNext, search or
// getPlaylist sees it. Check the decoded JSON of this response only, without
// cloning large playlists, parsing them twice or issuing another request.
function checkBrowseAccess(request: typeof fetch, signed = false): typeof fetch {
  if (!config.ios) return request;
  return async (input, init) => {
    const response = await request(input, init);
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (!response.ok || !isInnertubeCall(url) || !/\/(next|browse|search)$/.test(url.pathname)) return response;
    const read = response.json.bind(response);
    response.json = async () => {
      const data = await read();
      if (signed && data?.responseContext?.mainAppWebResponseContext?.loggedOut === true) {
        throw new YouTubeAccessError('Check your YouTube sign-in.');
      }
      if (isYouTubeAccessDenied(data)) throw new YouTubeAccessError('YouTube declined this request. Try again later.');
      // youtubei.js expects music shelves. Recognize a message-only Home
      // before parsing drops the membership prompt. A promo mixed with real
      // recommendations must never suppress those shelves.
      if (signed && url.pathname.endsWith('/browse') && typeof init?.body === 'string' &&
          /"browseId"\s*:\s*"FEmusic_home"/.test(init.body)) {
        const tabs = data?.contents?.singleColumnBrowseResultsRenderer?.tabs;
        const tab = tabs?.find((t: { tabRenderer?: { selected?: boolean } }) => t.tabRenderer?.selected) ?? tabs?.[0];
        const rows = tab?.tabRenderer?.content?.sectionListRenderer?.contents;
        const entries = rows?.length === 1 && rows[0]?.itemSectionRenderer?.contents;
        const message = entries?.length === 1 && entries[0]?.messageRenderer;
        if (message && /premium|프리미엄|FEmusic_upsell/i.test(JSON.stringify(message))) {
          throw new MusicMembershipNotice('YouTube Music returned a Premium offer.');
        }
      }
      return data;
    };
    return response;
  };
}

/** Only transport failures are safe to refresh on reconnect or return to the app. */
export class SearchConnectionError extends Error {}

/** WKWebView's native proxy can wait a minute for a disconnected request.
 * Limit only anonymous iOS search. Browse, player and signed requests keep
 * their own timing, and an HTTP refusal is never a reason to try another client. */
async function discoveryFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  const suggestions = url.hostname === 'suggestqueries-clients6.youtube.com' && url.pathname === '/complete/search';
  const search = url.hostname === 'www.youtube.com' && url.pathname === '/youtubei/v1/search';
  if (!config.ios || !(search || suggestions)) return simpleRequestFetch(input, init);

  const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, suggestions ? 4_000 : 12_000);
  let response: Response;
  try {
    response = await simpleRequestFetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new SearchConnectionError(controller.signal.aborted
      ? 'The search timed out. Check your connection and try again.'
      : 'Couldn’t reach YouTube. Check your connection and try again.');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
  if (response.status >= 500) throw new SearchConnectionError('YouTube search is temporarily unavailable.');
  if (!response.ok) throw new Error(`YouTube declined this search (HTTP ${response.status}).`);
  return response;
}

/** The Android Music version YouTube currently serves timed lyrics to. */
const ANDROID_MUSIC_VERSION = '7.21.50';

/**
 * YouTube Music only serves its timed lyrics to the phone app: the web client
 * is answered with the plain description shelf. youtubei.js's own
 * `YTMUSIC_ANDROID` client is pinned to 5.34.51, which YouTube now rejects, so
 * this asks with a current Android Music context instead.
 *
 * Everything but the client context is the library's own simple request (see
 * [simpleRequestFetch]); the body carries the client name and version because
 * the extension strips the headers that would otherwise say the same thing.
 */
export async function browseAsAndroidMusic(yt: Innertube, browseId: string): Promise<unknown> {
  const session = yt.session;
  const context = {
    ...session.context,
    client: {
      ...session.context.client,
      clientName: 'ANDROID_MUSIC',
      clientVersion: ANDROID_MUSIC_VERSION,
      clientFormFactor: 'SMALL_FORM_FACTOR',
      androidSdkVersion: 33,
      osName: 'Android',
      osVersion: '13',
      platform: 'MOBILE',
      userAgent: `com.google.android.apps.youtube.music/${ANDROID_MUSIC_VERSION} (Linux; U; Android 13) gzip`,
    },
  };
  delete context.client.configInfo;
  delete context.client.browserName;
  delete context.client.browserVersion;

  const response = await simpleRequestFetch(
    `https://music.youtube.com/youtubei/v1/browse?alt=json&prettyPrint=false&key=${encodeURIComponent(session.api_key)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context, browseId }),
    },
  );
  if (!response.ok) throw new Error(`YouTube Music browse failed: ${response.status}`);
  return response.json();
}

const YOUTUBE_HOSTS = new Set(['music.youtube.com', 'www.youtube.com', 'youtube.com']);

/** Headers a page may send without triggering a CORS preflight. */
const SAFELISTED = new Set(['accept', 'accept-language', 'content-language']);

/**
 * youtubei answers CORS preflights with 400 (measured; web/fixtures/README.md),
 * so InnerTube calls must be "simple" requests: a text/plain body and no
 * custom headers. youtubei parses the JSON body regardless of the declared
 * type, and everything the dropped headers carried (client name and version,
 * visitor data) is also in the body's `context.client`. Origin, Referer and
 * X-Origin are added by the extension's rule.
 */
async function simpleRequestFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : null;
  const url = new URL(request ? request.url : input.toString());

  // YouTube.js decodes completions with Response.text() (UTF-8), but
  // YouTube can default to a legacy Korean encoding without an explicit oe.
  if (url.hostname === 'suggestqueries-clients6.youtube.com' && url.pathname === '/complete/search') {
    url.searchParams.set('oe', 'utf-8');
    return fetch(url, { credentials: 'omit', signal: init?.signal });
  }

  if (!YOUTUBE_HOSTS.has(url.hostname) || url.pathname.startsWith('/api/jnn/')) {
    return fetch(input, init);
  }

  const method = init?.method ?? request?.method ?? 'GET';
  const source = new Headers(init?.headers ?? request?.headers);
  const headers = new Headers();
  source.forEach((value, key) => {
    if (SAFELISTED.has(key.toLowerCase())) headers.set(key, value);
  });

  let body: BodyInit | null | undefined = init?.body;
  if (body === undefined && request && method !== 'GET' && method !== 'HEAD') {
    body = await request.text();
  }
  if (body != null) headers.set('Content-Type', 'text/plain;charset=UTF-8');

  return fetch(url, {
    method,
    headers,
    body: body ?? null,
    signal: init?.signal ?? request?.signal ?? null,
    // Anonymous: the user's YouTube cookies never ride along on page requests.
    credentials: 'omit',
  });
}

function isInnertubeCall(url: URL): boolean {
  return (url.hostname === 'music.youtube.com' || url.hostname === 'www.youtube.com') && url.pathname.startsWith('/youtubei/');
}

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

/** InnerTube calls through the extension, signed as the chosen channel; the rest as simpleRequestFetch. */
async function signedFetch(input: RequestInfo | URL, init?: RequestInit, expectedProfileId?: string | null): Promise<Response> {
  const request = input instanceof Request ? input : null;
  const url = new URL(request ? request.url : input.toString());
  if (!isInnertubeCall(url)) return simpleRequestFetch(input, init);

  const bridge = getBridge();
  if (!bridge) throw new Error('Signed-in requests need the BitChord extension');
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase() as 'GET' | 'POST';
  const headers: Record<string, string> = {};
  new Headers(init?.headers ?? request?.headers).forEach((value, key) => (headers[key] = value));
  let body = init?.body ?? undefined;
  if (body === undefined && request && method !== 'GET') body = await request.text();
  if (body != null && typeof body !== 'string') body = await new Response(body).text();

  const response = await bridge.call(
    'yt.fetch',
    { url: url.toString(), method, headers, ...(typeof body === 'string' && { body }), auth: true,
      ...(expectedProfileId !== undefined && { expectedProfileId }) },
    { ...(init?.signal && { signal: init.signal }) },
  );
  const payload = response.bodyEncoding === 'base64' ? decodeBase64(response.body) : response.body;
  return new Response(response.status === 204 || response.status === 304 ? null : payload, {
    status: response.status,
    headers: response.headers,
  });
}

async function isFirstRun(): Promise<boolean> {
  try {
    const databases = await indexedDB.databases();
    return !databases.some((db) => db.name === 'youtubei.js');
  } catch {
    return true;
  }
}

// WebKit can leave an IndexedDB open request blocked by another web
// process. Treat storage as optional and stop waiting on it for this client.
function iosCache(cache: Types.ICache, signal: AbortSignal): Types.ICache {
  let available = true;
  async function attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
    if (!available || signal.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Cache wait expired')), 1_200);
      });
      return await Promise.race([work(), limit]);
    } catch {
      available = false;
      trackLog.w('Continuing without the iOS playback cache.');
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    cache_dir: cache.cache_dir,
    get: (key) => attempt(() => cache.get(key)),
    set: (key, value) => attempt(() => cache.set(key, value)),
    remove: (key) => attempt(() => cache.remove(key)),
  };
}

// Startup precedes the player request and AVPlayer's own deadline. Both
// warm-up and Play share this promise. A timeout releases it for manual
// retry, even if WebKit never answers the import, storage or fetch request.
async function create(fetch: typeof globalThis.fetch = simpleRequestFetch): Promise<Innertube> {
  if (!config.ios) return connect(fetch);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('YouTube session timed out. Check your connection and try again.'));
      controller.abort();
    }, 15_000);
  });
  // The client retains this function. Later music and player requests
  // must use their own cancellation signals, not the startup deadline.
  const request: typeof globalThis.fetch = (input, init) => {
    if (controller.signal.aborted) return Promise.reject(new DOMException('Session expired', 'AbortError'));
    return timer === undefined ? fetch(input, init) : fetch(input, { ...init, signal: controller.signal });
  };
  try {
    return await Promise.race([connect(request, controller.signal), limit]);
  } finally {
    clearTimeout(timer);
    timer = undefined;
  }
}

async function connect(fetch: typeof globalThis.fetch, signal?: AbortSignal): Promise<Innertube> {
  const started = performance.now();
  const { Innertube, Platform, UniversalCache } = await import('youtubei.js/web');

  // Runs the player's signature and n-parameter functions, which YouTube.js
  // extracts from YouTube's player script (as Kira does).
  Platform.shim.eval = async (data: Types.BuildScriptResult, env: Record<string, Types.VMPrimative>) => {
    const properties: string[] = [];
    if (env.n) properties.push(`n: exportedVars.nFunction(${JSON.stringify(env.n)})`);
    if (env.sig) properties.push(`sig: exportedVars.sigFunction(${JSON.stringify(env.sig)})`);
    return new Function(`${data.output}\nreturn { ${properties.join(', ')} }`)();
  };

  // On iOS a pending database deletion can also block every subsequent
  // open. Avoid both the database enumeration and destructive recovery.
  const firstRun = !signal && await isFirstRun();
  try {
    const cache = new UniversalCache(true);
    const yt = await Innertube.create({
      cache: signal ? iosCache(cache, signal) : cache,
      // Don't persist a generated fallback if iOS could not obtain a real
      // session. Leave the original error visible for a deliberate retry.
      fail_fast: config.ios,
      fetch: checkBrowseAccess(fetch),
      retrieve_player: true,
    });
    if (signal?.aborted) throw new DOMException('Session expired', 'AbortError');
    const client = yt.session.context.client;
    trackLog.i(
      `InnerTube ready in ${Math.round(performance.now() - started)}ms ` +
        `(${client.clientName} ${client.clientVersion}, player ${yt.session.player?.player_id ?? 'none'})`,
    );
    return yt;
  } catch (error) {
    // YouTube.js falls back to a locally generated session when /sw.js_data
    // fails on the very first run, and those sessions fail playback later.
    // Dropping its cache makes the next start retry for real (Kira does this).
    if (firstRun) indexedDB.deleteDatabase('youtubei.js');
    trackLog.e(`InnerTube failed to start: ${String(error)}`);
    throw error;
  }
}
