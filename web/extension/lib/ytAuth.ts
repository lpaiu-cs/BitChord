import type { YtAccount, YtAuthState, YtChannel } from '@bitchord/shared/bridge';
import { installExtensionFetchRule } from './rules';

/**
 * YouTube Music sign-in (prompt §5.3): the user's own browser session, used
 * from here and nowhere else. The cookies stay in the browser's jar (requests
 * go out with `credentials: 'include'`), the SAPISIDHASH is computed here, and
 * the page only ever learns names and pictures.
 *
 * The scheme is the one Innertube.kt and DesktopYouTubeAuth.kt use: the
 * signature over SAPISID, `X-Goog-AuthUser` to pick the login in the jar, and
 * `X-Goog-PageId` for a brand channel. Logins and channels are listed the way
 * the desktop app lists them: `account/account_menu` for each login, then
 * `account/accounts_list` for that login's channels.
 */

export const MUSIC_ORIGIN = 'https://music.youtube.com';

/** The cookies the signature can be taken over, in the order Google's clients prefer them. */
const SIGNING_COOKIES = ['SAPISID', '__Secure-3PAPISID', '__Secure-1PAPISID'];
/** Cookies whose arrival or departure means a sign-in or sign-out (SIDCC and friends rotate constantly). */
const SESSION_COOKIES = new Set([...SIGNING_COOKIES, 'SID', '__Secure-1PSID', '__Secure-3PSID']);

/** Any recent WEB_REMIX version is accepted for the account endpoints (Innertube.kt keeps a fallback the same way). */
const WEB_REMIX_VERSION = '1.20251006.03.00';
/**
 * How many `X-Goog-AuthUser` indices are tried. Google allows ten logins per
 * browser, and the live ones needn't be contiguous: the user's jar had 1, 2
 * and 4 signed in, with 0 and 3 expired (account_menu answers 403 for those).
 */
const MAX_LOGINS = 10;
/** Accounts rarely change; a cookie change clears this at once anyway. */
const ACCOUNTS_TTL_MS = 10 * 60_000;

// ---- Preferences --------------------------------------------------------------

interface Prefs {
  /** "Disconnect" sets this false; the Google session itself is left alone. */
  connected: boolean;
  selectedChannelId: string | null;
  /** On iOS a login slot (e.g. 0:own) can be reassigned to a different profile. */
  selectedProfileId?: string | null;
}

const PREFS_KEY = 'yt.prefs';
let prefsRevision = 0;

async function loadPrefs(): Promise<Prefs> {
  const stored = (await browser.storage.local.get(PREFS_KEY))[PREFS_KEY] as Partial<Prefs> | undefined;
  return {
    connected: stored?.connected ?? true,
    selectedChannelId: stored?.selectedChannelId ?? null,
    ...(playback && { selectedProfileId: stored?.selectedProfileId ?? null }),
  };
}

async function savePrefs(change: Partial<Prefs>): Promise<void> {
  await browser.storage.local.set({ [PREFS_KEY]: { ...(await loadPrefs()), ...change } });
  // A concurrent account refresh can still be using the previous choice.
  if (playback) prefsRevision++;
}

// ---- Signing --------------------------------------------------------------------

async function signingSecret(): Promise<string | null> {
  for (const name of SIGNING_COOKIES) {
    const cookie = await browser.cookies.get({ url: `${MUSIC_ORIGIN}/`, name }).catch(() => null);
    if (cookie?.value) return cookie.value;
  }
  return null;
}

/** `SAPISIDHASH <seconds>_<sha1(seconds + " " + secret + " " + origin)>`, as DesktopYouTubeAuth.sapisidHash. */
async function sapisidHash(secret: string, origin: string): Promise<string> {
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`${timestamp} ${secret} ${origin}`));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `SAPISIDHASH ${timestamp}_${hex}`;
}

/** Who a signed request acts as. */
interface Identity {
  /** Only the isolated bridge can check the current native session. */
  isCurrent?: () => Promise<boolean>;
  authUser: string;
  pageId: string | null;
}

export class SignedOutError extends Error {
  readonly code = 'unauthenticated';
}

let ruleReady: Promise<void> | null = null;

/**
 * A request made as [identity], signed for [signAs] when that isn't the URL's
 * own origin. The browser attaches the cookies; the
 * extension's session rule gives it the YouTube Origin the signature was
 * computed for (rules.ts, installExtensionFetchRule).
 */
export async function signedFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: BodyInit | null },
  identity: Identity,
  signAs?: string,
): Promise<Response> {
  const secret = await signingSecret();
  if (!secret) throw new SignedOutError('The browser is not signed in to YouTube.');
  ruleReady ??= installExtensionFetchRule().catch((error: unknown) => {
    ruleReady = null;
    throw error;
  });
  await ruleReady;

  const origin = signAs ?? new URL(url).origin;
  const headers = new Headers(init.headers);
  headers.set('Authorization', await sapisidHash(secret, origin));
  headers.set('X-Goog-AuthUser', identity.authUser);
  headers.set('X-Origin', origin);
  if (identity.pageId) headers.set('X-Goog-PageId', identity.pageId);
  else headers.delete('X-Goog-PageId');
  if (identity.isCurrent && !(await identity.isCurrent())) throw new SessionChanged();
  const result = await fetch(url, { method: init.method ?? 'GET', headers, body: init.body ?? null, credentials: 'include' });
  if (identity.isCurrent && !(await identity.isCurrent())) throw new SessionChanged();
  return result;
}

async function musicApi(endpoint: string, identity: Identity): Promise<unknown> {
  const response = await signedFetch(
    `${MUSIC_ORIGIN}/youtubei/v1/${endpoint}?prettyPrint=false`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Youtube-Client-Name': '67',
        'X-Youtube-Client-Version': WEB_REMIX_VERSION,
      },
      body: JSON.stringify({
        context: { client: { clientName: 'WEB_REMIX', clientVersion: WEB_REMIX_VERSION, hl: 'en', gl: 'US' }, user: {} },
      }),
    },
    identity,
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// ---- Reading the account renderers (DesktopAccountParser) ----------------------

type Json = Record<string, unknown>;

/** Every object stored under [key], anywhere inside. */
function renderers(root: unknown, key: string, out: Json[] = []): Json[] {
  if (Array.isArray(root)) for (const item of root) renderers(item, key, out);
  else if (root && typeof root === 'object') {
    for (const [k, v] of Object.entries(root)) {
      if (k === key && v && typeof v === 'object' && !Array.isArray(v)) out.push(v as Json);
      else renderers(v, key, out);
    }
  }
  return out;
}

/** The first string under [key], anywhere inside. */
function findString(root: unknown, key: string): string | null {
  if (Array.isArray(root)) {
    for (const item of root) {
      const found = findString(item, key);
      if (found) return found;
    }
  } else if (root && typeof root === 'object') {
    for (const [k, v] of Object.entries(root)) {
      if (k === key && typeof v === 'string' && v) return v;
      const found = findString(v, key);
      if (found) return found;
    }
  }
  return null;
}

/** A `runs` or `simpleText` field as plain text. */
function text(node: unknown): string {
  const n = node as { runs?: { text?: string }[]; simpleText?: string } | undefined;
  if (n?.runs) return n.runs.map((r) => r.text ?? '').join('');
  return n?.simpleText ?? '';
}

function photo(item: Json): string | null {
  const thumbnails = (item.accountPhoto as { thumbnails?: { url?: string }[] } | undefined)?.thumbnails;
  return thumbnails?.at(-1)?.url ?? null;
}

interface StoredChannel extends YtChannel {
  authUser: string;
  pageId: string | null;
  /** From the account switcher. Never sent across the bridge. */
  dataSyncId?: string | null;
  /** Derived once per enumeration, shared by auth reads and signed requests. */
  profile?: string;
  /** YouTube's own choice for this login, which is the default here too. */
  selectedOnWeb: boolean;
}

interface StoredAccount extends Omit<YtAccount, 'channels'> {
  channels: StoredChannel[];
}

function channelId(authUser: string, pageId: string | null): string {
  return `${authUser}:${pageId ?? 'own'}`;
}

function parseChannels(root: unknown, authUser: string): StoredChannel[] {
  const channels: StoredChannel[] = [];
  for (const item of renderers(root, 'accountItem')) {
    const name = text(item.accountName);
    if (!name) continue;
    const pageId = findString(item, 'pageId');
    const handle = text(item.channelHandle) || text(item.accountByline) || null;
    const id = channelId(authUser, pageId);
    if (channels.some((c) => c.id === id)) continue;
    channels.push({
      id,
      name,
      handle,
      avatarUrl: photo(item),
      brand: pageId !== null,
      authUser,
      pageId,
      dataSyncId: findString(item, 'datasyncIdToken'),
      selectedOnWeb: item.isSelected === true,
    });
  }
  return channels;
}

/** Why a response has no account in it, read from what Google says about the session. */
function describeEmpty(endpoint: string, body: unknown): string {
  // responseContext.serviceTrackingParams carries GFEEDBACK's `logged_in`
  // flag ("0" on an anonymous answer), whatever else the response holds.
  const services =
    (body as { responseContext?: { serviceTrackingParams?: { params?: Json[] }[] } })?.responseContext
      ?.serviceTrackingParams ?? [];
  const loggedIn = services.flatMap((service) => service.params ?? []).find((param) => param.key === 'logged_in')?.value;
  if (loggedIn === '0') return `${endpoint}: YouTube answered as if signed out (the session wasn't accepted)`;
  const keys = body && typeof body === 'object' ? Object.keys(body).join(', ') : typeof body;
  return `${endpoint}: no account in the answer (${keys})`;
}

/**
 * One login, or null with the reason when that index isn't signed in.
 * Only `account_menu` decides: `accounts_list` answers even for an expired
 * index (with another login's channels), which once made a dead login look
 * like the active one.
 */
async function readLogin(authUser: string): Promise<{ account: StoredAccount | null; why: string | null }> {
  const identity = { authUser, pageId: null };
  let header: Json | undefined;
  try {
    const menu = await musicApi('account/account_menu', identity);
    header = renderers(menu, 'activeAccountHeaderRenderer')[0];
    if (!header) return { account: null, why: describeEmpty('account_menu', menu) };
  } catch (error) {
    return { account: null, why: `account_menu: ${error instanceof Error ? error.message : String(error)}` };
  }

  const name = text(header.accountName) || 'YouTube Music';
  const email = text(header.email) || null;
  const handle = text(header.channelHandle) || null;
  const avatarUrl = photo(header);
  let channels: StoredChannel[] = [];
  try {
    channels = parseChannels(await musicApi('account/accounts_list', identity), authUser);
  } catch {
    // The switcher isn't answered for every account; the login's own channel always exists.
  }
  if (!channels.length) {
    channels = [
      { id: channelId(authUser, null), name, handle: handle ?? email, avatarUrl, brand: false, authUser, pageId: null, selectedOnWeb: true },
    ];
  }
  return { account: { authUser, name, email, avatarUrl, channels }, why: null };
}

/**
 * The login YouTube Music itself is using in this browser: its page's
 * `SESSION_INDEX` (ytcfg). That's the right default rather than index 0,
 * which may be a login that has expired.
 */
async function webSessionIndex(): Promise<string | null> {
  try {
    const response = await signedFetch(`${MUSIC_ORIGIN}/`, { headers: { Accept: 'text/html' } }, { authUser: '0', pageId: null });
    const html = await response.text();
    return /"SESSION_INDEX":"?(\d+)/.exec(html)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function readAccounts(session: string | null): Promise<Accounts> {
  let problem: string | null = null;
  const [results, webIndex] = await Promise.all([
    Promise.all(Array.from({ length: MAX_LOGINS }, (_, i) => readLogin(String(i)))),
    webSessionIndex(),
  ]);
  const list: StoredAccount[] = [];
  const seen = new Set<string>();
  for (const { account } of results) {
    if (!account) continue;
    const key = account.email ?? `${account.name}|${account.channels.map((c) => c.id.split(':')[1]).join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(account);
  }
  if (!list.length) {
    problem = results[Number(webIndex ?? 0)]?.why ?? results[0]?.why ?? 'no signed-in Google account found';
    console.warn(`BitChord: no YouTube account found: ${problem}`);
  }
  return { list, webIndex, problem, session };
}

// ---- State --------------------------------------------------------------------

/** Only installed in the iOS app's isolated world. Never pass the nonce to the page. */
interface PlaybackSession {
  session(): Promise<string | null>;
  confirm(binding: { session: string; channelId: string | null; profileId: string | null }): Promise<boolean>;
}

let playback: PlaybackSession | undefined;
let lastMenuSession: string | undefined;
// Without a stable profile, the explicit choice only authorizes web
// requests in this session. Never persist the session nonce.
let sessionChoice: { session: string; channelId: string } | undefined;

export function setPlaybackSession(hooks: PlaybackSession | undefined): void {
  playback = hooks;
  lastMenuSession = undefined;
  sessionChoice = undefined;
  invalidateAccounts();
}

interface Accounts {
  list: StoredAccount[];
  /** The login YouTube Music's own page uses, the default choice. */
  webIndex: string | null;
  problem: string | null;
  /** Opaque native session that owned the account enumeration, including on cache hits. */
  session: string | null;
}

let cache: (Accounts & { at: number }) | null = null;
let reading: { session: string | null; promise: Promise<Accounts> } | null = null;
let generation = 0;

class SessionChanged extends SignedOutError {
  constructor() {
    super('The YouTube session changed while reading accounts.');
  }
}

async function accounts(refresh: boolean): Promise<Accounts> {
  const started = generation;
  const session = playback ? await playback.session() : null;
  if (started !== generation) throw new SessionChanged();
  if (playback && !session) {
    invalidateAccounts();
    throw new SessionChanged();
  }
  if ((cache && cache.session !== session) || (reading && reading.session !== session)) invalidateAccounts();
  if (!refresh && cache && Date.now() - cache.at < ACCOUNTS_TTL_MS) return cache;
  if (reading) return reading.promise;

  const current = generation;
  const promise = readAccounts(session)
    .then(async (read) => {
      // Cookie notifications are debounced and may not arrive until the app wakes.
      const live = playback ? await playback.session() : null;
      if (current !== generation || session !== live) throw new SessionChanged();
      cache = { ...read, at: Date.now() };
      return cache;
    })
    .finally(() => {
      if (current === generation) reading = null;
    });
  reading = { session, promise };
  return promise;
}

/** Forget pending reads too. Their completions must not restore a signed-out account. */
export function invalidateAccounts(): void {
  generation++;
  cache = null;
  reading = null;
}

export function isSessionCookie(cookie: { name: string; domain: string }): boolean {
  return SESSION_COOKIES.has(cookie.name) && /(^|\.)youtube\.com$/.test(cookie.domain.replace(/^\./, ''));
}

async function chooseChannel({ list, webIndex, session }: Accounts, prefs: Prefs): Promise<StoredChannel | null> {
  const all = list.flatMap((a) => a.channels);
  const selected = all.find((c) => c.id === prefs.selectedChannelId);
  // iOS playback and signed web requests must agree. A missing explicit
  // selection, a recycled slot or a legacy slot without a verified owner
  // requires a new choice before either may use that channel.
  if (playback && prefs.selectedChannelId) {
    if (!selected) return null;
    const profile = await profileId(selected);
    if (profile || prefs.selectedProfileId) return profile === prefs.selectedProfileId ? selected : null;
    return sessionChoice?.session === session && sessionChoice.channelId === selected.id ? selected : null;
  }
  const web = list.find((a) => a.authUser === webIndex) ?? list[0];
  return (
    selected ??
    web?.channels.find((c) => c.selectedOnWeb) ??
    web?.channels[0] ??
    null
  );
}

function publicChannel({ id, name, handle, avatarUrl, brand }: StoredChannel): YtChannel {
  return { id, name, handle, avatarUrl, brand };
}

// The switcher's account||delegated identity is independent of the login
// slot and editable email. Retain both parts for managed channels. Without
// an account identifier, keep persistent records unavailable.
async function profileId(channel: StoredChannel): Promise<string | null> {
  if (channel.profile) return channel.profile;
  const [account, delegated] = channel.dataSyncId?.split('||').map((part) => part.trim()) ?? [];
  if (!account) return null;
  const bytes = new TextEncoder().encode(JSON.stringify(['bitchord:profile', account, delegated || null, channel.pageId]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  channel.profile = [...new Uint8Array(hash)].map((v) => v.toString(16).padStart(2, '0')).join('');
  return channel.profile;
}

export async function authState(refresh = false): Promise<YtAuthState> {
  try {
    return await readAuthState(refresh);
  } catch (error) {
    if (!(error instanceof SessionChanged)) throw error;
    // Re-check sign-in and preferences once, without reusing a stale result.
    return readAuthState(false);
  }
}

async function readAuthState(refresh: boolean): Promise<YtAuthState> {
  const revision = prefsRevision;
  const prefs = await loadPrefs();
  const browserSignedIn = (await signingSecret()) !== null;
  if (revision !== prefsRevision) throw new SessionChanged();
  if (!browserSignedIn || !prefs.connected) {
    return { browserSignedIn, connected: prefs.connected, signedIn: false, accounts: [], active: null, problem: null };
  }
  const read = await accounts(refresh);
  const { list } = read;
  const active = await chooseChannel(read, prefs);
  const profile = active && (await profileId(active));
  if (revision !== prefsRevision) throw new SessionChanged();
  if (playback) {
    if (read !== cache || !read.session) throw new SessionChanged();
    const confirmed = await playback.confirm({
      session: read.session,
      channelId: profile && active ? active.id : null,
      profileId: profile,
    });
    if (read !== cache || revision !== prefsRevision) throw new SessionChanged();
    if (!confirmed) {
      invalidateAccounts();
      throw new SessionChanged();
    }
    lastMenuSession = read.session;
  }
  return {
    browserSignedIn,
    connected: true,
    signedIn: active !== null,
    ...(!active && list.length > 0 && { needsChannelSelection: true }),
    problem: active ? null : read.problem,
    accounts: list.map((a) => ({ ...a, channels: a.channels.map(publicChannel) })),
    active: active && { ...publicChannel(active), authUser: active.authUser, profileId: profile },
  };
}

/** The identity signed requests use right now, or null when they can't be made. */
export async function activeIdentity(expectedProfileId?: string | null): Promise<Identity | null> {
  const revision = prefsRevision;
  const prefs = await loadPrefs();
  if (!prefs.connected || (await signingSecret()) === null) return null;
  const read = await accounts(false);
  const active = await chooseChannel(read, prefs);
  if (!active) return null;
  const identity = { authUser: active.authUser, pageId: active.pageId };
  if (expectedProfileId === undefined) {
    return playback && (revision !== prefsRevision || read !== cache) ? null : identity;
  }
  if (await profileId(active) !== expectedProfileId) return null;
  if (expectedProfileId === null && (!playback || !read.session || read.session !== lastMenuSession)) return null;
  const isCurrent = async () => {
    const session = playback ? await playback.session() : null;
    return revision === prefsRevision && read === cache && session === read.session;
  };
  return await isCurrent() ? { ...identity, isCurrent } : null;
}

export async function selectChannel(id: string): Promise<YtAuthState> {
  const offered = lastMenuSession;
  const read = await accounts(false);
  // A new login can occupy the same slot while the chooser is still open.
  // Refresh the menu without treating the tap as consent to switch owners.
  if (offered && offered !== read.session) return authState();
  const selected = read.list.flatMap((a) => a.channels).find((c) => c.id === id);
  if (!selected) throw new Error(`No channel ${id} in this browser`);
  const profile = playback ? await profileId(selected) : null;
  if (playback && read !== cache) throw new SessionChanged();
  await savePrefs({ selectedChannelId: id, ...(playback && { selectedProfileId: profile }) });
  sessionChoice = read.session && !profile ? { session: read.session, channelId: id } : undefined;
  return authState();
}

export async function setConnected(connected: boolean): Promise<YtAuthState> {
  await savePrefs({ connected });
  return authState(connected);
}
