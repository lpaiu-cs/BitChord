import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { DetectedExtension } from '@bitchord/shared/bridge';
import { getBridge } from '@/extension/bridge';
import { extensionQueryKey } from '@/extension/useExtension';
import { confirmedYtIdentity, ensureYtAuth } from '@/extension/useYtAuth';
import { config } from '@/config';
import { recordShareState, type ShareState } from '@/data/music/deviceHistory';
import { queryClient } from '@/lib/queryClient';
import { currentPlayId, getAudio, getShownPlayhead, onTrackEnded, usePlayer } from '@/state/player';
import { isYouTubeAccessDenied, YouTubeAccessError } from './youtube/access';
import { getSignedInnertube } from './youtube/innertube';
import { trackLog } from './trackLog';

/** Settings › Share Listening Activity: whether plays go to the account's YouTube Music history. On by default, as on the phone. */
export const useHistorySettings = create<{ share: boolean; setShare: (on: boolean) => void }>()(
  persist((set) => ({ share: true, setShare: (share) => set({ share }) }), { name: 'bitchord:history', version: 1 }),
);

/**
 * Best-effort reports for actual listening only. A transport receipt
 * does not prove the video is in watch history. Recently Played checks
 * that separately, on request. The available reports for one play are
 *
 *  - `videostatsPlaybackUrl` when playback begins
 *  - `atrUrl` after the requested interval
 *  - `videostatsWatchtimeUrl` for time heard
 *
 * The URLs come from a signed-in WEB_REMIX /player call, which only includes
 * them when it quotes the current player's signatureTimestamp. The calls and
 * the pings go through the extension, which signs them as the account; the
 * page never sees the cookies. Best effort: nothing here touches playback.
 */

const REPORT_INTERVAL_SEC = 30;
const DEFAULT_ATR_SEC = 5;
const OPEN_ATTEMPTS = 3;
const OPEN_RETRY_MS = 2_000;
const SAMPLE_MS = 5_000;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CPN_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';

interface Tracking {
  playback: string;
  watchtime: string | null;
  atr: string | null;
  atrAfterSec: number;
}

interface Play {
  videoId: string;
  playId?: string;
  refused?: boolean;
  ios?: {
    owner: string;
    start: number;
    last: number;
    at: number;
    elapsed: number;
    opening: boolean;
    moving: boolean;
  };
}

// A refusal applies to this profile for this app session. Do not keep
// contacting a restricted account when the native queue advances.
const declined = new Set<string>();

function permitted(target: Play) {
  if (!useHistorySettings.getState().share || target.refused) return false;
  const ios = target.ios;
  return !ios || (!declined.has(ios.owner) && confirmedYtIdentity() === ios.owner);
}

function outcome(target: Play, state: ShareState) {
  if (!target.ios) return;
  // A late refusal still applies to the profile after a track transition.
  if (state === 'declined') declined.add(target.ios.owner);
  if (target.refused || !useHistorySettings.getState().share) return;
  recordShareState(target.ios.owner, target.videoId, state, target.playId);
}

interface Session extends Play {
  cpn: string;
  tracking: Tracking;
  /** Seconds already reported, and the most a report in flight will cover. */
  reported: number;
  flushingTo: number;
  atrSent: boolean;
  /** The furthest point heard, for the closing report. */
  heard: number;
}

const newCpn = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => CPN_ALPHABET[b & 63]).join('');

function extensionSupportsStats(): boolean {
  const detected = queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey);
  return !!detected?.info.capabilities.includes('yt.stats');
}

type Raw = Record<string, unknown>;
const baseUrl = (tracking: Raw, key: string) => ((tracking[key] as Raw | undefined)?.baseUrl as string | undefined) ?? null;

/** The tracking block for one play; null when YouTube declines to issue one (a verdict, not a failure). */
async function fetchTracking(target: Play): Promise<Tracking | null> {
  const { videoId } = target;
  const yt = await getSignedInnertube();
  if (play !== target || !permitted(target)) return null;
  const signatureTimestamp = yt.session.player?.signature_timestamp;
  if (!signatureTimestamp) throw new Error('no signature timestamp yet');
  const response = await yt.actions.execute('/player', {
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
    playbackContext: {
      contentPlaybackContext: {
        html5Preference: 'HTML5_PREF_WANTS',
        referer: `https://music.youtube.com/watch?v=${videoId}`,
        signatureTimestamp,
      },
    },
    client: 'YTMUSIC',
  });
  const data = response.data as Raw;
  if (isYouTubeAccessDenied(response) || isYouTubeAccessDenied(data)) {
    throw new YouTubeAccessError('YouTube declined history tracking');
  }
  const context = data.responseContext as { mainAppWebResponseContext?: { loggedOut?: boolean } } | undefined;
  if (target.ios && context?.mainAppWebResponseContext?.loggedOut) throw new YouTubeAccessError('Session ended');
  const status = data.playabilityStatus as Raw | undefined;
  if (target.ios && status?.status && status.status !== 'OK') return null;
  const tracking = data.playbackTracking as Raw | undefined;
  const playback = tracking && baseUrl(tracking, 'videostatsPlaybackUrl');
  if (!tracking || !playback) {
    trackLog.w('history: reporting unavailable for this play');
    return null;
  }
  const atrAfter = Number((tracking.atrUrl as Raw | undefined)?.elapsedMediaTimeSeconds);
  return {
    playback,
    watchtime: baseUrl(tracking, 'videostatsWatchtimeUrl'),
    atr: baseUrl(tracking, 'atrUrl'),
    atrAfterSec: Number.isFinite(atrAfter) && atrAfter > 0 ? atrAfter : DEFAULT_ATR_SEC,
  };
}

/** What the web client says about itself on every stats ping (Innertube.pingStats). */
async function statsUrl(base: string, cpn: string, extra: Record<string, string> = {}, bare = false): Promise<string> {
  const url = new URL(base);
  if (!bare) {
    const yt = await getSignedInnertube();
    const { Constants } = await import('youtubei.js/web');
    const client = yt.session.context.client;
    const params: Record<string, string> = {
      ver: '2',
      c: 'WEB_REMIX',
      cver: Constants.CLIENTS.YTMUSIC.VERSION,
      cplayer: 'UNIPLAYER',
      hl: (client.hl ?? 'en').replace('-', '_'),
      cr: client.gl ?? 'US',
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  }
  url.searchParams.set('cpn', cpn);
  for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
  return url.toString();
}

async function ping(target: Play, url: string, final = false): Promise<number | undefined> {
  const bridge = getBridge();
  if (!bridge) throw new Error('no extension');
  const yt = await getSignedInnertube();
  // Another stats request can be refused while this one prepares its URL.
  if (!permitted(target) || (!final && play !== target)) return;
  const visitor = yt.session.context.client.visitorData;
  const response = await bridge.call('yt.fetch', {
    url,
    method: 'GET',
    headers: visitor ? { 'X-Goog-Visitor-Id': visitor } : {},
    auth: true,
    ...(target.ios && { expectedProfileId: target.ios.owner }),
  });
  if (isYouTubeAccessDenied(response)) throw new YouTubeAccessError(`HTTP ${response.status}`);
  // Stats normally return no content. Honor an explicit JSON refusal too.
  if (response.bodyEncoding === 'text' && response.body.trimStart().startsWith('{')) {
    let data: unknown;
    try { data = JSON.parse(response.body); } catch { /* Non-JSON responses use the HTTP status. */ }
    if (isYouTubeAccessDenied(data)) throw new YouTubeAccessError('YouTube declined this history report.');
  }
  if (response.status < 200 || response.status >= 300) throw new Error(`HTTP ${response.status}`);
  return response.status;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Keep the play until it ends, even on refusal, so a timer or resume cannot
// restart reporting. A repeat of the same video gets a new object.
let play: Play | Session | null = null;

function activeSession(): Session | null {
  return play && !play.refused && 'tracking' in play ? play : null;
}

async function open(target: Play): Promise<void> {
  const { videoId } = target;
  const attempts = target.ios ? 1 : OPEN_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (play !== target || !permitted(target)) return;
    try {
      const tracking = await fetchTracking(target);
      if (play !== target || !permitted(target)) return;
      if (!tracking) {
        outcome(target, 'unavailable');
        target.refused = true;
        return;
      }
      const cpn = newCpn();
      const status = await ping(target, await statsUrl(tracking.playback, cpn));
      if (status === undefined) return;
      outcome(target, 'sent');
      // A delivered report can outlive its song. Only the active play may
      // start a session or schedule further network requests.
      if (play !== target || !permitted(target)) return;
      const start = target.ios?.start ?? 0;
      play = { ...target, cpn, tracking, reported: start, flushingTo: start, atrSent: false, heard: target.ios?.last ?? 0 };
      trackLog.i(`history: playback report sent (HTTP ${status})`);
      // The iOS history tab refreshes only when the listener requests it.
      if (target.ios) return;
      // Recently Played on Home reads that history.
      setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['music', 'library', 'recent'] });
        void queryClient.invalidateQueries({ queryKey: ['music', 'youtube-history'] });
      }, 3_000);
      return;
    } catch (error) {
      trackLog.w(`history: playback report failed (attempt ${attempt}/${attempts})`);
      if (target.ios || isYouTubeAccessDenied(error)) {
        outcome(target, isYouTubeAccessDenied(error) ? 'declined' : 'failed');
        target.refused = true;
        return;
      }
      if (attempt < attempts) await sleep(OPEN_RETRY_MS);
    }
  }
}

async function flush(target: Session, seconds: number, final = false, paused = false): Promise<void> {
  if (!permitted(target) || !target.tracking.watchtime) return;
  const start = target.ios?.start ?? 0;
  if (target.ios) {
    if (Math.floor(seconds) <= Math.floor(start)) return;
    // Reserve this range before awaiting I/O. Never replay an uncertain
    // report on pause, a second visibility event, or late completion.
    target.ios.start = seconds;
  }
  // A closing report is worth sending even at a position already covered: it's the final=1 that counts.
  if (!target.ios && !final && seconds <= target.reported) return;
  target.flushingTo = Math.max(target.flushingTo, seconds);
  const s = String(Math.floor(seconds));
  try {
    await ping(
      target,
      await statsUrl(target.tracking.watchtime, target.cpn, {
        st: String(Math.floor(start)),
        et: s,
        cmt: s,
        state: final || paused ? 'paused' : 'playing',
        ...(final && { final: '1' }),
      }),
      final,
    );
    target.reported = Math.max(target.reported, seconds);
  } catch (error) {
    failFollowup(target, error);
    trackLog.w('history: watchtime report failed');
  }
}

function failFollowup(target: Session, error: unknown) {
  const denied = isYouTubeAccessDenied(error);
  if (target.ios) {
    outcome(target, denied ? 'declined' : 'partial');
  }
  if (target.ios || denied) target.refused = true;
}

/** Ends the current play, reporting how far it got. */
function close(): void {
  const closing = activeSession();
  play = null;
  if (closing) void flush(closing, closing.heard, true);
}

// The native player may resume mid-song, change while WebKit sleeps, or
// jump on a seek. Only report continuous progress observed on this device.
function observeIos(videoId: string, playing: boolean, paused: boolean) {
  const head = getShownPlayhead();
  const now = performance.now();
  const moving = playing && !!head && !head.paused && Number.isFinite(head.sec) && head.sec >= 0;
  if (!play) {
    // Bind the profile when playback starts, even if the engine has not
    // exposed its new clock. Start measuring only at the first valid sample.
    if (!playing || !VIDEO_ID.test(videoId)) return;
    const playId = currentPlayId();
    const owner = confirmedYtIdentity();
    if (!owner || owner === 'anonymous' || !extensionSupportsStats() || !useHistorySettings.getState().share) {
      play = { videoId, playId, refused: true };
      return;
    }
    const start = moving ? head.sec : 0;
    play = { videoId, playId, ios: { owner, start, last: start, elapsed: 0, at: now, moving, opening: false } };
    if (declined.has(owner)) {
      const held = play;
      // Let the history subscriber finish recording this start first.
      queueMicrotask(() => {
        outcome(held, 'declined');
        held.refused = true;
      });
    }
    return;
  }
  const ios = play.ios;
  if (!ios || !permitted(play)) {
    play.refused = true;
    return;
  }
  const session = activeSession();
  if (!head || !Number.isFinite(head.sec) || head.sec < 0) {
    ios.moving = false;
    return;
  }
  const delta = head.sec - ios.last;
  const wall = (now - ios.at) / 1000;
  if (!ios.moving || delta < 0 || delta > wall + 0.75 || wall > 2 * SAMPLE_MS / 1000) {
    ios.start = head.sec;
  } else {
    ios.elapsed += delta;
  }
  ios.last = head.sec;
  ios.at = now;
  ios.moving = moving;
  if (!session) {
    // A loaded item or restored queue is not a listen. No retry timer,
    // replay of old rows or fallback client if this one fails.
    if (moving && ios.elapsed >= 1 && !ios.opening) {
      ios.opening = true;
      void open(play);
    }
    return;
  }
  session.heard = ios.last;
  if (moving) sendAtr(session, ios.elapsed);
  if (paused || ios.last - ios.start >= REPORT_INTERVAL_SEC) void flush(session, ios.last, false, paused);
}

function sample(): void {
  const { nowPlaying, status } = usePlayer.getState();
  const videoId = nowPlaying?.videoId ?? null;
  if (play && (play.videoId !== videoId || (config.ios && play.playId !== currentPlayId()))) close();
  if (!videoId || play?.refused) return;
  if (config.ios) return observeIos(videoId, status === 'playing', status === 'paused');
  const session = activeSession();
  if (status === 'paused') {
    if (session && session.videoId === videoId) {
      const audio = getAudio();
      if (audio) session.heard = Math.max(session.heard, audio.currentTime);
      void flush(session, session.heard);
    }
    return;
  }
  if (status !== 'playing') return;

  if (!session) {
    if (play || !VIDEO_ID.test(videoId)) return;
    if (!useHistorySettings.getState().share || !extensionSupportsStats()) return;
    const target: Play = { videoId };
    play = target;
    void ensureYtAuth()
      .then((auth) => (auth.signedIn ? open(target) : undefined))
      .catch((error: unknown) => {
        if (isYouTubeAccessDenied(error)) target.refused = true;
      })
      .finally(() => {
        if (play === target && !target.refused) play = null;
      });
    return;
  }

  const audio = getAudio();
  if (!audio) return;
  const position = audio.currentTime;
  session.heard = Math.max(session.heard, position);
  sendAtr(session, position);
  if (position - Math.max(session.reported, session.flushingTo) >= REPORT_INTERVAL_SEC) void flush(session, position);
}

function sendAtr(session: Session, elapsed: number) {
  if (!session.atrSent && elapsed >= session.tracking.atrAfterSec && session.tracking.atr) {
    session.atrSent = true;
    // Its base URL already carries ver, c and cver; it goes as it is, with the nonce.
    void statsUrl(session.tracking.atr, session.cpn, {}, true)
      .then((url) => ping(session, url))
      .catch((error: unknown) => {
        failFollowup(session, error);
        trackLog.w('history: confirmation failed');
      });
  }
}

/** Runs for the app's lifetime (AppShell). */
export function startHistoryReporting(): () => void {
  const offPlayer = usePlayer.subscribe((state, before) => {
    if (state.nowPlaying?.videoId !== before.nowPlaying?.videoId || state.status !== before.status) sample();
  });
  // Switched off mid-play: this play stops being reported, as if it had never been shared.
  const offSettings = useHistorySettings.subscribe((state) => {
    if (!state.share && play) {
      if (play.ios) play.refused = true;
      else play = null;
    }
  });
  // Played to the end: closed here, as the phone's track transition closes it. A repeat-one
  // loop keeps the same video, so it is only a new play this way, and the queue's last song
  // gets its closing report instead of reading as abandoned at the last 30 s sample.
  const onUnload = () => {
    const session = activeSession();
    const audio = getAudio();
    if (session?.ios) observeIos(session.videoId, false, false);
    else if (session && audio) session.heard = Math.max(session.heard, audio.currentTime);
    close();
  };
  const offEnded = onTrackEnded(onUnload);
  const timer = setInterval(sample, SAMPLE_MS);
  const onHide = () => {
    if (config.ios) sample();
    const session = activeSession();
    if (document.visibilityState === 'hidden' && session) void flush(session, session.heard);
  };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('beforeunload', onUnload);
  return () => {
    offPlayer();
    offSettings();
    offEnded();
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('beforeunload', onUnload);
    close();
  };
}
