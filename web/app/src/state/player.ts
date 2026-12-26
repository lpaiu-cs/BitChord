import type { DetectedExtension } from '@bitchord/shared/bridge';
import { create } from 'zustand';
import { config } from '@/config';
import type { Paged } from '@/data/music/api';
import type { Track } from '@/data/music/types';
import { toast } from './toast';
import { extensionQueryKey } from '@/extension/useExtension';
import { artworkAtPixels } from '@/lib/artwork';
import { isYouTubeAccessDenied } from '@/playback/youtube/access';
import { audioBridge } from '@/playback/youtube/nativeAudio';
import { isNativePlayable, nativeQueue, reconcileQueue, restoreRow, type NativeSelection } from '@/playback/youtube/nativeQueue';
import { holdAcrossGaps, playbackDuration } from '@/lib/iosApp';
import { queryClient } from '@/lib/queryClient';
import { extendStation } from '@/playback/queue/builder';
import {
  appendPlaylistTracks,
  applyJump,
  asEntry,
  BACK_RESTARTS_AFTER_SEC,
  buildContextQueue,
  buildOneOffQueue,
  moveUpcomingToFront,
  playSingleKeepingQueue,
  upcomingUserQueue,
  playedUserQueueIndices,
  sectionedOrder,
  shuffledStartingOrder,
  shuffledUpcomingOrder,
  upcomingUserQueueIndices,
  userQueueInsertionIndex,
  type QueueEntry,
  type QueueSource,
} from '@/playback/queue/timeline';
import { summary } from '@/addons/format';
import type { ResolvedAddonStream } from '@/addons/resolve';
import { equalPowerCrossfade } from '@/playback/equalPowerFade';
import { trackLog } from '@/playback/trackLog';
import type { LoadedTrack, SourceMergeResult, StreamStats, TrackMeta, YouTubeEngine } from '@/playback/youtube/engine';
import type { AutomixGraph, AutoDJSnapshot } from '@/playback/automix';

export interface NowPlaying {
  videoId: string;
  /** Original videoIds before Prefer Music Only / Convert to Audio/Video swapped the entry's cut. */
  aliasVideoIds?: string[];
  title: string;
  artist: string;
  /** Largest available; size it for display with sizedArtwork(). */
  artworkUrl: string | null;
  durationSec: number;
  /** "251 opus 140kbps via VISIONOS", once known; for the debug panel. */
  streamInfo: string | null;
  /** The audio stream field by field, once known; for stats for nerds. */
  stream: (StreamStats & { client: string }) | null;
  /** Human format summary returned by the engine (e.g. "FLAC 24-bit / 96kHz"). */
  format?: string | null;
  /** Source loudness metadata from YouTube player_config, in dB. */
  loudnessDb?: number | null;
}

export interface AudioPipelineRuntime {
  webAudioActive: boolean;
  audioContextState: AudioContextState | null;
  outputSampleRateHz: number | null;
  baseLatencyMs: number | null;
  outputLatencyMs: number | null;
  sinkId: string | null;
  bufferedAheadSec: number | null;
  playbackRate: number | null;
  deckGain: number;
}

export type PlayerStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'error';
export type RepeatMode = 'off' | 'all' | 'one';

/** Crossfade lengths offered, in seconds; 0 is off. */
export const CROSSFADE_CHOICES = [0, 3, 6, 9, 12] as const;

interface Settings {
  shuffle: boolean;
  repeat: RepeatMode;
  /** Keep playing similar music (YouTube Music radio) when the queue runs out. */
  autoplay: boolean;
  volume: number;
  muted: boolean;
  crossfadeSec: number;
  /** AutoMix: beat-matched, phrase-aligned DJ blends between tracks (playback/automix). Overrides crossfadeSec. */
  automix: boolean;
  /** AutoMix's blend length, in bars: a maximum, shortened for weak beat grids. */
  automixBars: number;
  /** Stats for nerds: the stream's codec, bitrate and sample rate, and what Automix is doing, under the artist. */
  showNerdStats: boolean;
  /** Play a music video as its catalogue song (the phone's "Prefer music-only version"). */
  preferMusicOnly: boolean;
}

interface PlayerState extends Settings {
  /** The whole timeline: what played, what plays, what's next (playback/queue/timeline.ts). */
  queue: QueueEntry[];
  /** A playlist can have more songs even with no loaded entries after this one. */
  playlistPage: { status: 'loading' } | { status: 'error'; retry: () => void } | null;
  /** The playing entry in [queue]; -1 when nothing is loaded. */
  index: number;
  nowPlaying: NowPlaying | null;
  status: PlayerStatus;
  error: string | null;
  /** Bumped when the front element changes or a paused seek needs a refresh. */
  deck: number;
  /** Monotonic counters bumped by previous()/next() so UI skip icons animate on keyboard/thumbar skips too. */
  prevPulse: number;
  nextPulse: number;
  /** AutoMix's loop, while it runs: what it plans and when. */
  automixState: AutoDJSnapshot | null;
  /** A loop mix is playing from its decks: read the position from getPlayhead(), not the element. */
  mixing: boolean;

  /** Plays [tracks] as the context (an album, a playlist), from [startIndex]. */
  playTracks: (tracks: Track[], startIndex: number, source: QueueSource, more?: Paged<Track[]>['next']) => void;
  /** Plays one song on its own (search, home); AutoPlay carries on after it. */
  playTrack: (track: Track, source: QueueSource) => void;
  /**
   * "Start radio": the song's station (YouTube Music's RDAMVM mix). A song
   * already playing keeps playing and its station replaces what's after it.
   */
  startRadio: (track: Track) => Promise<void>;
  /** Plays a bare video id (the Debug page). */
  playVideo: (videoId: string, hint?: Partial<Omit<NowPlaying, 'videoId'>>) => Promise<void>;
  playNext: (tracks: Track[], source?: QueueSource | null) => void;
  addToQueue: (tracks: Track[], source?: QueueSource | null) => void;
  /** Tapping a row in Up Next (QueueTimeline.computeJumpOrder). */
  jumpTo: (index: number) => void;
  moveToNext: (index: number) => void;
  removeAt: (index: number) => void;
  /** Move an upcoming entry to a drop line or by one place from the menu. */
  move: (entryId: string, target: { before: string } | { after: string } | { offset: -1 | 1 }) => void;
  /** "Clear": the upcoming hand-queued tracks. The album or playlist and AutoPlay stay. */
  clearUpNext: () => void;
  next: () => void;
  previous: () => void;
  togglePlay: () => void;
  seek: (seconds: number) => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  setAutoplay: (on: boolean) => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  setCrossfade: (seconds: number) => void;
  setAutomix: (on: boolean) => void;
  setAutomixBars: (bars: number) => void;
  setShowNerdStats: (on: boolean) => void;
  setPreferMusicOnly: (on: boolean) => void;
}

// ---- Settings, kept across visits ---------------------------------------------------

const SETTINGS_KEY = 'bitchord:player';
/** The iOS app: how far past YouTube's length for a track it may play before it counts as ended. */
const OVERRUN_SEC = 5;
const DEFAULT_SETTINGS: Settings = {
  shuffle: false,
  repeat: 'off',
  autoplay: true,
  volume: 1,
  muted: false,
  crossfadeSec: 0,
  automix: false,
  automixBars: 16,
  showNerdStats: false,
  preferMusicOnly: false,
};

function loadSettings(): Settings {
  try {
    const settings = { ...DEFAULT_SETTINGS, ...(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Partial<Settings>) };
    // iOS keeps every media element at full volume, and Web Audio hears
    // nothing from the iOS app's plain cross-origin files: neither a
    // crossfade nor Automix can sound right there.
    return config.ios ? { ...settings, crossfadeSec: 0, automix: false } : settings;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function saveSettings(state: Settings) {
  const { shuffle, repeat, autoplay, volume, muted, crossfadeSec, automix, automixBars, showNerdStats, preferMusicOnly } = state;
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({ shuffle, repeat, autoplay, volume, muted, crossfadeSec, automix, automixBars, showNerdStats, preferMusicOnly }),
  );
}

// ---- Decks: two engines, so a crossfade can play the next track under this one ------------

interface Deck {
  engine: YouTubeEngine;
  audio: HTMLAudioElement;
  /** Swift advanced without another page load. Wait for actual audio to log it. */
  nativeStart?: boolean;
  /** While Swift selects a prepared song, later Music Only taps need its new queue position. */
  musicNext?: { entryId: string; route?: number; extra: number };
  /** End the iOS background hold when the listener explicitly pauses. */
  releaseHold?: () => void;
  /** The crossfade's share of the volume, 0–1. */
  gain: number;
  /**
   * The track its element was last given (applyTrack), with the length
   * YouTube gave for it. While a switch is under way the element plays on
   * with this one, though the player already shows the next.
   */
  holds: { videoId: string; durationSec: number } | null;
}

let decks: Deck[] | null = null;
let decksPromise: Promise<Deck[]> | null = null;
let active = 0;
/**
 * Position in seconds for a track restored on startup before the audio deck is
 * loaded. Cleared once `startAt` or `prefetchRestoredTrack` finishes loading.
 */
let restoredPositionSec: number | null = null;
/** Background prefetch state for a restored/synced track before the user clicks Play. */
let prefetching: { token: number; videoId: string; startPlay: boolean; seekToSec: number | null } | null = null;
let prefetchedVideoId: string | null = null;
let applyingPrefetch = false;

export function isApplyingPrefetch(): boolean {
  return applyingPrefetch;
}

/** The audio element in front, if playback has started at least once. */
export function getAudio(): HTMLAudioElement | null {
  return decks?.[active]?.audio ?? null;
}

/**
 * "Upgrade quality" for the song in front: its addons asked again now (engine.upgradeNow).
 * Null when it isn't on YouTube's own copy, or a look is already running.
 */
export function upgradeQuality(): Promise<boolean | null> {
  return decks?.[active]?.engine.upgradeNow() ?? Promise.resolve(null);
}

/** "Revert to original": the song in front, from an addon back to YouTube's own upload. */
export function revertToOriginal(): boolean {
  return decks?.[active]?.engine.revertToOriginal() ?? false;
}

/**
 * Where the song in front is, in seconds, and whether it's moving. Its
 * element, except while a loop mix plays it from a deck: then the mix's own
 * beat clock, which loops and follows the tempo ramp (the element is paused
 * underneath). The lyrics and the seek bars read this.
 */
export function getPlayhead(): { sec: number; paused: boolean } | null {
  const audio = getAudio();
  const { mixing, nowPlaying, status } = usePlayer.getState();
  if (preparing) return { sec: preparing.position, paused: preparing.cancel.signal.aborted || status === 'paused' };
  if (config.ios && status === 'error' && restoredPositionSec !== null) return { sec: restoredPositionSec, paused: true };
  if (mixing && graph && nowPlaying) {
    const sec = graph.dj.mixPlayhead(nowPlaying.videoId);
    if (sec !== null) return { sec, paused: false };
  }
  if (audio && (!prefetching || prefetching.startPlay)) return { sec: audio.currentTime, paused: audio.paused };
  if (nowPlaying && restoredPositionSec !== null) return { sec: restoredPositionSec, paused: true };
  return null;
}

/**
 * The playhead of the track the player shows, or null while the element in
 * front still holds another one (a switch or a load under way), whose time
 * would be read as this one's.
 */
export function getShownPlayhead(): { sec: number; paused: boolean } | null {
  if (preparing) return getPlayhead();
  const deck = decks?.[active];
  if (deck && (deck.engine.isLoading || deck.holds?.videoId !== usePlayer.getState().nowPlaying?.videoId)) return null;
  return getPlayhead();
}

/** Live runtime snapshot of the active Web Audio / HTMLAudioElement graph for the Audio Pipeline dialog. */
export function getAudioPipelineRuntime(): AudioPipelineRuntime {
  const deck = decks?.[active] ?? null;
  const audio = deck?.audio ?? null;
  const ctx = graph?.ctx ?? null;

  let bufferedAheadSec: number | null = null;
  if (audio && audio.buffered.length > 0) {
    const t = audio.currentTime;
    for (let i = 0; i < audio.buffered.length; i++) {
      const start = audio.buffered.start(i);
      const end = audio.buffered.end(i);
      if (t >= start - 0.1 && t <= end) {
        bufferedAheadSec = Math.max(0, end - t);
        break;
      }
    }
  }

  const sinkFromCtx = ctx && 'sinkId' in ctx && typeof (ctx as AudioContext & { sinkId?: unknown }).sinkId === 'string'
    ? ((ctx as AudioContext & { sinkId: string }).sinkId || 'default')
    : null;
  const sinkFromAudio = audio && 'sinkId' in audio && typeof (audio as HTMLAudioElement & { sinkId?: unknown }).sinkId === 'string'
    ? ((audio as HTMLAudioElement & { sinkId: string }).sinkId || 'default')
    : null;

  const baseLatencySec = ctx?.baseLatency;
  const outputLatencySec = ctx && 'outputLatency' in ctx ? (ctx as AudioContext & { outputLatency?: number }).outputLatency : undefined;

  return {
    webAudioActive: ctx !== null,
    audioContextState: ctx?.state ?? null,
    outputSampleRateHz: ctx?.sampleRate ?? null,
    baseLatencyMs: typeof baseLatencySec === 'number' && Number.isFinite(baseLatencySec) && baseLatencySec > 0 ? Math.round(baseLatencySec * 1000) : null,
    outputLatencyMs: typeof outputLatencySec === 'number' && Number.isFinite(outputLatencySec) && outputLatencySec > 0 ? Math.round(outputLatencySec * 1000) : null,
    sinkId: sinkFromCtx ?? sinkFromAudio,
    bufferedAheadSec: bufferedAheadSec !== null ? Math.round(bufferedAheadSec * 10) / 10 : null,
    playbackRate: audio && Number.isFinite(audio.playbackRate) ? audio.playbackRate : null,
    deckGain: deck?.gain ?? 1,
  };
}

/** The running Automix blend's beat (phase 0 on the beat), for the seek bar's pulse; null between blends. */
export function getMixBeat(): { phase: number | null } | null {
  return graph?.dj.mixBeat() ?? null;
}

function getDecks(): Promise<Deck[]> {
  decksPromise ??= (async () => {
    // The iOS shell may already have imported the bundled engine at idle.
    // The audio elements themselves are only created on first use.
    const { YouTubeEngine } = await import('@/playback/youtube/engine');
    decks = [0, 1].map((n) => {
      const audio = new Audio();
      audio.preload = 'auto';
      // Media from another origin is silent inside an AudioContext unless it
      // is fetched with CORS (prompt §6, the Web Audio caveat). The iOS app
      // plays googlevideo files on the element itself, which answer only
      // requests that carry no Origin; it has no Automix to feed.
      if (!config.ios) audio.crossOrigin = 'anonymous';
      const engine = new YouTubeEngine(audio);
      const deck: Deck = { engine, audio, gain: 1, holds: null };
      if (!engine.native) {
        deck.releaseHold = holdAcrossGaps(audio, { inFront: () => decks?.[active] === deck, knownSec: () => deck.holds?.durationSec ?? 0 });
      }
      if (engine.native?.ownsQueue) {
        engine.native.onRadioDenied = (revision) => {
          if (decks?.[active] === deck && revision === radioSession.revision) radioSession.denied = true;
        };
        engine.native.onRestart = () => {
          if (decks?.[active] !== deck) return;
          deck.musicNext = undefined;
          selectionVersion++;
        };
        engine.native.onQueueUpdate = (item) => {
          if (decks?.[active] !== deck) return;
          const { queue, index } = usePlayer.getState();
          if (queue[index]?.entryId !== item.entryId) return;
          const next = reconcileQueue(queue, itemWithAllowedRadio(item));
          if (next.queue !== queue) usePlayer.setState(next);
        };
      }
      engine.onNativeTransition = (item) => {
        if (decks?.[active] !== deck) return;
        if (item.reason === 'ended' || item.reason === 'repeat') endedListeners.forEach((listener) => listener());
        ++loadToken;
        cancelCrossfade();
        const before = usePlayer.getState().queue;
        selectNativeItem(deck, itemWithAllowedRadio(item));
        // A queue edit posted just after Next can reach Swift on the old
        // sequence. Republish it now, unless the queue subscription just did.
        if (before === usePlayer.getState().queue) engine.publishNativeQueue(currentNativeQueue);
        drainMusicNext(deck, item);
        intent();
      };
      engine.onFatal = (videoId, message, _permanent, resumeAt) => {
        if (decks?.[active] !== deck) return;
        if (usePlayer.getState().nowPlaying?.videoId !== videoId) return;
        if (config.ios && resumeAt !== undefined) restoredPositionSec = resumeAt;
        trackLog.e(`stopped: ${message}`, videoId);
        usePlayer.setState({ status: 'error', error: message });
      };
      engine.onRecovered = (track) => {
        if (decks?.[active] !== deck) return;
        // Keep YouTube Music's title and artist: without the queue's track the
        // video's own ("Doja Cat - Woman" by "dojacatVEVO") would replace them.
        const { queue, index } = usePlayer.getState();
        const entry = queue[index];
        applyTrack(track, entry?.track.videoId === track.videoId ? entry.track : undefined);
      };
      engine.onMergeSource = (videoId, meta, stream) => swapSourceUpgrade(deck, videoId, meta, stream);
      bindElement(deck, n);
      return deck;
    });
    applyVolumes();
    // For browser-driven tests: the elements aren't in the DOM.
    if (import.meta.env.DEV) Object.defineProperty(window, '__bcAudio', { get: getAudio, configurable: true });
    return decks;
  })();
  return decksPromise;
}

// ---- Sleep timer (playback/sleepTimer.ts drives these) -------------------------------

/** The sleep timer's fade, 0–1, on top of the volume. */
let sleepGain = 1;
/** "After this song": called as the song ends, which then stops instead of moving on. */
let stopAfterTrack: (() => void) | null = null;

export function setSleepGain(gain: number): void {
  const next = Math.min(1, Math.max(0, gain));
  if (Math.abs(next - sleepGain) < 0.002) return;
  sleepGain = next;
  applyVolumes();
}

export function setStopAfterTrack(callback: (() => void) | null): void {
  stopAfterTrack = callback;
}

/** The sleep timer running out: playback pauses where it is. */
export function pauseForSleep(): void {
  const { status } = usePlayer.getState();
  const audio = getAudio();
  if (graph?.dj.loopMixing) cancelCrossfade();
  if (prefetching) prefetching.startPlay = false;
  pauseGeneration++;
  if (config.ios) {
    preparing?.cancel.abort();
    if (audio && !audio.paused) audio.pause();
    if (status !== 'idle' && status !== 'error') usePlayer.setState({ status: 'paused' });
    return;
  }
  if (status === 'playing' || status === 'buffering' || (audio && !audio.paused)) usePlayer.getState().togglePlay();
  else if (status === 'loading') usePlayer.setState({ status: 'paused' });
}

function applyVolumes() {
  const { volume, muted } = usePlayer.getState();
  const level = (muted ? 0 : Math.min(1, Math.max(0, volume))) * sleepGain;
  if (graph) {
    // Routed through Web Audio: the elements stay at 1 and the graph carries volume and the fade.
    const now = graph.ctx.currentTime;
    graph.master.gain.setTargetAtTime(level, now, 0.015);
    (decks ?? []).forEach((deck, n) => {
      deck.audio.volume = 1;
      graph!.decks[n]!.fader.gain.setTargetAtTime(deck.gain, now, 0.015);
    });
    return;
  }
  for (const deck of decks ?? []) deck.audio.volume = level * deck.gain;
}

// ---- AutoMix (playback/automix): the two decks routed through Web Audio, mixed like a DJ ----

let graph: AutomixGraph | null = null;
let graphPromise: Promise<AutomixGraph | null> | null = null;
/** The track AutoMix loaded on the back deck, for the handoff. */
let mixLoaded: { videoId: string; track: LoadedTrack } | null = null;
/**
 * A loop mix is running: the decks carry the sound and both elements are
 * paused or started by the mix, so their pause, waiting and ended events
 * aren't the user's and mustn't move the player.
 */
let holding = false;

/** Builds the Web Audio graph and the mix loop over the decks, once. */
function ensureAutomix(): Promise<AutomixGraph | null> {
  const all = decks;
  if (!all) return Promise.resolve(null);
  graphPromise ??= import('@/playback/automix').then(({ createAutomixGraph, analyzer }) => {
    const built = createAutomixGraph(
      all.map((d) => d.audio),
      (routed) => ({
        front: () => routed[active]!,
        back: () => routed[1 - active]!,
        current: () => {
          // A party doesn't mix: every member would blend on their own clock (the phone stops too).
          if (partyHooks?.inParty()) return null;
          const { queue, index, status } = usePlayer.getState();
          const entry = queue[index];
          return entry && status === 'playing' ? queued(entry) : null;
        },
        next: () => {
          // The sleep timer stops at this song's end: nothing to blend into.
          if (stopAfterTrack) return null;
          const plan = planNext(true);
          if (plan?.kind !== 'index') return null;
          const entry = plan.queue[plan.index]!;
          // Prefer Music Only: a blend plans against the song, never the video.
          if (musicOnlyActive() && !musicOnlyAnswered.has(entry.track.videoId)) {
            void convertMusicOnly(plan.index);
            return null;
          }
          return queued(entry);
        },
        loadBack: async (videoId) => {
          const back = all[1 - active]!;
          back.gain = 1;
          applyVolumes();
          const entry = usePlayer.getState().queue.find((e) => e.track.videoId === videoId);
          try {
            const track = await back.engine.load(videoId, { autoplay: false, meta: entry ? metaOf(entry.track) : null, inParty: inParty() });
            mixLoaded = { videoId, track };
            return true;
          } catch (error) {
            if (!(error instanceof Error && error.name === 'SupersededError')) {
              trackLog.w(`automix couldn't load the next track: ${String(error)}`, videoId);
            }
            return false;
          }
        },
        handoff: automixHandoff,
        sungSpans,
        hold: (on) => {
          holding = on;
          usePlayer.setState(on ? { status: 'playing', mixing: true } : { mixing: false });
        },
        finished: () => {
          void all[1 - active]!.engine.stop().catch(() => {});
        },
      }),
      (snap) => usePlayer.setState({ automixState: snap }),
    );
    graph = built;
    applyVolumes();
    if (import.meta.env.DEV) Object.assign(window, { __bcAutomix: built, __bcAnalyzer: analyzer });
    return built;
  });
  return graphPromise;
}

function queued(entry: QueueEntry) {
  return { videoId: entry.track.videoId, title: entry.track.title, artist: artistNames(entry.track) };
}

/** How long the loop mix waits for a song's lyrics before planning from the vocal mask alone. */
const LYRICS_WAIT_MS = 8000;

/**
 * Where a queued song is sung, from its synced lyrics (the same lookup, and
 * cache, as the lyrics panel). Null when it has no synced lyrics or they
 * don't arrive in time; the loop mix then falls back on the vocal mask.
 */
async function sungSpans(videoId: string) {
  const { queue } = usePlayer.getState();
  const track = queue.find((e) => e.track.videoId === videoId)?.track;
  if (!track) return null;
  const [{ lookupLyrics }, { endMs, hasKnownEnd, isGap }, { sungSpansFromLines }] = await Promise.all([
    import('@/lyrics/repository'),
    import('@/lyrics/model'),
    import('@/playback/automix'),
  ]);
  const found = await Promise.race([
    lookupLyrics({
      videoId,
      title: track.title,
      artist: artistNames(track),
      durationMs: Math.round((track.durationSec ?? 0) * 1000),
      album: track.album?.name ?? null,
    }).catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), LYRICS_WAIT_MS)),
  ]);
  if (!found?.synced) return null;
  return sungSpansFromLines(
    found.lines.map((l) => ({ timeMs: l.timeMs, endMs: hasKnownEnd(l) ? endMs(l) : null, blank: isGap(l) })),
  );
}

/** The blend's midpoint: the incoming track is the one playing now, as far as everything else knows. */
function automixHandoff() {
  if (!decks) return;
  const loaded = mixLoaded;
  mixLoaded = null;
  const plan = planNext(true);
  const entry = plan?.kind === 'index' ? plan.queue[plan.index] : undefined;
  if (!plan || plan.kind !== 'index' || !entry || !loaded || entry.track.videoId !== loaded.videoId) {
    trackLog.w('automix handoff found the queue moved; playing on', loaded?.videoId ?? null);
    graph?.dj.cancel();
    return;
  }
  active = 1 - active;
  usePlayer.setState((s) => ({ queue: plan.queue, index: plan.index, deck: s.deck + 1, status: 'playing' }));
  applyTrack(loaded.track, entry.track);
  afterTrackStarted();
  intent();
}

/** Starts or stops the mix loop to match the setting; the first start builds the graph. */
function syncAutomix() {
  if (!usePlayer.getState().automix) {
    graph?.dj.stop();
    return;
  }
  void ensureAutomix().then((g) => {
    const { automix, automixBars } = usePlayer.getState();
    if (!g || !automix) return;
    void g.ctx.resume();
    g.dj.transitionBars = automixBars;
    g.dj.start();
  });
}

function extensionReady(): boolean {
  const detected = queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey);
  return !!detected?.info.capabilities.includes('yt');
}

// AppShell already checks the built-in bridge. Join its result instead of
// issuing a second detection or asking iPhone listeners to install an extension.
function waitForIosBridge(signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = () => {
      unsubscribe();
      clearTimeout(timeout);
      signal.removeEventListener('abort', finish);
      resolve(!signal.aborted && extensionReady());
    };
    const timeout = setTimeout(finish, 4500);
    const unsubscribe = queryClient.getQueryCache().subscribe(() => {
      if (extensionReady()) finish();
    });
    signal.addEventListener('abort', finish);
    if (signal.aborted || extensionReady()) finish();
  });
}

const artistNames = (track: Track) => track.artists.map((a) => a.name).join(', ');

/** What the engine needs to find a queued track on an addon. */
function metaOf(track: Track): TrackMeta {
  return {
    title: track.title,
    artist: artistNames(track),
    album: track.album?.name ?? null,
    durationSec: track.durationSec,
    artworkUrl: track.thumbnail,
  };
}

function hintOf(track: Track, aliasVideoIds?: string[]): NowPlaying {
  return {
    videoId: track.videoId,
    aliasVideoIds,
    title: track.title,
    artist: artistNames(track),
    artworkUrl: track.thumbnail,
    durationSec: track.durationSec ?? 0,
    streamInfo: null,
    stream: null,
    format: null,
    loudnessDb: null,
  };
}

// ---- Prefer Music Only --------------------------------------------------------------
//
// The phone's MusicOnlyPlayback: a music video plays as its catalogue song, and
// never starts as the video first. A row's watch-queue entry pairs the two cuts,
// so the song is one lookup away. The playing row and the next one are converted
// ahead of time, which lets crossfade and Automix plan against the song.

/** How long a row waits for its audio version before playing the video's own audio. */
const MUSIC_ONLY_TIMEOUT_MS = 15_000;
// A catalogue match is optional. Never leave a deliberate tap silent for
// the entire speculative lookup window when Swift can already play the row.
const IOS_MUSIC_ONLY_TAP_MS = 2_500;

/** Videos already answered, so a crossfade waits for the answer instead of starting the video. */
const musicOnlyAnswered = new Set<string>();
// A declined match belongs to this selection. Never cache it as a missing song.
let musicOnlyDenied = new Set<string>();
const musicOnlyPending = new Map<string, Promise<void>>();

/** Off in a party, where everyone hears the one cut. */
function musicOnlyActive(): boolean {
  return usePlayer.getState().preferMusicOnly && !partyHooks?.inParty();
}

/** The catalogue cut of [videoId], through the same cached lookup the player menu uses. */
async function musicOnlyCut(videoId: string, tap: boolean): Promise<Track | null | undefined> {
  const native = config.ios && audioBridge()?.nativeQueue;
  const denied = musicOnlyDenied;
  if (denied.has(videoId)) return;
  const timeout = tap && native ? IOS_MUSIC_ONLY_TAP_MS : MUSIC_ONLY_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      queryClient.fetchQuery({
        queryKey: ['music', 'audio-version', videoId],
        queryFn: async () => (await import('@/data/music/api')).fetchAudioVersion(videoId),
        staleTime: Infinity,
        retry: 0,
      }).catch((error: unknown) => {
        // The query can finish after the tap timeout. Only its own selection
        // should remember a refusal, even if the same video was tapped again.
        if (!config.ios || !isYouTubeAccessDenied(error)) throw error;
        denied.add(videoId);
        return undefined;
      }),
      new Promise<null | undefined>((resolve) => { timer = setTimeout(() => resolve(native ? undefined : null), timeout); }),
    ]);
  } catch {
    return native ? undefined : null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Replaces queue[at] with its catalogue cut when it is a music video. A lookup
 * that finds nothing settles the row: it plays the video's own audio, without
 * the picture. Coalesced per video id, so a crossfade waiting on the answer
 * does not ask again on every tick.
 */
function convertMusicOnly(at: number): Promise<void> {
  if (!musicOnlyActive()) {
    console.warn('[music-only] inactive (setting off or in party)');
    return Promise.resolve();
  }
  const { queue, index } = usePlayer.getState();
  const entry = queue[at];
  if (!entry) return Promise.resolve();
  if (musicOnlyAnswered.has(entry.track.videoId)) {
    console.warn('[music-only] already answered', entry.track.videoId);
    return Promise.resolve();
  }
  const videoId = entry.track.videoId;
  // React Query shares the lookup by video. Applying its result belongs
  // to a specific row and selection, including duplicate videos.
  const selection = index === at ? loadToken : null;
  const key = JSON.stringify([entry.entryId, videoId, selection]);
  const running = musicOnlyPending.get(key);
  if (running) return running;
  const run = (async () => {
    try {
      const cut = await musicOnlyCut(videoId, selection !== null);
      // A late answer can still warm the next selection. It cannot change
      // this queue entry after the original has been handed to the player.
      if (cut === undefined) return;
      if (!cut || cut.videoId === videoId) {
        musicOnlyAnswered.add(videoId);
        console.warn('[music-only] no audio version for', videoId);
        return;
      }
      if (!musicOnlyActive()) return;
      const current = usePlayer.getState();
      // A move or a removal above the target can shift its index while
      // the lookup is in flight. Follow this occurrence, not another copy.
      const slot = current.queue.findIndex((row) => row.entryId === entry.entryId);
      const now = current.queue[slot];
      if (!now || now.track.videoId !== videoId) return;
      // Swift may already have started this row from the lock screen or
      // at end-of-track. A speculative lookup cannot change its live ID.
      if (current.index === slot && decks?.[active]?.engine.native?.ownsQueue && selection !== loadToken) return;
      const track: Track = {
        ...cut,
        index: now.track.index,
        plays: now.track.plays,
        thumbnail: cut.thumbnail ?? now.track.thumbnail,
      };
      const aliases = [...new Set([...(now.aliasVideoIds ?? []), videoId])];
      musicOnlyAnswered.add(cut.videoId);
      usePlayer.setState({ queue: current.queue.map((e, i) => (i === slot ? { ...now, track, aliasVideoIds: aliases } : e)) });
      console.warn('[music-only] converted', videoId, '->', cut.videoId, cut.title);
      trackLog.i(`music only: '${now.track.title}' plays as its catalogue song`, cut.videoId);
    } finally {
      musicOnlyPending.delete(key);
    }
  })();
  musicOnlyPending.set(key, run);
  return run;
}

/** Match the native queue, which omits unavailable catalogue placeholders. */
function nativeNeighbor(step: 1 | -1): number {
  const { queue, index } = usePlayer.getState();
  let at = index + step;
  while (queue[at] && !isNativePlayable(queue[at]!)) at += step;
  return at;
}

function skipNative(action: 'next' | 'previous', priorRoute?: Promise<number>): boolean {
  const deck = decks?.[active];
  const native = deck?.engine.native;
  if (!deck || !native?.ownsQueue) return false;
  if (musicOnlyActive() && (action === 'next' || (getShownPlayhead()?.sec ?? 0) <= BACK_RESTARTS_AFTER_SEC)) {
    if (action === 'next' && deck.musicNext && deck.musicNext.route === native.outputRevision) {
      deck.musicNext.extra++;
      return true;
    }
    const { queue, repeat } = usePlayer.getState();
    const at = nativeNeighbor(action === 'next' ? 1 : -1);
    const target = queue[at];
    // At a wrap, the normal timeline logic also consumes played user rows.
    if (!target && repeat !== 'off') return false;
    if (target && !musicOnlyAnswered.has(target.track.videoId)) {
      // startAt waits for the shared lookup, then loads only the selected
      // recording in Swift. Ready queue slots still use native skipping.
      void startAt(at, { priorRoute }).then(intent);
      return true;
    }
    if (target && action === 'next') deck.musicNext = { entryId: target.entryId, route: native.outputRevision, extra: 0 };
  }
  if (native.skip(action)) return true;
  deck.musicNext = undefined;
  return false;
}

function drainMusicNext(deck: Deck, item: NativeSelection) {
  const pending = deck.musicNext;
  deck.musicNext = undefined;
  if (!pending?.extra || item.entryId !== pending.entryId || item.paused) return;
  // Finish processing the incoming native event before a catalogue lookup
  // can replace that deck. A pause, unplug or new selection cancels the taps.
  const token = loadToken;
  const selection = selectionVersion;
  queueMicrotask(() => {
    if (token !== loadToken || selection !== selectionVersion || deck.audio.paused ||
        pending.route !== deck.engine.native?.outputRevision) return;
    const route = pending.route === undefined ? undefined : Promise.resolve(pending.route);
    for (let i = 0; i < pending.extra; i++) {
      if (!skipNative('next', route)) void advance(false, true, route).then(intent);
    }
  });
}

/** Converts the row after the playing one, so a crossfade or blend can start the song, not the video. */
function convertNextMusicOnly(): void {
  if (!musicOnlyActive()) return;
  const { index } = usePlayer.getState();
  if (index >= 0) void convertMusicOnly(decks?.[active]?.engine.native?.ownsQueue ? nativeNeighbor(1) : index + 1);
}

// ---- Listen Together's two doors (playback/PartySync.kt) ----------------------------
//
// Every user action reports an intent through [partyHooks]; that is how the
// party hears about it. What the party does to this player goes through
// [partyPlayer] instead, which reports nothing, so a correction can never
// come back around as a control.

export interface PartyHooks {
  /** The user did something to playback, or the queue moved on by itself. */
  onIntent(): void;
  /** True when a resume must wait for the party's scheduled start (partySync starts it). */
  shouldDeferPlay(): boolean;
  /** A listener in a host-locked party: play/pause is theirs alone. True when handled. */
  onLockedTransport(playing: boolean): boolean;
  /** In a party, AutoPlay is the party's: one elected member tops up the shared queue. */
  inParty(): boolean;
}

let partyHooks: PartyHooks | null = null;
export function setPartyHooks(hooks: PartyHooks | null): void {
  partyHooks = hooks;
}
const intent = () => partyHooks?.onIntent();
const inParty = () => !!partyHooks?.inParty();

// ---- Store ------------------------------------------------------------------------

/** Each load gets a number; an answer for an older one is dropped. */
let loadToken = 0;
// Until the engine takes over, a seek or pause belongs to this selection,
// never to the previous audio element.
let preparing: { position: number; cancel: AbortController } | null = null;
let pauseGeneration = 0;
const failedEntries = new Set<string>();
/** Canonical positions of the queue before shuffle, for turning it off again. */
let canonical: Map<string, number> | null = null;

// A cursor belongs to this queue start, even if the same playlist is opened
// again. Single search picks on iOS retain the underlying playlist.
interface PlaylistCursor {
  denied?: boolean;
  source: QueueSource;
  next: NonNullable<Paged<Track[]>['next']>;
  pending?: Promise<void>;
}
let playlistCursor: PlaylistCursor | null = null;

function clearPlaylistCursor() {
  if (!playlistCursor) return;
  playlistCursor = null;
  usePlayer.setState({ playlistPage: null });
}

/** The same transport availability in the compact, full-screen and wide players. */
export function hasNextTrack(s: PlayerState): boolean {
  return s.index + 1 < s.queue.length || s.repeat !== 'off' || (s.index >= 0 && (s.autoplay || !!s.playlistPage));
}

export const usePlayer = create<PlayerState>()((set, get) => ({
  ...loadSettings(),
  queue: [],
  playlistPage: null,
  index: -1,
  nowPlaying: null,
  status: 'idle',
  error: null,
  deck: 0,
  prevPulse: 0,
  nextPulse: 0,
  automixState: null,
  mixing: false,

  playTracks(tracks, startIndex, source, more) {
    if (!tracks.length) return;
    playlistCursor = config.ios && more && !inParty() ? { source, next: more } : null;
    const playlistPage = playlistCursor ? { status: 'loading' as const } : null;
    const { queue, index, shuffle } = get();
    const built = buildContextQueue(queue, index, tracks, startIndex, source);
    if (shuffle) {
      canonical = positions(built.timeline);
      set({ queue: shuffledStartingOrder(built.timeline, built.startIndex), playlistPage });
      void startAt(0);
    } else {
      canonical = null;
      set({ queue: built.timeline, playlistPage });
      void startAt(built.startIndex);
    }
    if (playlistCursor) void loadPlaylistPage(playlistCursor);
    intent();
  },

  playTrack(track, source) {
    const { queue, index } = get();
    const keep = config.ios && !inParty();
    if (!keep) {
      canonical = null;
      clearPlaylistCursor();
    }
    const build = keep ? playSingleKeepingQueue : buildOneOffQueue;
    set({ queue: build(queue, index, track, source) });
    void startAt(0);
    intent();
  },

  async startRadio(track) {
    const source: QueueSource = { title: `${track.title} Radio`, type: 'radio', id: `RDAMVM${track.videoId}` };
    const before = get();
    const alreadyPlaying = before.queue[before.index]?.track.videoId === track.videoId;
    const keep = config.ios && !inParty();
    if (alreadyPlaying) {
      if (!keep) set({ queue: before.queue.slice(0, before.index + 1) });
    } else {
      if (!keep) canonical = null;
      set({ queue: keep ? playSingleKeepingQueue(before.queue, before.index, track, source) : [asEntry(track, 'context', source)] });
      void startAt(0);
    }
    const seedId = get().queue[get().index]?.entryId;
    const session = radioSession;
    intent();
    try {
      const { fetchRadio } = await import('@/data/music/api');
      const { candidates, seedIsVideo } = await fetchRadio(track.videoId);
      const now = get();
      // Moved on while the station loaded: it's no longer wanted.
      const current = now.queue[now.index];
      if (!current || (keep ? current.entryId !== seedId : current.track.videoId !== track.videoId)) return;
      // On iOS commit a replacement only once the station has songs. Retain
      // manual additions made while the radio request was in flight.
      const base = keep ? [...now.queue.slice(0, now.index + 1), ...upcomingUserQueue(now.queue, now.index)] : now.queue;
      const extra = extendStation(
        base.map((e) => e.track),
        candidates,
        RADIO_LENGTH,
        seedIsVideo && !musicOnlyActive(),
      );
      if (keep) {
        if (!extra.length || session !== radioSession) return;
        // A successful explicit station replaces the old radio, even when
        // the current song continues in the same native player.
        radioSession = { denied: false, revision: session.revision + 1 };
        canonical = null;
      }
      selectionVersion++;
      clearPlaylistCursor();
      set({ queue: [...base, ...extra.map((t) => asEntry(t, 'context', source))] });
      exhaustedSeeds.delete(track.videoId);
      trackLog.i(`radio: ${extra.length} tracks from ${track.title}`, track.videoId);
    } catch (error) {
      stopDeniedRadio(session, error);
      trackLog.w(`couldn't load the radio: ${String(error)}`, track.videoId);
      throw error;
    }
  },

  async playVideo(videoId, hint = {}) {
    get().playTrack(
      {
        videoId,
        title: hint.title ?? '',
        artists: hint.artist ? [{ name: hint.artist, id: null }] : [],
        album: null,
        durationSec: hint.durationSec ?? null,
        explicit: false,
        thumbnail: hint.artworkUrl ?? null,
        index: null,
        plays: null,
      },
      { title: 'Debug', type: 'other' },
    );
  },

  playNext(tracks, source = null) {
    insertUser(tracks, source, true);
    intent();
  },

  addToQueue(tracks, source = null) {
    insertUser(tracks, source, false);
    intent();
  },

  jumpTo(target) {
    const { queue, index } = get();
    if (target === index) return;
    if (config.ios && !inParty() && target > index) {
      const next = moveUpcomingToFront(queue, index, target, 'now');
      if (!next) return;
      set({ queue: next });
      void startAt(index + 1);
      intent();
      return;
    }
    const jumped = applyJump(queue, index, target);
    if (!jumped) return;
    set({ queue: jumped.timeline });
    void startAt(jumped.index);
    intent();
  },

  moveToNext(at) {
    const { queue, index } = get();
    const next = moveUpcomingToFront(queue, index, at, 'next');
    if (!next) return;
    set({ queue: next });
    intent();
  },

  removeAt(at) {
    const { queue, index } = get();
    if (at === index || at < 0 || at >= queue.length) return;
    set({ queue: queue.filter((_, i) => i !== at), index: at < index ? index - 1 : index });
    void refillAutoplay();
    intent();
  },

  move(entryId, target) {
    const { queue, index } = get();
    const from = queue.findIndex((e) => e.entryId === entryId);
    if (from <= index) return;
    const next = [...queue];
    const [entry] = next.splice(from, 1);
    let to: number;
    if ('offset' in target) {
      to = from + target.offset;
    } else {
      // Resolve the line after removing the source. A vanished target or
      // a drop on the source itself should leave the original queue alone.
      const anchor = 'before' in target ? target.before : target.after;
      const at = next.findIndex((e) => e.entryId === anchor);
      if (at <= index) return;
      to = 'after' in target ? at + 1 : at;
    }
    if (to <= index || to > next.length || from === to) return;
    next.splice(to, 0, entry!);
    set({ queue: next });
    intent();
  },

  clearUpNext() {
    const { queue, index } = get();
    const drop = new Set(upcomingUserQueueIndices(queue.map((e) => e.tier), index));
    set({ queue: queue.filter((_, i) => !drop.has(i)) });
    intent();
  },

  next() {
    set((s) => ({ nextPulse: s.nextPulse + 1 }));
    if (skipNative('next')) return;
    void advance(false).then(intent);
  },

  previous() {
    set((s) => ({ prevPulse: s.prevPulse + 1 }));
    // Previous can restart this same occurrence without a selection change.
    // Supersede a pending playlist page before Swift acknowledges the seek.
    const deck = decks?.[active];
    if (deck?.engine.native?.ownsQueue) {
      deck.musicNext = undefined;
      selectionVersion++;
    }
    if (skipNative('previous')) return;
    const { index, queue, repeat } = get();
    // On iOS a restored song has a position before it has an audio element.
    const sec = config.ios ? getShownPlayhead()?.sec : getAudio()?.currentTime;
    if ((sec ?? 0) > BACK_RESTARTS_AFTER_SEC) return get().seek(0);
    if (index > 0) void startAt(index - 1);
    else if (repeat === 'all' && queue.length > 1) void startAt(queue.length - 1);
    else return get().seek(0);
    intent();
  },

  togglePlay() {
    // A loop mix holds both elements paused: settle it onto a playing song first.
    if (graph?.dj.loopMixing) cancelCrossfade();
    const audio = getAudio();
    const { nowPlaying, status, index } = get();
    if (!nowPlaying) return;
    if (preparing) {
      if (preparing.cancel.signal.aborted) void startAt(index, { startSec: preparing.position });
      else {
        preparing.cancel.abort();
        set({ status: 'paused' });
      }
      intent();
      return;
    }
    if (config.ios && audio?.ended && (status === 'playing' || status === 'buffering')) {
      // The last song finished and its recommendations are still loading.
      set({ status: 'paused' });
      intent();
      return;
    }
    if (prefetching && prefetching.videoId === nowPlaying.videoId) {
      prefetching.startPlay = !prefetching.startPlay;
      usePlayer.setState({ status: prefetching.startPlay ? 'loading' : 'paused' });
      intent();
      return;
    }
    const resuming = !audio || audio.paused || status === 'error';
    // A routed graph left suspended (no gesture when it was built) would play silence.
    if (resuming) void graph?.ctx.resume();
    // A listener in a party the host has locked: the press moves this device alone.
    if (partyHooks?.onLockedTransport(resuming)) return;
    if (!audio || status === 'error') {
      // A stopped, restored, or failed track starts again from where it was.
      void startAt(index, { startSec: getShownPlayhead()?.sec ?? restoredPositionSec ?? 0, manualRetry: status === 'error' });
    } else if (audio.paused) {
      // In a party, a resume waits for the instant the server schedules for everyone.
      if (!partyHooks?.shouldDeferPlay()) void audio.play().catch((e: unknown) => trackLog.w(`play() refused: ${String(e)}`));
    } else {
      cancelCrossfade();
      audio.pause();
      decks?.[active]?.releaseHold?.();
    }
    intent();
  },

  seek(seconds) {
    if (!Number.isFinite(seconds)) return;
    const deck = decks?.[active];
    if (deck) deck.musicNext = undefined;
    selectionVersion++;
    if (preparing) {
      preparing.position = Math.max(0, Math.min(seconds, get().nowPlaying?.durationSec || Infinity));
      set((s) => ({ deck: s.deck + 1 }));
      return;
    }
    const audio = getAudio();
    const { nowPlaying } = get();
    if (!audio || (config.ios && get().status === 'error') || (prefetching && nowPlaying && prefetching.videoId === nowPlaying.videoId)) {
      if (!nowPlaying) return;
      const limit = nowPlaying.durationSec > 0 ? nowPlaying.durationSec : seconds;
      const clamped = Math.max(0, Math.min(seconds, limit));
      restoredPositionSec = clamped;
      if (prefetching) prefetching.seekToSec = clamped;
      usePlayer.setState((s) => ({ deck: s.deck + 1 }));
      return;
    }
    cancelCrossfade();
    if (config.ios && audio.ended && audio.paused) set({ status: 'paused' });
    const duration = playbackDuration(audio.duration, nowPlaying?.durationSec ?? 0);
    audio.currentTime = Math.max(0, Math.min(seconds, duration || seconds));
    if (config.ios && get().status === 'paused') set((s) => ({ deck: s.deck + 1 }));
    updatePositionState();
    intent();
  },

  toggleShuffle() {
    const { queue, index, shuffle } = get();
    const head = queue.slice(0, index + 1);
    const upcoming = queue.slice(index + 1);
    if (!shuffle) {
      canonical = positions(queue);
      const order = shuffledUpcomingOrder(upcoming.map((e) => e.tier));
      set({ shuffle: true, queue: [...head, ...order.map((i) => upcoming[i]!)] });
    } else {
      // Back to the order the queue had, by section; tracks added since keep their place at the end.
      const known = canonical ?? new Map<string, number>();
      // The manual section was never shuffled. Respect later Play Next edits.
      const restored = upcoming
        .map((entry, i) => ({ i, at: config.ios && entry.tier === 'user' ? i : known.get(entry.entryId) ?? Number.MAX_SAFE_INTEGER - upcoming.length + i }))
        .sort((a, b) => a.at - b.at)
        .map((x) => x.i);
      const order = sectionedOrder(restored, upcoming.map((e) => e.tier));
      canonical = null;
      set({ shuffle: false, queue: [...head, ...order.map((i) => upcoming[i]!)] });
    }
    saveSettings(get());
  },

  cycleRepeat() {
    const repeat: RepeatMode = { off: 'all', all: 'one', one: 'off' }[get().repeat] as RepeatMode;
    set({ repeat });
    saveSettings(get());
    if (repeat === 'off') void refillAutoplay(true);
  },

  setAutoplay(autoplay) {
    set({ autoplay });
    saveSettings(get());
    if (autoplay) void refillAutoplay(true);
    else {
      // Turning it off takes the radio out of what's to come.
      const { queue, index } = get();
      set({ queue: queue.filter((e, i) => i <= index || e.tier !== 'autoplay') });
    }
  },

  setVolume(volume) {
    set({ volume: Math.min(1, Math.max(0, volume)), muted: false });
    applyVolumes();
    saveSettings(get());
  },

  toggleMute() {
    set({ muted: !get().muted });
    applyVolumes();
    saveSettings(get());
  },

  setCrossfade(crossfadeSec) {
    // iOS keeps the volume for itself, and a crossfade is two volumes (loadSettings).
    if (config.ios) crossfadeSec = 0;
    set({ crossfadeSec, automix: false });
    saveSettings(get());
    syncAutomix();
  },

  setAutomix(automix) {
    if (config.ios) automix = false;
    set({ automix, automixState: automix ? get().automixState : null });
    saveSettings(get());
    syncAutomix();
  },

  setAutomixBars(automixBars) {
    set({ automixBars });
    saveSettings(get());
    if (graph) graph.dj.transitionBars = automixBars;
  },


  setShowNerdStats(showNerdStats) {
    set({ showNerdStats });
    saveSettings(get());
  },

  setPreferMusicOnly(preferMusicOnly) {
    const deck = decks?.[active];
    if (deck) deck.musicNext = undefined;
    set({ preferMusicOnly });
    saveSettings(get());
    if (!preferMusicOnly) return;
    musicOnlyDenied = new Set();
    const { index, status } = get();
    if (index < 0) return;
    // A video already playing is swapped for its song, at the same position.
    const audio = getAudio();
    const swapping = !!audio && (status === 'playing' || status === 'paused' || status === 'buffering' || status === 'error');
    const before = get().queue[index];
    const token = loadToken;
    if (swapping || !decks?.[active]?.engine.native?.ownsQueue) {
      void convertMusicOnly(index).then(() => {
        const state = get();
        const entry = state.queue[state.index];
        if (!swapping || token !== loadToken || !entry || entry.entryId !== before?.entryId ||
            entry.track.videoId === before.track.videoId) return;
        void startAt(state.index, { startSec: audio.currentTime, autoplay: state.status !== 'paused' });
      });
    }
    convertNextMusicOnly();
  },
}));

// For browser-driven tests, next to __bcAudio.
if (import.meta.env.DEV) {
  Object.assign(window, {
    __bcPlayer: usePlayer,
    // AutoMix's analysis self-test: expect BPM ≈ 123.93 and Camelot 8A.
    __automixSelfTest: () => import('@/playback/automix/analysis/selftest').then((m) => m.analysisSelfTest()),
  });
}

function positions(queue: readonly QueueEntry[]): Map<string, number> {
  return new Map(queue.map((e, i) => [e.entryId, i]));
}

// Read one page at a time. Re-read the live queue after each request so
// removals, Play Next, a new selection and changes to shuffle all survive.
function loadPlaylistPage(cursor: PlaylistCursor): Promise<void> {
  if (cursor.pending) return cursor.pending;
  if (usePlayer.getState().playlistPage?.status === 'error') usePlayer.setState({ playlistPage: { status: 'loading' } });
  cursor.denied = false;
  const request = cursor.next;
  cursor.pending = request().then(({ data, next }) => {
    if (cursor !== playlistCursor) return;
    if (inParty()) {
      clearPlaylistCursor();
      return;
    }
    const { queue, index, shuffle } = usePlayer.getState();
    const entries = data.map((track) => asEntry(track, 'context', cursor.source));
    if (canonical) {
      for (const entry of entries) canonical.set(entry.entryId, canonical.size);
    }
    if (entries.length) {
      usePlayer.setState({ queue: appendPlaylistTracks(queue, index, entries, shuffle) });
    }
    if (cursor !== playlistCursor) return;
    if (!next) {
      clearPlaylistCursor();
      if (usePlayer.getState().status === 'playing') void refillAutoplay();
      return;
    }
    cursor.next = next;
    cursor.pending = undefined;
    const loading = loadPlaylistPage(cursor);
    // Some pages contain only unavailable videos. A skip waiting for the
    // boundary should continue as soon as the first playable page arrives.
    if (!entries.length) return loading;
  }, (error) => {
    if (cursor !== playlistCursor) return;
    cursor.pending = undefined;
    cursor.denied = isYouTubeAccessDenied(error);
    trackLog.w(`Couldn't load more songs from the playlist: ${String(error)}`);
    const retry = () => {
      if (cursor === playlistCursor && cursor.next === request) void loadPlaylistPage(cursor);
    };
    usePlayer.setState({ playlistPage: { status: 'error', retry } });
    toast('Couldn’t load more songs from this playlist', { label: 'Retry', run: retry });
  });
  return cursor.pending;
}

/** Wait only at the end of the available songs. Never stall a manual addition. */
function pendingPlaylistPage(auto: boolean): Promise<void> | null {
  if (!playlistCursor || inParty()) return null;
  const { queue, index, repeat } = usePlayer.getState();
  if ((auto && repeat === 'one') || index + 1 < queue.length) return null;
  // Keep the page boundary until the listener explicitly retries.
  if (auto && playlistCursor.denied && !playlistCursor.pending) return Promise.resolve();
  return loadPlaylistPage(playlistCursor);
}

function insertUser(tracks: Track[], source: QueueSource | null, isNext: boolean) {
  if (!tracks.length) return;
  const { queue, index } = usePlayer.getState();
  const entries = tracks.map((t) => asEntry(t, 'user', source));
  if (index < 0) {
    usePlayer.setState({ queue: entries });
    void startAt(0);
    return;
  }
  const at = userQueueInsertionIndex(queue, index, isNext);
  usePlayer.setState({ queue: [...queue.slice(0, at), ...entries, ...queue.slice(at)] });
}

// ---- Loading and moving through the queue -------------------------------------------

function currentRoute() {
  return config.ios ? audioBridge()?.audioRouteRevision?.().catch(() => -1) : undefined;
}

interface StartOptions {
  startSec?: number;
  auto?: boolean;
  autoplay?: boolean;
  manualRetry?: boolean;
  priorRoute?: Promise<number>;
}

/** Loads queue[at] into the deck in front and plays it. `auto` marks a move the player made on its own. */
async function startAt(at: number, { startSec = 0, auto = false, autoplay = true, manualRetry = false, priorRoute }: StartOptions = {}): Promise<void> {
  const state = usePlayer.getState();
  if (!auto) {
    failedEntries.clear();
    if (config.ios) {
      musicOnlyDenied = new Set();
      radioSession = { denied: false, revision: 0 };
    }
  }
  let entry = state.queue[at];
  if (!entry) return;
  prefetching = null;
  prefetchedVideoId = null;
  restoredPositionSec = null;
  cancelCrossfade();
  const token = ++loadToken;
  // Don't let the outgoing song finish against the new queue index while
  // waiting for a music-only match or a player response.
  const routeRevision = priorRoute ?? currentRoute();
  const pause = pauseGeneration;
  preparing?.cancel.abort();
  const pending = config.ios ? { position: startSec, cancel: new AbortController() } : null;
  preparing = pending;
  const outgoing = decks?.[active];
  if (outgoing?.engine.native) {
    outgoing.musicNext = undefined;
    void outgoing.engine.stop();
  }

  if (!config.ios && !extensionReady()) {
    usePlayer.setState({
      index: at,
      nowPlaying: { ...hintOf(entry.track), title: entry.track.title || 'Can’t play this here yet' },
      status: 'error',
      error: 'YouTube playback needs the BitChord extension.',
    });
    return;
  }

  usePlayer.setState({ index: at, nowPlaying: hintOf(entry.track, entry.aliasVideoIds), status: 'loading', error: null });
  updateMediaSession(usePlayer.getState().nowPlaying);
  if (pending && !audioBridge()?.nativeQueue && !extensionReady()) {
    const ready = await waitForIosBridge(pending.cancel.signal);
    if (token !== loadToken || pending.cancel.signal.aborted) return;
    if (!ready) {
      restoredPositionSec = pending.position;
      preparing = null;
      usePlayer.setState({ status: 'error', error: 'The audio player is still connecting. Tap Play to try again.' });
      return;
    }
  }
  try {
    // Prefer Music Only: the song, not the video, is what the deck loads.
    if (musicOnlyActive()) {
      await convertMusicOnly(at);
      if (token !== loadToken) return;
      const current = usePlayer.getState();
      const converted = current.queue[current.index];
      if (!converted || converted.entryId !== entry.entryId) return;
      if (converted.track.videoId !== entry.track.videoId) {
        entry = converted;
        usePlayer.setState({ nowPlaying: hintOf(entry.track, entry.aliasVideoIds) });
        updateMediaSession(usePlayer.getState().nowPlaying);
      }
    }
    const all = await getDecks();
    if (token !== loadToken || pending?.cancel.signal.aborted) return;
    if (pending) startSec = pending.position;
    preparing = null;
    const deck = all[active]!;
    all[1 - active]!.engine.stop().catch(() => {});
    deck.gain = 1;
    applyVolumes();
    deck.nativeStart = false;
    const track = await deck.engine.load(entry.track.videoId, {
      startSec, autoplay, manualRetry, routeRevision, meta: metaOf(entry.track), inParty: inParty(),
      ...(deck.engine.native?.ownsQueue && { queue: currentNativeQueue }),
    });
    if (token !== loadToken) return;
    applyTrack(track, entry.track);
    if (config.ios ? deck.audio.paused : !autoplay) usePlayer.setState({ status: 'paused' });
    afterTrackStarted();
    convertNextMusicOnly();
    syncAutomix();
  } catch (error) {
    if (token !== loadToken || (error instanceof Error && error.name === 'SupersededError')) return;
    if (pending?.cancel.signal.aborted) return;
    const deck = decks?.[active];
    // A seek while waiting for a URL also belongs to a manual retry.
    if (config.ios) startSec = preparing?.position ?? (deck?.engine.native ? deck.audio.currentTime : startSec);
    preparing = null;
    const canSkip = auto && autoplay && pause === pauseGeneration;
    // A refusal before startStream leaves the outgoing file on the element.
    // Don't keep hearing it or resume the failed song at the previous one's time.
    if (config.ios && deck?.holds && deck.holds.videoId !== entry.track.videoId && !deck.engine.native?.ownsQueue) {
      deck.holds = null;
      deck.audio.pause();
      await deck.engine.stop().catch(() => {});
      if (token !== loadToken) return;
    }
    if (config.ios) restoredPositionSec = startSec;
    const message = error instanceof Error ? error.message : String(error);
    usePlayer.setState({ status: 'error', error: message });
    // A track the player reached on its own that can't play is skipped, as on the phone.
    if (!canSkip || (config.ios && isYouTubeAccessDenied(error)) ||
        (error instanceof Error && error.name === 'VerificationRequiredError')) return;
    if (planNext(true)?.kind === 'index' || playlistCursor?.pending) {
      const skipGeneration = pauseGeneration;
      const selection = selectionVersion;
      failedEntries.add(entry.entryId);
      trackLog.w(`skipping: ${message}`, entry.track.videoId);
      setTimeout(() => {
        if (token === loadToken && skipGeneration === pauseGeneration && selection === selectionVersion) {
          void advance(true, true, routeRevision);
        }
      }, 1500);
    }
  }
}

type NextPlan = { kind: 'repeat-one' } | { kind: 'index'; queue: QueueEntry[]; index: number };

/**
 * What comes after the playing track, without doing it. `auto` is a track
 * ending (repeat-one replays it); a Next tap moves on regardless.
 */
function planNext(auto: boolean): NextPlan | null {
  const { queue, index, repeat } = usePlayer.getState();
  if (auto && repeat === 'one') return { kind: 'repeat-one' };
  if (index + 1 < queue.length) return { kind: 'index', queue, index: index + 1 };
  if (repeat !== 'off' && queue.length) {
    // Round again: the hand-queued tracks have had their turn; the context repeats.
    const tiers = queue.map((e) => e.tier);
    const played = new Set(playedUserQueueIndices(tiers, index));
    const kept = queue.filter((e, i) => !played.has(i) && (e.tier !== 'user' || i > index));
    return kept.length ? { kind: 'index', queue: kept, index: 0 } : null;
  }
  return null;
}

// Internal source upgrades also bump loadToken. A change of queue entry
// or a listener seek (including Previous to restart) supersedes a pending skip.
let selectionVersion = 0;

// One local identity for the lifetime of a listen. Native 'playing' can
// precede the loaded metadata and usable playhead by several store updates.
// Pauses, seeks and source upgrades retain it. Even on repeat-one, the
// next start after the track ended gets a new identity.
let playSequence = 0;
let playEnded = false;
export function currentPlayId(): string {
  return String(playSequence);
}

usePlayer.subscribe((s, prev) => {
  if (s.status !== prev.status && (s.status === 'paused' || s.status === 'error')) {
    const deck = decks?.[active];
    if (deck) deck.musicNext = undefined;
  }
  if (s.status === 'paused' && prev.status !== 'paused') pauseGeneration++;
  const changed = s.queue[s.index]?.entryId !== prev.queue[prev.index]?.entryId;
  if (changed) selectionVersion++;
  if (changed || (playEnded && s.status === 'playing' && prev.status !== 'playing')) {
    playSequence++;
    playEnded = false;
  }
});

async function advance(auto: boolean, autoplay = true, priorRoute = currentRoute()): Promise<void> {
  const selection = selectionVersion;
  const pause = pauseGeneration;
  const pending = pendingPlaylistPage(auto);
  if (pending) {
    await pending;
    if (selection !== selectionVersion || pause !== pauseGeneration) return;
    // A failed continuation isn't the end of the playlist. Keep the
    // current entry for Retry instead of wrapping to the first track.
    const { queue, index } = usePlayer.getState();
    if (playlistCursor && index + 1 >= queue.length) {
      if (auto && usePlayer.getState().status !== 'error') usePlayer.setState({ status: 'paused' });
      return;
    }
  }
  let plan = planNext(auto);
  if (!plan && usePlayer.getState().autoplay) {
    await refillAutoplay(true);
    // A different selection (or another Next sharing this response) won.
    // Still replan for manual additions that didn't change the playing song.
    if (selection !== selectionVersion || pause !== pauseGeneration) return;
    plan = planNext(auto);
  }
  if (!plan) {
    // Pause only a finished track. A failed load has no playable element
    // and needs the error state's fresh URL request on the next Play.
    if (auto && usePlayer.getState().status !== 'error') usePlayer.setState({ status: 'paused' });
    return;
  }
  if (plan.kind === 'repeat-one') {
    const native = decks?.[active]?.engine.native;
    if (autoplay && native && priorRoute) {
      const revision = await priorRoute;
      if (selection !== selectionVersion || pause !== pauseGeneration) return;
      await native.replay(revision);
      return;
    }
    const audio = getAudio();
    if (audio) {
      audio.currentTime = 0;
      if (autoplay) void audio.play();
      else usePlayer.setState({ status: 'paused' });
    }
    return;
  }
  if (auto && failedEntries.has(plan.queue[plan.index]!.entryId)) return;
  usePlayer.setState({ queue: plan.queue });
  await startAt(plan.index, { auto, autoplay, priorRoute });
}

/** Once a track is under way: prune hand-queued tracks already played, and top up AutoPlay. */
function afterTrackStarted() {
  failedEntries.clear();
  const { queue, index } = usePlayer.getState();
  // Mirror Swift's cleanup even when the playing event lost its dropped IDs.
  const consumeOnAutoplay = decks?.[active]?.engine.native?.ownsQueue;
  const played = new Set(playedUserQueueIndices(queue.map((e) => e.tier), index, consumeOnAutoplay));
  if (played.size) {
    usePlayer.setState({
      queue: queue.filter((_, i) => !played.has(i)),
      index: index - [...played].filter((i) => i < index).length,
    });
  }
  prepareNextStream();
  void refillAutoplay().then(prepareNextStream, () => undefined);
  warmNextAddonSearch();
}

/**
 * On iOS, get the next track's player response and audio playlist URL
 * while this one plays, before the short background handoff window.
 */
function prepareNextStream() {
  if (!config.ios || !decks || decks[active]!.engine.native?.ownsQueue) return;
  const { queue, index, repeat, status } = usePlayer.getState();
  if (status !== 'playing' || decks[active]!.engine.isLoading) return;
  const next = queue[index + 1] ?? (repeat === 'all' ? queue[0] : undefined);
  const id = repeat !== 'one' && next && next !== queue[index] ? next.track.videoId : null;
  void decks[active]!.engine.prepare(id).catch(() => undefined);
}

function currentNativeQueue() {
  const queue = nativeQueue(usePlayer.getState(), !!playlistCursor, inParty(), musicOnlyActive());
  if (queue && radioSession.revision) queue.radioRevision = radioSession.revision;
  return queue && radioSession.denied ? { ...queue, allowRadio: false, radioDenied: true } : queue;
}

function itemWithAllowedRadio(item: NativeSelection): NativeSelection {
  if (!item.appended?.length) return item;
  const { autoplay, repeat } = usePlayer.getState();
  if (autoplay && repeat === 'off' && !playlistCursor && !inParty()) return item;
  // The radio response can cross a preference change. Keep only an item
  // already selected by Swift and never reintroduce its recommendations.
  return { ...item, appended: item.appended.filter((row) => row.entryId === item.entryId) };
}

if (config.ios) {
  // A queue edit (Play Next, a move, shuffle, a Music Only swap) can change
  // which track is next: prepare that one instead.
  let preparing: ReturnType<typeof setTimeout> | undefined;
  usePlayer.subscribe((s, prev) => {
    const engine = decks?.[active]?.engine;
    if (engine?.native?.ownsQueue) {
      // No timer: a lock immediately after Play Next must keep that edit.
      if (s.queue !== prev.queue || s.repeat !== prev.repeat || s.autoplay !== prev.autoplay ||
          s.playlistPage !== prev.playlistPage || s.preferMusicOnly !== prev.preferMusicOnly) {
        engine.publishNativeQueue(currentNativeQueue);
        // A late Play Next or reorder can replace the row being prepared.
        if (s.queue !== prev.queue && s.queue[s.index]?.entryId === prev.queue[prev.index]?.entryId) convertNextMusicOnly();
      }
      return;
    }
    const resumed = s.status === 'playing' && prev.status !== 'playing';
    if (!resumed && s.queue === prev.queue && s.index === prev.index && s.repeat === prev.repeat) return;
    clearTimeout(preparing);
    preparing = setTimeout(prepareNextStream, 1_000);
  });
}

/** Asks the addons about the next track ahead of time, so it starts without waiting on their search. */
function warmNextAddonSearch() {
  const { queue, index } = usePlayer.getState();
  const next = queue[index + 1]?.track;
  if (!next || !next.title) return;
  void import('@/addons/resolve').then(({ warmAddonSearch }) => warmAddonSearch(metaOf(next)));
}

// ---- AutoPlay ---------------------------------------------------------------------

/**
 * How many AutoPlay tracks wait after the playing one (Autoplay.MAX_QUEUED_AUTOPLAY).
 * Topped back up on every track change, as on the phone: a suggestion that
 * starts playing is replaced by a new one at the end, rather than the whole
 * station arriving in one burst once the queue has run dry.
 */
const MAX_QUEUED_AUTOPLAY = 10;
/** How many songs "Start radio" queues (the phone's radio page). */
const RADIO_LENGTH = 25;
// Share a refusal across the foreground, lock screen and watchdog until a
// new playback selection. A late reply must not disable a replacement queue.
let radioSession = { denied: false, revision: 0 };
function stopDeniedRadio(session: typeof radioSession, error: unknown) {
  if (!config.ios || session !== radioSession || !isYouTubeAccessDenied(error)) return;
  session.denied = true;
  const engine = decks?.[active]?.engine;
  if (engine?.native?.ownsQueue) engine.publishNativeQueue(currentNativeQueue);
}

let refilling: { entryId: string; promise: Promise<void> } | null = null;
/** The track the last top-up was seeded from, so one track isn't asked about twice. */
let autoplaySeed: string | null = null;
/** Seeds that gave nothing new, so the same empty radio isn't asked for again. */
const exhaustedSeeds = new Set<string>();

/**
 * [anySeed]: when the playing track's radio has nothing new left, seed from
 * the latest earlier track in the queue whose radio still might (the empty
 * queue watchdog, ensureAutoplay).
 */
function refillAutoplay(force = false, anySeed = false): Promise<void> {
  const { autoplay, repeat, queue, index } = usePlayer.getState();
  // Only recommend once the full set is known, including songs on later pages.
  const session = radioSession;
  if (session.denied || playlistCursor || !autoplay || repeat !== 'off' || index < 0) return Promise.resolve();
  // A party's AutoPlay goes through the server (party/partySync.ts), never straight onto this queue.
  if (partyHooks?.inParty()) return Promise.resolve();
  const needed = MAX_QUEUED_AUTOPLAY - queue.slice(index + 1).filter((e) => e.tier === 'autoplay').length;
  if (needed <= 0) return Promise.resolve();
  // Seeded from the playing track (loadAutoplayForCurrentTrack), not the queue's tail.
  const entry = queue[index];
  const playing = entry?.track;
  // An addon's row (src:…) has no YouTube radio: the latest YouTube track before it seeds instead.
  const seedable = (id: string) => !exhaustedSeeds.has(id) && !id.startsWith('src:');
  let seed = playing;
  if (seed && !seedable(seed.videoId) && (anySeed || seed.videoId.startsWith('src:'))) {
    seed = queue
      .slice(0, index)
      .reverse()
      .find((e) => seedable(e.track.videoId))?.track;
  }
  if (!entry || !seed || exhaustedSeeds.has(seed.videoId)) return Promise.resolve();
  const stillCurrent = () => {
    const state = usePlayer.getState();
    const current = state.queue[state.index];
    return current?.entryId === entry.entryId && current.track.videoId === entry.track.videoId;
  };
  if (refilling) {
    if (refilling.entryId === entry.entryId) return refilling.promise;
    // Serialize requests, but don't count an old entry's response as this one's refill.
    return refilling.promise.then(() => {
      if (stillCurrent()) return refillAutoplay(force, anySeed);
    });
  }
  if (!force && autoplaySeed === seed.videoId) return Promise.resolve();
  autoplaySeed = seed.videoId;
  const promise = (async () => {
    try {
      const { fetchRadio } = await import('@/data/music/api');
      const { candidates, seedIsVideo } = await fetchRadio(seed.videoId);
      const current = usePlayer.getState();
      if (session.revision !== radioSession.revision || radioSession.denied || !stillCurrent() || !current.autoplay || current.repeat !== 'off') {
        autoplaySeed = null;
        return;
      }
      const extra = extendStation(
        current.queue.map((e) => e.track),
        candidates,
        needed,
        // Music-only stations stay on catalogue cuts even when a video seeded them.
        seedIsVideo && !musicOnlyActive(),
      );
      if (!extra.length) {
        exhaustedSeeds.add(seed.videoId);
        return;
      }
      const source: QueueSource = { title: `${seed.title} Radio`, type: 'radio', id: `RDAMVM${seed.videoId}` };
      usePlayer.setState({ queue: [...current.queue, ...extra.map((t) => asEntry(t, 'autoplay', source))] });
      trackLog.i(`AutoPlay added ${extra.length} tracks from ${seed.title}'s radio`, seed.videoId);
    } catch (error) {
      stopDeniedRadio(session, error);
      trackLog.w(`AutoPlay couldn't load the radio: ${String(error)}`, seed.videoId);
      autoplaySeed = null;
    } finally {
      refilling = null;
    }
  })();
  refilling = { entryId: entry.entryId, promise };
  return promise;
}

/** How often an empty AutoPlay is asked for again while a track plays. */
const EMPTY_RETRY_MS = 15_000;
let lastEmptyRetry = 0;

/**
 * The watchdog for an AutoPlay that is on but has nothing after the playing
 * track. A top-up runs only when a track starts, so a radio that failed to
 * load (a network blip, the extension not ready yet), one dropped because the
 * track changed while it loaded, or a seed whose radio had nothing new left
 * the queue empty until the music stopped. Called as the track plays.
 */
function ensureAutoplay() {
  const { autoplay, repeat, queue, index, status } = usePlayer.getState();
  if (!autoplay || repeat !== 'off' || index < 0 || status !== 'playing' || partyHooks?.inParty()) return;
  if (radioSession.denied || index + 1 < queue.length || refilling) return;
  // Only addon rows so far: no YouTube radio to ask for (refillAutoplay's seed).
  if (queue.slice(0, index + 1).every((e) => e.track.videoId.startsWith('src:'))) return;
  const now = Date.now();
  if (now - lastEmptyRetry < EMPTY_RETRY_MS) return;
  lastEmptyRetry = now;
  trackLog.i('AutoPlay is on but nothing is queued; asking for the radio again', queue[index]?.track.videoId ?? null);
  void refillAutoplay(true, true);
}

// ---- Crossfade ----------------------------------------------------------------------

/**
 * The fade is stepped by a timer, not requestAnimationFrame: Chrome stops
 * frames altogether in a background tab, or a window covered by another,
 * which is where music usually plays from. The new track then sat at volume
 * 0 under the old one's end, silent until the tab was looked at again.
 * Timers keep running there (at most a second apart), and each step works
 * the volumes out from the clock, so a late step only lands further along.
 */
const FADE_STEP_MS = 40;

let fade: { token: number; frame: number; pending: boolean } | null = null;

function cancelCrossfade() {
  // AutoMix's blend or preloaded next track goes the same way as a fade: the deck in front plays on.
  if (graph && (graph.dj.mixing || mixLoaded)) {
    mixLoaded = null;
    graph.dj.cancel();
    if (decks) void decks[1 - active]!.engine.stop().catch(() => {});
  } else graph?.dj.cancel();
  if (!fade) return;
  clearTimeout(fade.frame);
  const wasPending = fade.pending;
  fade = null;
  if (!decks) return;
  // Whichever deck isn't in front stops; the one in front plays on at full volume.
  void decks[1 - active]!.engine.stop().catch(() => {});
  decks[active]!.gain = 1;
  applyVolumes();
  if (wasPending) loadToken++;
}

/** Called as the track in front plays: within the crossfade length of its end, start the next one underneath. */
function maybeCrossfade() {
  const state = usePlayer.getState();
  if (!decks || fade || stopAfterTrack || state.automix || !state.crossfadeSec || state.status !== 'playing') return;
  const front = decks[active]!;
  const remaining = front.audio.duration - front.audio.currentTime;
  if (!Number.isFinite(remaining) || remaining > state.crossfadeSec || remaining < 1) return;
  const plan = planNext(true);
  if (!plan || plan.kind !== 'index') return;

  const entry = plan.queue[plan.index]!;
  // Prefer Music Only: wait for the song before starting the next track, never the video.
  if (musicOnlyActive() && !musicOnlyAnswered.has(entry.track.videoId)) {
    void convertMusicOnly(plan.index);
    return;
  }

  const back = decks[1 - active]!;
  const token = ++loadToken;
  fade = { token, frame: 0, pending: true };
  back.gain = 0;
  applyVolumes();
  trackLog.i(`crossfading into the next track over ${Math.round(remaining)}s`, entry.track.videoId);

  back.engine
    .load(entry.track.videoId, { autoplay: true, meta: metaOf(entry.track), inParty: inParty() })
    .then((track) => {
      if (!fade || fade.token !== token || !decks) return;
      fade.pending = false;
      const from = front;
      const to = back;
      // The new track is the one playing now, as far as everything else knows.
      active = 1 - active;
      usePlayer.setState((s) => ({ queue: plan.queue, index: plan.index, deck: s.deck + 1, status: 'playing' }));
      applyTrack(track, entry.track);
      afterTrackStarted();

      const length = Math.max(0.5, Math.min(from.audio.duration - from.audio.currentTime, usePlayer.getState().crossfadeSec)) * 1000;
      const started = performance.now();
      const step = () => {
        if (!fade || fade.token !== token) return;
        const t = Math.min(1, (performance.now() - started) / length);
        // Equal-power: the sum stays level through the middle.
        from.gain = Math.cos((t * Math.PI) / 2);
        to.gain = Math.sin((t * Math.PI) / 2);
        applyVolumes();
        if (t < 1 && !from.audio.ended) fade.frame = window.setTimeout(step, FADE_STEP_MS);
        else {
          fade = null;
          to.gain = 1;
          from.gain = 1;
          void from.engine.stop().catch(() => {});
          applyVolumes();
        }
      };
      step();
    })
    .catch((error: unknown) => {
      if (!fade || fade.token !== token) return;
      trackLog.w(`crossfade load failed: ${String(error)}; the next track starts when this one ends`, entry.track.videoId);
      fade = null;
      back.gain = 1;
      void back.engine.stop().catch(() => {});
      applyVolumes();
      // If the track in front already ended while this loaded, move on now.
      if (front.audio.ended) void advance(true);
    });
}

// ---- Convert to Audio / Video ----------------------------------------------------------

/** How long the two cuts overlap when one replaces the other (the phone's smoothSwapCurrentTrackVersion). */
const VERSION_FADE_MS = 1000;

/**
 * Convert to Audio / Convert to Video: the song in front swapped for its other
 * cut, landing on the same moment by YouTube's own time map where it pairs the
 * two (playback/versionSwitch.ts). The other cut loads on the spare deck while
 * this one plays on, then the two crossfade, so the switch has no gap. The
 * queue entry keeps its place and id; only its track changes.
 *
 * Not in a Listen Together party (which cut to hear is a local choice, and the
 * party plays one track for everyone), and not while a crossfade or Automix
 * blend is using the spare deck.
 */
export async function convertVersion(): Promise<void> {
  const { queue, index } = usePlayer.getState();
  const entry = queue[index];
  if (!entry || !decks || inParty() || entry.track.videoId.startsWith('src:')) return;
  const { otherVersionOf, markMissing, useVersionSwitch } = await import('@/playback/versionSwitch');
  if (useVersionSwitch.getState().switching) return;
  const stillHere = () => usePlayer.getState().queue[usePlayer.getState().index]?.entryId === entry.entryId;
  useVersionSwitch.setState({ switching: entry.track.videoId });
  try {
    const other = await otherVersionOf(entry.track);
    if (!stillHere()) return;
    if (!other) {
      markMissing(entry.track.videoId);
      return;
    }
    await swapVersion(entry, other.track, other.map, other.isVideo);
  } catch (error) {
    trackLog.w(`version switch failed: ${error instanceof Error ? error.message : String(error)}`, entry.track.videoId);
  } finally {
    useVersionSwitch.setState({ switching: null });
  }
}

async function swapVersion(entry: QueueEntry, target: Track, map: { map(ms: number): number } | null, targetIsVideo: boolean) {
  if (!decks) return;
  if (fade || graph?.dj.mixing || mixLoaded) {
    trackLog.d('version switch skipped: a blend is using the other deck', entry.track.videoId);
    return;
  }
  const front = decks[active]!;
  const back = decks[1 - active]!;
  let wasPlaying = !front.audio.paused;
  // Where this moment of the playing cut is in the other one.
  const landing = () => {
    const sec = getPlayhead()?.sec ?? front.audio.currentTime;
    return Math.max(0, map ? map.map(sec * 1000) / 1000 : sec);
  };
  const startSec = landing();
  trackLog.i(
    `converting to ${targetIsVideo ? 'video' : 'audio'} ${target.videoId}: ${front.audio.currentTime.toFixed(1)}s -> ${startSec.toFixed(1)}s${map ? " by YouTube's time map" : ''}`,
    entry.track.videoId,
  );
  const token = ++loadToken;
  fade = { token, frame: 0, pending: true };
  back.gain = 0;
  applyVolumes();
  // iOS ignores a page's volume, so a fade would be both cuts at full volume
  // for as long as the other one loads: it loads paused and takes over at once.
  const cut = config.ios;
  let track: LoadedTrack;
  try {
    // A music video is heard for its own audio, so no addon stands in for it.
    track = await back.engine.load(target.videoId, { startSec, autoplay: wasPlaying && !cut, meta: metaOf(target), isVideo: targetIsVideo });
  } catch (error) {
    if (fade?.token === token) {
      fade = null;
      back.gain = 1;
      void back.engine.stop().catch(() => {});
      applyVolumes();
    }
    throw error;
  }
  if (!fade || fade.token !== token || !decks) return;
  // The listener may have paused or removed headphones during the load.
  if (cut) wasPlaying = !front.audio.paused;
  // This cut played on while that one loaded: land on where it is now.
  // A pause during an iOS cut changes whether to play, not where to land.
  if (cut || wasPlaying) back.audio.currentTime = landing();
  fade.pending = false;
  const from = front;
  const to = back;
  active = 1 - active;
  usePlayer.setState((s) => ({
    queue: s.queue.map((e) =>
      e.entryId === entry.entryId
        ? { ...e, track: target, aliasVideoIds: [...new Set([...(e.aliasVideoIds ?? []), entry.track.videoId])] }
        : e,
    ),
    deck: s.deck + 1,
    status: wasPlaying ? 'playing' : 'paused',
  }));
  const updatedEntry = usePlayer.getState().queue.find((e) => e.entryId === entry.entryId);
  applyTrack(track, target, updatedEntry?.aliasVideoIds);
  syncAutomix();

  const finish = () => {
    fade = null;
    to.gain = 1;
    from.gain = 1;
    void from.engine.stop().catch(() => {});
    applyVolumes();
  };
  if (!wasPlaying) return finish();
  if (cut) {
    from.audio.pause();
    void to.audio.play().catch((error: unknown) => {
      trackLog.w(`play() refused: ${String(error)}`, target.videoId);
      // Said 'playing' above, on the strength of the last cut; it isn't.
      if (decks?.[active] === to) usePlayer.setState({ status: 'paused' });
    });
    return finish();
  }
  const started = performance.now();
  const step = () => {
    if (!fade || fade.token !== token) return;
    const t = Math.min(1, (performance.now() - started) / VERSION_FADE_MS);
    from.gain = Math.cos((t * Math.PI) / 2);
    to.gain = Math.sin((t * Math.PI) / 2);
    applyVolumes();
    if (t < 1) fade.frame = window.setTimeout(step, FADE_STEP_MS);
    else finish();
  };
  step();
}

// ---- Seamless Source Upgrade Merger (Equal-Power Crossfade) ---------------------------

/** Transition duration T (in seconds) for merging a normal source into an upgraded lossless source. */
const SOURCE_MERGE_DURATION_SEC = 0.75;
const MERGE_STEP_MS = 16;

function waitForAudioSeek(audio: HTMLAudioElement, targetSec: number, timeoutMs = 2500): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      audio.removeEventListener('seeked', finish);
      audio.removeEventListener('canplay', finish);
      resolve();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    audio.addEventListener('seeked', finish, { once: true });
    audio.currentTime = Math.max(0, targetSec);
    if (!audio.seeking && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) finish();
  });
}

async function swapSourceUpgrade(
  fromDeck: Deck,
  videoId: string,
  meta: TrackMeta,
  stream: ResolvedAddonStream,
): Promise<SourceMergeResult> {
  if (!decks || decks[active] !== fromDeck || fade || graph?.dj.mixing || mixLoaded) {
    return 'unavailable';
  }
  const front = fromDeck;
  const back = decks[1 - active]!;
  const token = ++loadToken;
  fade = { token, frame: 0, pending: true };
  back.gain = 0;
  applyVolumes();

  const initialAt = front.audio.currentTime;
  trackLog.i(`merging ${summary(stream.format)} from ${stream.sourceName} via equal-power crossfade at ${initialAt.toFixed(1)}s`, videoId);

  let track: LoadedTrack;
  try {
    track = await back.engine.loadAddonStream(videoId, stream, meta, initialAt, false);
  } catch (error) {
    if (fade?.token === token) {
      fade = null;
      back.gain = 1;
      void back.engine.stop().catch(() => {});
      applyVolumes();
      return 'failed';
    }
    trackLog.d(`source merge aborted during load (${String(error)})`, videoId);
    return 'cancelled';
  }

  if (!fade || fade.token !== token || !decks || decks[active] !== front) {
    back.gain = 1;
    void back.engine.stop().catch(() => {});
    applyVolumes();
    return 'cancelled';
  }

  const wasPlaying = !front.audio.paused;
  // Re-align the newly buffered lossless deck to the normal deck's live playhead before fading.
  const driftSec = Math.abs(back.audio.currentTime - front.audio.currentTime);
  if (driftSec > 0.04) {
    await waitForAudioSeek(back.audio, front.audio.currentTime);
  }

  if (!fade || fade.token !== token || !decks || decks[active] !== front) {
    back.gain = 1;
    void back.engine.stop().catch(() => {});
    applyVolumes();
    return 'cancelled';
  }

  const stillPlaying = !front.audio.paused;
  if (stillPlaying) {
    try {
      await back.audio.play();
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        trackLog.w('autoplay was blocked by the browser during source merge', videoId);
      } else {
        if (fade?.token === token) {
          fade = null;
          back.gain = 1;
          void back.engine.stop().catch(() => {});
          applyVolumes();
          return 'failed';
        }
        return 'cancelled';
      }
    }
    const postPlayDrift = Math.abs(back.audio.currentTime - front.audio.currentTime);
    if (postPlayDrift > 0.045) {
      back.audio.currentTime = Math.max(0, front.audio.currentTime);
    }
  }

  fade.pending = false;
  const from = front;
  const to = back;
  active = 1 - active;
  const { queue, index } = usePlayer.getState();
  const entry = queue[index];
  usePlayer.setState((s) => ({ deck: s.deck + 1, status: stillPlaying ? 'playing' : 'paused' }));
  applyTrack(track, entry?.track.videoId === track.videoId ? entry.track : undefined);

  const finish = () => {
    fade = null;
    to.gain = 1;
    from.gain = 1;
    void from.engine.stop().catch(() => {});
    applyVolumes();
  };

  if (!stillPlaying || !wasPlaying) {
    finish();
    return 'merged';
  }

  const t0 = to.audio.currentTime;
  const wallStarted = performance.now();
  const maxWallMs = (SOURCE_MERGE_DURATION_SEC + 2) * 1000;

  const step = () => {
    if (!fade || fade.token !== token) return;
    const { u, gainA, gainB } = equalPowerCrossfade(to.audio.currentTime, t0, SOURCE_MERGE_DURATION_SEC);
    from.gain = gainA;
    to.gain = gainB;
    applyVolumes();
    if (u < 1 && !from.audio.ended && performance.now() - wallStarted < maxWallMs) {
      fade.frame = window.setTimeout(step, MERGE_STEP_MS);
    } else {
      finish();
    }
  };
  step();
  return 'merged';
}

function applyTrack(track: LoadedTrack, from?: Track, aliasVideoIds?: string[]) {
  const activeEntry = usePlayer.getState().queue[usePlayer.getState().index];
  const resolvedAliases = aliasVideoIds ?? (activeEntry?.track.videoId === track.videoId ? activeEntry.aliasVideoIds : undefined);
  const nowPlaying: NowPlaying = {
    videoId: track.videoId,
    aliasVideoIds: resolvedAliases,
    // YouTube Music metadata (from the queue) beats the video's own title.
    title: from?.title || track.title,
    // Auto-generated YouTube channels are named "Artist - Topic".
    artist: (from && artistNames(from)) || track.author.replace(/ - Topic$/, ''),
    artworkUrl: from?.thumbnail ?? track.thumbnails[0]?.url ?? null,
    durationSec: track.durationSec || from?.durationSec || 0,
    streamInfo: `${track.format} via ${track.client}`,
    stream: { ...track.stream, client: track.client },
    format: track.format,
    loudnessDb: track.loudnessDb,
  };
  usePlayer.setState({ nowPlaying, error: null });
  const deck = decks?.[active];
  if (deck) deck.holds = { videoId: nowPlaying.videoId, durationSec: nowPlaying.durationSec };
  deck?.engine.native?.metadata(nowPlaying.title, nowPlaying.artist, nowPlaying.artworkUrl, nowPlaying.durationSec);
  updateMediaSession(nowPlaying);
  if (config.ios) updatePositionState();
  followVideo();
}

/** A music video's picture follows the deck in front (playback/youtube/videoDeck.ts, loaded with the engine). */
function followVideo() {
  const deck = decks?.[active];
  if (!deck) return;
  void import('@/playback/youtube/videoDeck').then((m) => m.followVideo(deck.engine, deck.audio));
}

const endedListeners = new Set<() => void>();
endedListeners.add(() => { playEnded = true; });
/** Called when the track in front plays to its end, before the queue moves on; a repeat-one loop included. */
export function onTrackEnded(listener: () => void): () => void {
  endedListeners.add(listener);
  return () => endedListeners.delete(listener);
}

/** The elements' own events are the source of truth for play state; only the deck in front speaks. */
function bindElement(deck: Deck, n: number) {
  const element = deck.audio;
  const inFront = () => active === n;
  const set = (status: PlayerStatus) => {
    if (!inFront() || holding) return;
    if (prefetching && !prefetching.startPlay) return;
    if (usePlayer.getState().status === 'error' && status !== 'playing') return;
    usePlayer.setState({ status });
  };
  element.addEventListener('playing', () => {
    set('playing');
    if (inFront() && deck.nativeStart) {
      deck.nativeStart = false;
      afterTrackStarted();
      convertNextMusicOnly();
    }
  });
  element.addEventListener('pause', () => {
    if (!element.ended) set('paused');
  });
  element.addEventListener('waiting', () => set('buffering'));
  element.addEventListener('ended', (event) => {
    if (!inFront() || holding) return;
    endedListeners.forEach((listener) => listener());
    // A suspended page can receive this event long after the headphones
    // were removed. Preserve the route at the instant playback ended.
    const detail = (event as CustomEvent<{ routeRevision?: number; sleepAfterTrack?: boolean }>).detail;
    const route = detail?.routeRevision === undefined ? undefined : Promise.resolve(detail.routeRevision);
    // The sleep timer's "After this song": the next one is loaded, paused.
    if (stopAfterTrack || detail?.sleepAfterTrack) {
      const done = stopAfterTrack;
      stopAfterTrack = null;
      if (fade?.pending) cancelCrossfade();
      done?.();
      void advance(true, false, route);
      return;
    }
    // The track ran out before the crossfade's next one could start: give up
    // on the fade and play the next track here. Waiting on it was silence for
    // as long as that load took, which on a slow or failing load (each client
    // gets 15 s for first audio) came to half a minute.
    if (fade?.pending) cancelCrossfade();
    // AutoMix's outgoing track ran out before the blend's midpoint (a stall): the incoming one is already playing.
    if (graph?.dj.forceHandoff()) return;
    // The queue moving on by itself is the user's intent, as far as a party is concerned.
    void advance(true, true, route).then(intent);
  });
  element.addEventListener('timeupdate', () => {
    if (!inFront()) return;
    maybeCrossfade();
    ensureAutoplay();
    // The iOS app plays YouTube's DASH-shaped AAC file through AVFoundation,
    // which may read its length wrong and play on in silence past the end, so
    // `ended` comes late or never. Well past the length YouTube gave, it ends.
    // The length is the one of the track this element holds, not the one the
    // player shows: during a switch the element still plays the last track.
    const known = deck.engine.isLoading ? 0 : (deck.holds?.durationSec ?? 0);
    if (config.ios && !deck.engine.native && known > 0 && !element.ended && !element.paused && element.currentTime > known + OVERRUN_SEC) {
      trackLog.w(`played ${Math.round(element.currentTime - known)}s past the track's ${known}s; ending it`);
      element.pause();
      element.dispatchEvent(new Event('ended'));
    }
  });
  for (const event of ['durationchange', 'ratechange', 'seeked'] as const) {
    element.addEventListener(event, () => {
      if (inFront()) updatePositionState();
    });
  }
  if (deck.engine.native) {
    // A lock-screen seek while paused must also persist the new playhead.
    element.addEventListener('seeked', () => {
      if (inFront() && element.paused) usePlayer.setState((s) => ({ deck: s.deck + 1 }));
    });
    // A native queue asks the web for help only at a boundary, e.g. a
    // playlist continuation. Never send that command straight back.
    element.addEventListener('previous', () => {
      if (!inFront()) return;
      if (deck.engine.native?.ownsQueue) usePlayer.getState().seek(0);
      else usePlayer.getState().previous();
    });
    element.addEventListener('next', (event) => {
      if (!inFront()) return;
      deck.musicNext = undefined;
      if (deck.engine.native?.ownsQueue) {
        // Control Center requested this skip before a continuation loaded.
        // A route change since then must veto autoplay on the new output.
        const route = (event as CustomEvent<{ routeRevision?: number }>).detail?.routeRevision;
        void advance(false, true, route === undefined ? undefined : Promise.resolve(route)).then(intent);
      } else usePlayer.getState().next();
    });
    return;
  }
  element.addEventListener('play', () => {
    if (inFront() && 'mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  });
  element.addEventListener('pause', () => {
    if (inFront() && 'mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  });
}

// ---- Media Session (prompt §5.2 step 6) ---------------------------------------------

let handlersBound = false;

function updateMediaSession(track: NowPlaying | null) {
  if (config.ios && audioBridge()) return;
  if (!('mediaSession' in navigator)) return;
  const session = navigator.mediaSession;
  if (!track) {
    session.metadata = null;
    return;
  }
  session.metadata = new MediaMetadata({
    title: track.title,
    artist: track.artist,
    artwork: track.artworkUrl
      ? [96, 256, 512].map((px) => ({ src: artworkAtPixels(track.artworkUrl!, px), sizes: `${px}x${px}` }))
      : [],
  });

  if (handlersBound) return;
  handlersBound = true;
  const handle = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
    try {
      session.setActionHandler(action, handler);
    } catch {
      // Not every browser knows every action.
    }
  };
  const player = () => usePlayer.getState();
  // Through the store, so a party hears about them like any other press.
  // A loop mix holds the elements paused while it plays: that's playing, for the keys.
  const sounding = () => graph?.dj.loopMixing || getAudio()?.paused === false;
  handle('play', () => !sounding() && player().togglePlay());
  handle('pause', () => sounding() && player().togglePlay());
  handle('seekto', (details) => {
    if (details.seekTime !== undefined) player().seek(details.seekTime);
  });
  // iOS shows ±10 s buttons in place of previous/next when these are set; a music player wants the tracks.
  if (!config.ios) {
    handle('seekbackward', (details) => player().seek((getAudio()?.currentTime ?? 0) - (details.seekOffset ?? 10)));
    handle('seekforward', (details) => player().seek((getAudio()?.currentTime ?? 0) + (details.seekOffset ?? 10)));
  }
  handle('previoustrack', () => player().previous());
  handle('nexttrack', () => player().next());
}

function updatePositionState() {
  const deck = decks?.[active];
  if (!deck || deck.engine.native || !('mediaSession' in navigator)) return;
  const audio = deck.audio;
  const duration = playbackDuration(audio.duration, deck.engine.isLoading ? 0 : deck.holds?.durationSec ?? 0);
  if (!duration) return;
  try {
    navigator.mediaSession.setPositionState({
      duration,
      playbackRate: audio.playbackRate,
      position: Math.min(audio.currentTime, duration),
    });
  } catch {
    // Position past duration during a seek; the next event corrects it.
  }
}

// ---- The party's door (party/partySync.ts): moves the player, reports nothing ----------

const PARTY_SOURCE: QueueSource = { title: 'Listen Together', type: 'queue' };

export const partyPlayer = {
  /** Puts the party's running order on the player at [index], at [startSec]; starts it only when [play]. */
  load(tracks: Track[], tiers: ('user' | 'autoplay')[], index: number, startSec: number, play: boolean): Promise<void> {
    clearPlaylistCursor();
    canonical = null;
    usePlayer.setState({ queue: tracks.map((t, i) => asEntry(t, tiers[i] ?? 'user', PARTY_SOURCE)) });
    return startAt(index, { startSec, autoplay: play });
  },
  play(): void {
    const audio = getAudio();
    if (audio?.paused) void audio.play().catch((e: unknown) => trackLog.w(`party play() refused: ${String(e)}`));
  },
  pause(): void {
    const audio = getAudio();
    if (audio && !audio.paused) {
      cancelCrossfade();
      audio.pause();
      decks?.[active]?.releaseHold?.();
    }
  },
  seekTo(seconds: number): void {
    const audio = getAudio();
    if (!audio) return;
    cancelCrossfade();
    audio.currentTime = Math.max(0, seconds);
    updatePositionState();
  },
  /** Replaces everything after the playing track; the playing track is left alone. */
  setUpcoming(tracks: Track[], tiers: ('user' | 'autoplay')[]): void {
    const { queue, index } = usePlayer.getState();
    if (index < 0) return;
    clearPlaylistCursor();
    usePlayer.setState({ queue: [...queue.slice(0, index + 1), ...tracks.map((t, i) => asEntry(t, tiers[i] ?? 'user', PARTY_SOURCE))] });
  },
};

/**
 * Restores the last played track in a paused state at [positionSec] so the user
 * can continue from where they left off. Does nothing if playback has already begun.
 */
export function restoreLastPlayback({
  track,
  positionSec,
  source,
  replace = false,
}: {
  track: Track;
  positionSec: number;
  source?: QueueSource | null;
  replace?: boolean;
}): boolean {
  const state = usePlayer.getState();
  if (!replace && (state.nowPlaying !== null || state.queue.length > 0)) return false;
  clearPlaylistCursor();
  preparing?.cancel.abort();
  preparing = null;
  prefetching = null;
  prefetchedVideoId = null;
  const duration = track.durationSec ?? 0;
  const clamped = duration > 0 ? Math.max(0, Math.min(positionSec, duration)) : Math.max(0, positionSec);
  restoredPositionSec = clamped;
  const nowPlaying = hintOf(track);
  usePlayer.setState((s) => ({
    queue: [asEntry(track, 'context', source ?? { title: 'Continue Listening', type: 'other' })],
    index: 0,
    nowPlaying,
    status: 'paused',
    error: null,
    deck: s.deck + 1,
  }));
  updateMediaSession(nowPlaying);
  return true;
}

/** Reflect the item Swift chose. Going through startAt would destroy the
 * live player, its prepared next item and its route/sleep protections. */
function selectNativeItem(deck: Deck, item: NativeSelection) {
  const current = usePlayer.getState();
  const { queue, index } = reconcileQueue(current.queue, item, current.index);
  const entry = queue[index]!;
  const nowPlaying = hintOf(entry.track, entry.aliasVideoIds);
  nowPlaying.durationSec = item.duration || nowPlaying.durationSec;
  nowPlaying.title ||= item.title ?? '';
  nowPlaying.artist ||= item.artist ?? '';
  nowPlaying.artworkUrl ||= item.artwork ?? null;
  if (item.format) {
    nowPlaying.format = item.format + ' direct';
    nowPlaying.streamInfo = nowPlaying.format + ' via ' + item.client;
    nowPlaying.stream = {
      mode: 'direct', client: item.client, codec: 'AAC', itag: null,
      bitrateKbps: null, sampleRateHz: null, channels: null,
    };
  }
  restoredPositionSec = null;
  prefetchedVideoId = null;
  prefetching = null;
  deck.nativeStart = true;
  deck.holds = { videoId: item.videoId, durationSec: nowPlaying.durationSec };
  usePlayer.setState((state) => ({
    queue, index, nowPlaying, deck: state.deck + 1,
    repeat: item.repeat ?? state.repeat, autoplay: item.autoplay ?? state.autoplay,
    status: item.paused ? 'paused' : 'loading', error: null,
  }));
}

export interface RejoinedHistory {
  entryId: string | null;
  heardCurrent?: boolean;
  historyProfile?: string;
  completed: Track[];
}

export function confirmIosProfile(profile: string): void {
  decks?.forEach(({ engine }) => engine.native?.confirmProfile(profile));
}

export function acknowledgeIosPlay(entryId: string): void {
  decks?.[active]?.engine.native?.acknowledgePlay(entryId);
}

/** Only a web process restart leaves a live AVPlayer. A cold launch stays paused. */
export async function reconnectIosAudio(onRejoin?: (data: RejoinedHistory) => void): Promise<void> {
  const bridge = audioBridge();
  if (!bridge?.detachedAudio || decks) return;
  const token = loadToken;
  const snapshot = await bridge.detachedAudio();
  if (!snapshot) return;
  if (bridge.nativeQueue && snapshot.entryId) {
    if (token !== loadToken) return;
    const deck = (await getDecks())[active]!;
    if (token !== loadToken || !deck.engine.native) return;
    await deck.engine.attachNative(snapshot, currentNativeQueue, (snapshot) => {
      if (token !== loadToken || !snapshot.entryId) return;
      radioSession = { denied: !!snapshot.radioDenied, revision: snapshot.radioRevision ?? 0 };
      const saved = usePlayer.getState().queue;
      selectNativeItem(deck, { ...snapshot, entryId: snapshot.entryId });
      if (!onRejoin) return;
      const rows = new Map([...saved, ...usePlayer.getState().queue].map((row) => [row.entryId, row]));
      // An unsaved hand-queued song may already have been consumed by Swift.
      for (const entry of snapshot.playedEntries ?? []) {
        rows.set(entry.entryId, restoreRow(entry, rows.get(entry.entryId)));
      }
      const completed = (snapshot.playedEntryIds ?? []).flatMap((id) => {
        const track = rows.get(id)?.track;
        if (!track) return [];
        return id === snapshot.entryId && !track.title && snapshot.title ? { ...track, title: snapshot.title } : track;
      });
      onRejoin({
        entryId: snapshot.entryId, historyProfile: snapshot.historyProfile, completed,
        heardCurrent: snapshot.heardCurrent ?? snapshot.playedEntryIds?.at(-1) === snapshot.entryId,
      });
    });
    return;
  }
  const { nowPlaying } = usePlayer.getState();
  if (token === loadToken && nowPlaying?.videoId === snapshot.videoId) {
    const deck = (await getDecks())[active]!;
    if (token === loadToken && nowPlaying === usePlayer.getState().nowPlaying && deck.engine.native) {
      restoredPositionSec = null;
      deck.holds = { videoId: snapshot.videoId, durationSec: snapshot.duration };
      deck.engine.attachNative(snapshot);
      usePlayer.setState((s) => ({ deck: s.deck + 1 }));
      return;
    }
  }
  // Never control a different song with the restored queue. The id makes
  // this harmless if the listener has already selected something new.
  await bridge.audio({ action: 'stop', id: snapshot.id });
}

/** The order shuffle came from (entry ids and their places), for keeping across a restart (iosPlaybackSync.ts). */
export function getCanonicalOrder(): [string, number][] | null {
  return canonical ? [...canonical] : null;
}

/** Puts back a whole queue kept across a restart, once restoreLastPlayback has put up its track. */
export function restoreQueue(queue: QueueEntry[], index: number, order: [string, number][] | null): void {
  clearPlaylistCursor();
  canonical = order ? new Map(order) : null;
  usePlayer.setState({ queue, index });
}

/**
 * Quietly resolves and buffers the restored/synced track on the front deck
 * (with autoplay off) so clicking Play starts playback immediately.
 */
export async function prefetchRestoredTrack(): Promise<void> {
  const { queue, index, nowPlaying, status } = usePlayer.getState();
  if (preparing || !nowPlaying || index < 0 || status !== 'paused' || !extensionReady()) return;
  let entry = queue[index];
  if (!entry || entry.track.videoId !== nowPlaying.videoId) return;
  if (prefetchedVideoId === entry.track.videoId || prefetching?.videoId === entry.track.videoId) return;

  const token = ++loadToken;
  const job = { token, videoId: entry.track.videoId, startPlay: false, seekToSec: null as number | null };
  prefetching = job;
  const startSec = restoredPositionSec ?? 0;

  try {
    if (musicOnlyActive()) {
      await convertMusicOnly(index);
      if (token !== loadToken) return;
      const converted = usePlayer.getState().queue[index];
      if (!converted) return;
      if (converted.track.videoId !== entry.track.videoId) {
        entry = converted;
        job.videoId = entry.track.videoId;
        applyingPrefetch = true;
        try {
          usePlayer.setState({ nowPlaying: hintOf(entry.track) });
          updateMediaSession(usePlayer.getState().nowPlaying);
        } finally {
          applyingPrefetch = false;
        }
      }
    }

    const all = await getDecks();
    if (token !== loadToken) return;
    const deck = all[active]!;
    all[1 - active]!.engine.stop().catch(() => {});
    deck.gain = 1;
    applyVolumes();
    const track = await deck.engine.load(entry.track.videoId, { startSec, autoplay: false });
    if (token !== loadToken) return;

    if (job.seekToSec !== null) deck.audio.currentTime = job.seekToSec;
    const shouldPlay = job.startPlay;
    prefetching = null;
    prefetchedVideoId = entry.track.videoId;
    restoredPositionSec = null;

    applyingPrefetch = true;
    try {
      applyTrack(track, entry.track);
      if (shouldPlay && !partyHooks?.shouldDeferPlay()) {
        void deck.audio.play().catch((e: unknown) => trackLog.w(`play() refused: ${String(e)}`));
      } else {
        usePlayer.setState((s) => ({ status: 'paused', deck: s.deck + 1 }));
      }
    } finally {
      applyingPrefetch = false;
    }

    afterTrackStarted();
    convertNextMusicOnly();
    syncAutomix();
  } catch (error) {
    if (prefetching === job) prefetching = null;
    if (!(error instanceof Error && error.name === 'SupersededError')) {
      trackLog.d(`prefetch skipped: ${String(error)}`, entry.track.videoId);
    }
  }
}
