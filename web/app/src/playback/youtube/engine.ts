import { collectGarbage } from '@/lib/gc';
import { metered } from '@/lib/connection';
import { SabrStreamingAdapter } from 'googlevideo/sabr-streaming-adapter';
import { buildSabrFormat } from 'googlevideo/utils';
import shaka from 'shaka-player/dist/shaka-player.compiled';
import { Constants, Utils, YT, type Innertube } from 'youtubei.js/web';
import { timed, trackLog } from '../trackLog';
import { botguard } from './botguard';
import { isYouTubeAccessDenied } from './access';
import { config } from '@/config';
import { confirmedYtIdentity, ytAuthSnapshot } from '@/extension/useYtAuth';
import { isLossless, summary } from '@/addons/format';
import { mimeTypeFor, MEDIA_SCHEME, proxied } from '@/addons/media';
import { addonStreamFor, clearAddonLookups, isAddonKey, streamForKey, type ResolvedAddonStream } from '@/addons/resolve';
import { activeAddons, ensureAddonsLoaded, lengthSlackSec, useAddons } from '@/addons/store';
import {
  allowUpgrades,
  beginUpgrade,
  endUpgrade,
  isPinned,
  noteNothingBetter,
  pin,
  refuseUpgrades,
  sameRecording,
  targetDuration,
  unpin,
  upgradesRefused,
  useUpgrades,
  worthSwapping,
} from '@/addons/upgrade';
import { getInnertube, getSignedInnertube } from './innertube';
import { HLS_MIME, iosAudioPlaylist, MediaAccessError, requestPlaybackSession, watchIosBuffering } from './iosAudio';
import { NativeAudio, NativePlaybackError, audioBridge, type DetachedAudio } from './nativeAudio';
import type { NativeMetadata, NativeQueue, NativeSelection } from './nativeQueue';
import { premiumRouteActive } from './premium';
import {
  CLIENT_ATTEMPTS,
  usesWebPo,
  excludeClient,
  forgetAhead,
  playerRequest,
  resolveAhead,
  resolvePlayer,
  UnplayableError,
  VerificationRequiredError,
  type PlayerClientName,
  type ResolvedPlayer,
} from './resolver';
import { ShakaPlayerAdapter } from './ShakaPlayerAdapter';

/** What the engine knows about the track it loaded. */
export interface LoadedTrack {
  videoId: string;
  title: string;
  author: string;
  durationSec: number;
  /** Largest first. */
  thumbnails: { url: string; width: number; height: number }[];
  /** The YouTube client it streams through, or the addon's name. */
  client: PlayerClientName | string;
  /** Set when an addon serves the audio rather than YouTube. */
  addon: { configId: string; name: string } | null;
  /** The audio format actually selected, e.g. "251 opus 140kbps". */
  format: string;
  /** The same, field by field, for stats for nerds. */
  stream: StreamStats;
  loudnessDb: number | null;
}

/** What stats for nerds shows about the audio stream (the phone's NerdStats.Snapshot). */
export interface StreamStats {
  /** "Opus", "AAC". */
  codec: string | null;
  itag: string | null;
  bitrateKbps: number | null;
  sampleRateHz: number | null;
  channels: number | null;
  /** Lossless addon streams say it; YouTube's never do. */
  bitDepth?: number | null;
  /** "direct" (googlevideo URLs, by range), "SABR", or an addon's own stream. */
  mode: 'direct' | 'SABR' | 'addon';
}

interface SelectedAudio {
  label: string;
  stats: Omit<StreamStats, 'mode'>;
  /** WebKit can already be playing while Shaka finishes loading native tracks. */
  earlyPlay?: Promise<void>;
}

/** What the queue knows about a track: enough to find it on an addon. */
export interface TrackMeta {
  title: string;
  artist: string;
  album: string | null;
  durationSec: number | null;
  artworkUrl: string | null;
}

/**
 * With Direct Source Stream on, how long a track waits for the addons before
 * it starts on YouTube (DirectSourceGate.LOOKUP_TIMEOUT_MS). A limit on the
 * wait, not the lookup: it runs on, and swaps in if it lands later.
 */
const LOOKUP_TIMEOUT_MS = 15_000;

export interface LoadOptions {
  /** Read the live queue after the route check, before starting AVPlayer. */
  queue?: () => NativeQueue | undefined;
  startSec?: number;
  autoplay?: boolean;
  /** The listener explicitly retried the failed track. Never set by recovery or preloading. */
  manualRetry?: boolean;
  /** Keep any pause received while refreshing an expiring iOS stream. */
  recovering?: boolean;
  /** Capture the output route before any asynchronous music-only lookup. */
  routeRevision?: Promise<number>;
  /** The queue's metadata for a YouTube Music track: what its addon copy is looked for with. */
  meta?: TrackMeta | null;
  /** In a Listen Together party: Direct Source Stream stays off, as on the phone, so a sync never waits on an addon. */
  inParty?: boolean;
  /** YouTube's own copy only: a revert, or a substitute that broke. */
  youtubeOnly?: boolean;
  /** A music video, heard for its own audio: no addon stands in for it, then or later. */
  isVideo?: boolean;
}

/** One track's addon lookup, shared between the start of playback and its second look. */
interface Lookup {
  promise: Promise<ResolvedAddonStream | null>;
  settled: boolean;
  value: ResolvedAddonStream | null;
}

const targetOf = (meta: TrackMeta) => ({ title: meta.title, artist: meta.artist, album: meta.album, durationSec: meta.durationSec });

/** A music video's picture: a video-only DASH manifest over the same response's direct URLs. */
export interface VideoStream {
  videoId: string;
  manifest: string;
  /** Width over height of the largest rendition, e.g. 16/9. */
  aspect: number;
  /** Every height the response offers, largest first: what the quality switcher lists. */
  heights: number[];
}

/**
 * A square picture is YouTube's art track (a song): the album artwork as a
 * still video. Only a wider picture is a music video worth playing.
 */
const MIN_VIDEO_ASPECT = 1.2;

export type SourceMergeResult = 'merged' | 'cancelled' | 'unavailable' | 'failed';

export class SupersededError extends Error {
  override readonly name = 'SupersededError';
}

/** How long to wait before re-asking after the server sent no media (its backoffs measured 0-2s). */
const RETRY_STREAMING_SECONDS = 2;

/** Waiting longer than this for the first audio means the client's stream isn't going to start. */
const FIRST_AUDIO_TIMEOUT_MS = 15_000;

/**
 * YouTube playback in the browser (prompt §5.2): a player request through
 * YouTube.js, then audio only through Shaka, from the response's direct URLs
 * when it has them (VISIONOS does, and that's what plays; see
 * web/docs/youtube-playback.md) and over SABR through googlevideo otherwise.
 *
 * One engine, one `<audio>` element. Loading a new track supersedes whatever
 * was loading before. A client that fails to stream is excluded for the track
 * and the next one in the walk is tried, at the same position.
 */
export class YouTubeEngine {
  readonly audio: HTMLAudioElement;
  readonly native?: NativeAudio;
  onNativeTransition?: (item: NativeSelection) => void;
  private readQueue?: LoadOptions['queue'];
  private usingFormatFallback = false;
  private player: shaka.Player | null = null;
  private routeRevision?: Promise<number>;
  private adapter: SabrStreamingAdapter | null = null;
  private yt: Innertube | null = null;
  private generation = 0;
  private loading = false;
  private verificationFor: string | null = null;
  private current: { videoId: string; client: PlayerClientName; signed: boolean } | null = null;
  /** The response the playing track streams from, when it has direct URLs; the video picture comes from it too. */
  private direct: ResolvedPlayer | null = null;
  /** An addon stream is loaded: Shaka's requests go through bitchord-media:// (addons/media.ts). */
  private proxyMedia = false;
  /** The addon stream playing, for recovering from its failure. */
  private addonPlaying: { key: string; meta: TrackMeta | null; retried: boolean } | null = null;
  /** A YouTube Music track playing YouTube's own copy: what a second look searches with, and the bitrate it has to beat. */
  private onYouTube: { videoId: string; meta: TrackMeta; kbps: number | null } | null = null;
  /** Stops the loaded track's addon lookup and second look; a new load, a stop, or a revert ends them. */
  private trackAbort: AbortController | null = null;
  private stopWatchingBuffer: (() => void) | null = null;
  private preferredCodecs: string[];

  /** Raised when a track can't be played at all, after every fallback. */
  onFatal: (videoId: string, message: string, permanent: boolean, resumeAt?: number) => void = () => {};
  /** Raised when the engine moved a track to another client mid-playback. */
  onRecovered: (track: LoadedTrack) => void = () => {};
  /** Optional dual-deck equal-power crossfade hook for upgrading seamlessly from normal to lossless. */
  onMergeSource: ((videoId: string, meta: TrackMeta, stream: ResolvedAddonStream) => Promise<SourceMergeResult>) | null = null;

  /** A load is under way: the element may still be playing the track before it. */
  get isLoading(): boolean {
    return this.loading;
  }

  constructor(audio: HTMLAudioElement) {
    this.audio = audio;
    const bridge = config.ios && audioBridge();
    if (bridge) {
      this.native = new NativeAudio(audio, bridge, (error) => {
        if (this.loading || !this.current) return;
        if (this.native?.ownsQueue || error instanceof NativePlaybackError) {
          const { videoId } = this.current;
          if (error instanceof NativePlaybackError && error.verification) this.verificationFor = videoId;
          if (error instanceof NativePlaybackError && error.unsupportedFormat && !this.usingFormatFallback) {
            void this.decodeNativeSelection(videoId, error);
            return;
          }
          // Swift has already finished any recovery. Keep its queue alive
          // for a subsequent remote Next, without fetching a second URL.
          this.onFatal(videoId, error.message, false, audio.currentTime);
        } else if (error instanceof MediaAccessError) {
          const { videoId } = this.current;
          const position = audio.currentTime;
          void this.stop();
          this.onFatal(videoId, error.message, false, position);
        } else {
          this.recoverPlainFile(error.message);
        }
      });
      this.native.onTransition = (item) => {
        ++this.generation;
        this.loading = false;
        this.usingFormatFallback = false;
        this.current = { videoId: item.videoId, client: item.client, signed: item.signed };
        this.onNativeTransition?.(item);
      };
      this.native.onReady = (metadata) => {
        if (!this.loading && this.current) this.onRecovered(nativeTrack(this.current.videoId, metadata));
      };
    }
    // Opus (itag 251) when the browser can decode it in MSE, AAC (140)
    // otherwise, which is Safari: unsupported, but it must not crash.
    const opus = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/webm; codecs="opus"');
    this.preferredCodecs = opus ? ['opus', 'mp4a'] : ['mp4a'];
  }

  publishNativeQueue(queue: NonNullable<LoadOptions['queue']>) {
    this.readQueue = queue;
    this.native?.publish(queue());
  }

  attachNative(snapshot: DetachedAudio, queue?: LoadOptions['queue'], hydrate?: (latest: DetachedAudio) => void) {
    this.readQueue = queue;
    const adopt = ({ videoId, client, signed }: DetachedAudio) => { this.current = { videoId, client, signed }; };
    if (!hydrate) adopt(snapshot);
    return this.native?.attach(snapshot, hydrate && ((latest) => {
      adopt(latest);
      hydrate(latest);
    }));
  }

  private async ensurePlayer(): Promise<shaka.Player> {
    if (this.player) return this.player;
    shaka.polyfill.installAll();
    // The iOS app plays plain files (src=), which need no Media Source Extensions.
    if (!config.ios && !shaka.Player.isBrowserSupported()) throw new Error('This browser can’t play YouTube streams (no Media Source Extensions)');
    const player = new shaka.Player();
    player.configure({
      manifest: { disableVideo: true, disableText: true, disableThumbnails: true },
      abr: { enabled: false },
      preferredAudioCodecs: this.preferredCodecs,
      // Based on Kira's streaming settings, with one measured change.
      //
      // The SABR server paces delivery and answers requests past what it's
      // willing to send with no media; Shaka treats those as failures. Kira
      // lets Shaka retry them (8 attempts, exponential backoff), but a Shaka
      // retry re-sends the same request object, and googlevideo builds the
      // SABR body once, in a request filter. So every retry replays a stale
      // body: the old player time and the cold-start PO token minted before
      // the real one was ready (measured: retries a minute later still carried
      // the body built at 0.4s). With no Shaka-level retries, the failure
      // callback restarts streaming instead, which builds a fresh request.
      streaming: {
        ...(config.ios && { preferNativeHls: true }),
        bufferingGoal: 45,
        // A positive goal makes Shaka set playbackRate to 0 on an empty
        // buffered range. iOS can suspend the page before JS restores it.
        // Use Shaka's event-only mode for native HLS and AAC so AVFoundation
        // can resume on its own while the screen is locked.
        rebufferingGoal: config.ios ? 0 : 0.01,
        bufferBehind: 30,
        retryParameters: { maxAttempts: 1, baseDelay: 1000, backoffFactor: 1, fuzzFactor: 0.5, timeout: 30_000 },
        // Let onShakaError handle refusals without Shaka retrying them.
        failureCallback: (error: shaka.util.Error) => {
          if (!isRefusal(error)) player.retryStreaming(RETRY_STREAMING_SECONDS);
        },
      },
    });
    // iOS uses native src= for both HLS and AAC. Attaching a MediaSource
    // first starts an extra load only for Shaka to tear it down again.
    await player.attach(this.audio, !config.ios);
    // Addon media goes through the desktop app (addons/media.ts); YouTube's never does.
    player.getNetworkingEngine()?.registerRequestFilter((_type, request) => {
      if (this.proxyMedia) request.uris = request.uris.map(proxied);
    });
    player.addEventListener('error', (event) => this.onShakaError((event as unknown as { detail: shaka.util.Error }).detail));
    this.player = player;
    return player;
  }

  /**
   * The iOS app: asks for [videoId]'s player response now, for when it's
   * next (resolver.resolveAhead). Anonymous only; a signed-in or addon track
   * asks when it starts, as before.
   */
  async prepare(videoId: string | null): Promise<void> {
    if (!config.ios || this.native?.ownsQueue) return;
    if (!videoId || isAddonKey(videoId) || premiumRouteActive() || this.verificationFor === videoId) return forgetAhead();
    this.yt ??= await getInnertube();
    resolveAhead(this.yt, videoId, !metered() && !!(this.native || this.audio.canPlayType(HLS_MIME)));
  }

  /** Pays the cold costs before the first tap (InnerTubeXResolver.warm): the session, the player script, BotGuard. */
  async warm(): Promise<void> {
    if (this.native?.ownsQueue) return;
    this.yt ??= await getInnertube();
    // The iOS app's only client, VISIONOS, takes no BotGuard token.
    if (config.ios) return;
    await botguard.init().catch((error: unknown) => trackLog.w(`BotGuard warm-up failed: ${String(error)}`));
  }

  /**
   * Loads [videoId] and starts it at [startSec]. Resolves once audio is
   * actually flowing; rejects with [UnplayableError] for a settled "no",
   * [SupersededError] if another load replaced this one.
   */
  load(videoId: string, options: LoadOptions = {}): Promise<LoadedTrack> {
    return this.loadTrack(videoId, options);
  }

  /** A later track can also require the bundled format decoder. Never
   * repeat the failed native lookup or fetch a new URL for a refusal. */
  private async decodeNativeSelection(videoId: string, error: NativePlaybackError) {
    const startSec = this.audio.currentTime;
    const load = this.loadTrack(videoId, {
      startSec, autoplay: !this.audio.paused, queue: this.readQueue,
      routeRevision: error.routeRevision === undefined ? undefined : Promise.resolve(error.routeRevision),
    }, error);
    const generation = this.generation;
    try {
      const track = await load;
      if (generation === this.generation) this.onRecovered(track);
    } catch (failure) {
      if (generation === this.generation) this.onFatal(videoId, describe(failure), failure instanceof UnplayableError, startSec);
    }
  }

  private async loadTrack(
    videoId: string,
    { startSec = 0, autoplay = true, manualRetry = false, recovering = false, routeRevision, queue, meta = null, inParty = false, youtubeOnly = false, isVideo = false }: LoadOptions,
    formatError?: NativePlaybackError,
  ): Promise<LoadedTrack> {
    this.usingFormatFallback = !!formatError?.unsupportedFormat;
    const generation = ++this.generation;
    this.loading = true;
    this.abandonTrack();
    if (this.native) {
      this.readQueue = queue;
      this.routeRevision = routeRevision ?? audioBridge()?.audioRouteRevision?.().catch(() => -1);
      if (!recovering) this.native.select(autoplay, startSec);
    }
    const started = performance.now();
    trackLog.i(`loading at ${startSec.toFixed(1)}s`, videoId);
    try {
      const player = this.native ? null : await this.ensurePlayer();
      // An addon row the listener picked: its own stream, nothing else to fall back to.
      if (isAddonKey(videoId)) {
        if (!player) throw new UnplayableError('Addons are unavailable on iOS');
        const resolved = await timed('addon stream', videoId, () => streamForKey(videoId));
        this.checkCurrent(generation);
        if (!resolved) throw new UnplayableError('The addon has no stream for this track');
        return await this.startAddonStream(player, videoId, resolved, meta, startSec, autoplay, generation);
      }
      // The iOS transport resolves and renews its own streams. A suspended
      // page must never time out a still-moving player or reissue its URL.
      if (this.native?.ownsQueue && !this.usingFormatFallback) {
        const revision = await this.routeRevision;
        this.checkCurrent(generation);
        const auth = ytAuthSnapshot();
        const signed = premiumRouteActive() || (manualRetry && this.verificationFor === videoId && auth.signedIn);
        this.current = { videoId, client: 'VISIONOS', signed };
        this.direct = null;
        try {
          await this.native.load(null, startSec, meta?.durationSec ?? 0, {
            ...this.current, ...(meta && { title: meta.title, artist: meta.artist, artwork: meta.artworkUrl }),
            ...nativeAccount(auth),
          }, revision, queue?.());
          this.checkCurrent(generation);
          this.verificationFor = null;
          const track = nativeTrack(videoId, this.native.metadataFromPlayer, meta);
          const label = this.audio.paused ? 'loaded paused' : 'playing';
          trackLog.i(`${label} via ${track.client}, ${track.format} after ${Math.round(performance.now() - started)}ms`, videoId);
          return track;
        } catch (error) {
          this.checkCurrent(generation);
          if (error instanceof NativePlaybackError && error.verification) this.verificationFor = videoId;
          // Only a format requiring the bundled player's decoder may need
          // web assistance. A server refusal must never take this path.
          if (!(error instanceof NativePlaybackError && error.unsupportedFormat)) throw error;
          this.usingFormatFallback = true;
          startSec = this.audio.currentTime;
          this.native.stop(true);
        }
      }
      // A YouTube Music track: its addon copy is looked for from the start
      // (SourceResolver). A track put back on YouTube's own copy isn't.
      const lookup = meta && config.desktop && !youtubeOnly && !isVideo && !isPinned(videoId) ? this.lookUp(meta) : null;
      const direct = useAddons.getState().directSourceStream && !inParty;
      let addonFailed = false;
      if (player && lookup && meta && direct) {
        // Direct Source Stream: the addons are waited for, and YouTube is the fallback.
        const resolved = await Promise.race([lookup.promise, sleep(LOOKUP_TIMEOUT_MS).then(() => null)]);
        this.checkCurrent(generation);
        if (resolved) {
          const fromAddon = await this.playAddon(player, videoId, resolved, meta, startSec, autoplay, generation, started);
          if (fromAddon) return fromAddon;
          addonFailed = true;
        } else if (!lookup.settled) {
          trackLog.w(`no addon answered within ${LOOKUP_TIMEOUT_MS / 1000}s; starting on YouTube, still looking`, videoId);
        }
      }
      this.proxyMedia = false;
      this.addonPlaying = null;
      this.yt ??= await timed('InnerTube session', videoId, getInnertube);
      if (!config.ios) void botguard.init().catch((error: unknown) => trackLog.w(`BotGuard init failed: ${String(error)}`, videoId));

      const skip = new Set<PlayerClientName>();
      let lastError: unknown = null;
      let yt = this.yt;
      let signed = false;
      // YouTube Premium audio: only a signed-in session is offered itag 774
      // (~256 kbps Opus), so ask as the signed-in user first. If that route
      // can't play the track, the anonymous one still can.
      // After a check, only an explicit retry of this song may use the
      // listener's current session. Do not fall back to a guest request.
      const retrySigned = manualRetry && this.verificationFor === videoId && ytAuthSnapshot().signedIn;
      let premiumRoute = !retrySigned && premiumRouteActive();
      if (retrySigned) {
        yt = await timed('signed-in InnerTube session', videoId, getSignedInnertube);
        signed = true;
      } else if (premiumRoute) {
        trackLog.i('YouTube Premium audio: asking signed in', videoId);
        yt = await timed('signed-in InnerTube session', videoId, getSignedInnertube);
        signed = true;
      }
      const leavePremiumRoute = (why: string) => {
        trackLog.w(`YouTube Premium route failed (${why}); asking anonymously`, videoId);
        premiumRoute = false;
        yt = this.yt!;
        signed = false;
        skip.clear();
      };
      for (let attempt = 0; attempt < CLIENT_ATTEMPTS; attempt++) {
        let resolved: ResolvedPlayer;
        try {
          resolved = await timed('player request', videoId, () => resolvePlayer(yt, videoId, skip, signed));
        } catch (error) {
          if (error instanceof VerificationRequiredError || (config.ios && isYouTubeAccessDenied(error))) throw error;
          if (premiumRoute) {
            leavePremiumRoute(describe(error));
            attempt = -1;
            continue;
          }
          // An age gate is a verdict on the visitor, not the track: ask again
          // as the signed-in user, through the extension (prompt §5.3).
          if (!(error instanceof UnplayableError && error.ageGated) || signed || !ytAuthSnapshot().signedIn) throw error;
          trackLog.i('age-restricted; asking again signed in', videoId);
          yt = await timed('signed-in InnerTube session', videoId, getSignedInnertube);
          signed = true;
          skip.clear();
          attempt = -1;
          continue;
        }
        this.checkCurrent(generation);
        // Direct Source Stream off: whichever answered first plays. An addon
        // that already has the track beats YouTube to the first note.
        if (player && lookup && meta && !direct && !addonFailed && lookup.value) {
          const fromAddon = await this.playAddon(player, videoId, lookup.value, meta, startSec, autoplay, generation, started);
          if (fromAddon) return fromAddon;
          addonFailed = true;
        }
        // Native playback can begin before the HLS load promise resolves.
        // Measure the element's event, excluding any later caption setup.
        let playingAt: number | undefined;
        const markPlaying = () => {
          if (this.current?.videoId === videoId && generation === this.generation) playingAt ??= performance.now();
        };
        if (config.ios) this.audio.addEventListener('playing', markPlaying);
        try {
          const track = await this.startStream(player, resolved, startSec, autoplay, generation);
          this.checkCurrent(generation);
          this.verificationFor = null;
          if (config.ios && !this.native) {
            this.stopWatchingBuffer = watchIosBuffering(this.audio, () => this.recoverPlainFile('Audio stopped advancing'));
          }
          const elapsed = Math.round((playingAt ?? performance.now()) - started);
          if (config.ios && playingAt === undefined && this.audio.paused) {
            trackLog.i(`loaded paused via ${track.client}, ${track.format} after ${elapsed}ms`, videoId);
          } else {
            trackLog.i(`playing via ${track.client}, ${track.format}, first audio after ${elapsed}ms`, videoId);
          }
          if (meta && config.desktop && !isVideo) {
            this.onYouTube = { videoId, meta, kbps: track.stream.bitrateKbps };
            // Started on less than an addon may have: the second look, with the lookup still running handed over.
            if (lookup && !addonFailed) void this.secondLook(videoId, meta, track.stream.bitrateKbps, lookup.promise, false);
          }
          return track;
        } catch (error) {
          this.checkCurrent(generation);
          if (error instanceof SupersededError) throw error;
          if (config.ios) {
            // A late play() must not start audio after a timeout or trigger
            // recovery for a load that never started.
            this.current = null;
            this.direct = null;
            if (this.native) this.native.stop(true);
            else this.audio.pause();
            await player?.unload(false);
            this.checkCurrent(generation);
            if (error instanceof MediaAccessError || error instanceof NativePlaybackError) throw error;
            if (isYouTubeAccessDenied(error) || (error instanceof shaka.util.Error && isRefusal(error))) {
              throw new MediaAccessError('Couldn’t load the audio. YouTube declined the request. Try again later.');
            }
          }
          lastError = error;
          // A response asked for ahead of time may have gone stale (its URL is
          // bound to the address it was asked from): ask the same client afresh.
          if (resolved.prefetched) {
            trackLog.w(`the ${resolved.client} URL asked for ahead of time failed (${describe(error)}); asking again`, videoId);
            continue;
          }
          skip.add(resolved.client);
          // On iOS there is no other client to move to, and a slow network
          // isn't the client's fault: the next play asks it again.
          if (config.ios) {
            if (error instanceof StartupTimeout) throw error;
            trackLog.w(`Audio file failed: ${describe(error)}`, videoId);
            throw new Error('Couldn’t load the audio. Try again or choose another song.', { cause: error });
          }
          excludeClient(videoId, resolved.client, `streaming failed: ${describe(error)}`, resolved.signed);
          if (premiumRoute && attempt === CLIENT_ATTEMPTS - 1) {
            leavePremiumRoute(describe(error));
            attempt = -1;
          }
        } finally {
          if (config.ios) this.audio.removeEventListener('playing', markPlaying);
        }
      }
      throw lastError instanceof Error ? lastError : new Error('No YouTube client could stream this track');
    } catch (error) {
      if (generation === this.generation && error instanceof VerificationRequiredError) this.verificationFor = videoId;
      if (!(error instanceof SupersededError)) {
        trackLog.e(`load failed: ${describe(error)}`, videoId);
      }
      throw error;
    } finally {
      if (generation === this.generation) this.loading = false;
    }
  }

  private checkCurrent(generation: number) {
    if (generation !== this.generation) throw new SupersededError('Replaced by a newer load');
  }

  /** Starts the track's addon lookup. It runs to an answer, whether or not playback waits for it. */
  private lookUp(meta: TrackMeta): Lookup {
    const abort = new AbortController();
    this.trackAbort = abort;
    const lookup: Lookup = { promise: Promise.resolve(null), settled: false, value: null };
    lookup.promise = addonStreamFor(targetOf(meta), abort.signal)
      .catch((error: unknown) => {
        trackLog.w(`addon lookup failed: ${describe(error)}`);
        return null;
      })
      .then((value) => {
        lookup.settled = true;
        lookup.value = abort.signal.aborted ? null : value;
        return lookup.value;
      });
    return lookup;
  }

  /** Ends whatever the last track was still looking for. */
  private abandonTrack() {
    this.stopWatchingBuffer?.();
    this.stopWatchingBuffer = null;
    this.trackAbort?.abort();
    this.trackAbort = null;
    if (this.onYouTube) endUpgrade(this.onYouTube.videoId);
    this.onYouTube = null;
  }

  /** The addon's copy, played; null when it wouldn't play, so YouTube does (and no second look tries it again). */
  private async playAddon(
    player: shaka.Player,
    videoId: string,
    resolved: ResolvedAddonStream,
    meta: TrackMeta,
    startSec: number,
    autoplay: boolean,
    generation: number,
    started: number,
  ): Promise<LoadedTrack | null> {
    try {
      const track = await this.startAddonStream(player, videoId, resolved, meta, startSec, autoplay, generation);
      trackLog.i(`playing from ${track.client}, ${track.format}, first audio after ${Math.round(performance.now() - started)}ms`, videoId);
      return track;
    } catch (error) {
      if (error instanceof SupersededError) throw error;
      trackLog.w(`${resolved.sourceName} wouldn't play (${describe(error)}); playing from YouTube`, videoId);
      refuseUpgrades(videoId);
      return null;
    }
  }

  /**
   * The second look (QualityUpgrade): a track playing YouTube's own copy is
   * looked for again, and an addon's copy swapped in mid-song when it is the
   * same recording (runtime within the length tolerance of what's playing)
   * and clearly better (worthSwapping). A lossy first upgrade gets one more
   * pass for lossless, with itself as the floor. Each swap is a short break
   * in the audio, so every doubt is a no.
   *
   * [inFlight] is the lookup that lost the race: what it returns is what would
   * have played had it been quicker, so it is waited on rather than repeated.
   *
   * @returns whether a better copy was swapped in.
   */
  private async secondLook(
    videoId: string,
    meta: TrackMeta,
    playingKbps: number | null,
    inFlight: Promise<ResolvedAddonStream | null> | null,
    byHand: boolean,
  ): Promise<boolean> {
    if (!byHand && upgradesRefused(videoId)) return false;
    await ensureAddonsLoaded();
    if (!useAddons.getState().playFromAddons || !activeAddons().length) return false;
    const abort = (this.trackAbort ??= new AbortController());
    let generation = this.generation;
    beginUpgrade(videoId);
    let floor: { kbps: number | null; servedBy: string | null } = { kbps: playingKbps, servedBy: null };
    let swapped = false;
    try {
      for (let pass = 0; pass < 2; pass++) {
        const found = await this.findBetter(videoId, meta, floor, pass === 0 ? inFlight : null, abort.signal);
        if (!found || abort.signal.aborted || generation !== this.generation) return swapped;
        const result = await this.swapIn(videoId, meta, found);
        if (result === 'stopped') return swapped;
        swapped = true;
        if (result === 'merged' || isLossless(found.format) === true) return true;
        generation = this.generation;
        floor = { kbps: found.format.kbps, servedBy: found.configId };
      }
      return swapped;
    } catch (error) {
      trackLog.w(`second look failed: ${describe(error)}`, videoId);
      return swapped;
    } finally {
      endUpgrade(videoId);
    }
  }

  /** A copy that clears the bar against what's playing, or null (QualityUpgrade.lookAgain). */
  private async findBetter(
    videoId: string,
    meta: TrackMeta,
    floor: { kbps: number | null; servedBy: string | null },
    inFlight: Promise<ResolvedAddonStream | null> | null,
    signal: AbortSignal,
  ): Promise<ResolvedAddonStream | null> {
    const playingSec = Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? Math.round(this.audio.duration) : null;
    const durationSec = targetDuration(meta.durationSec, playingSec);
    const slack = lengthSlackSec();
    const refusal = (candidate: ResolvedAddonStream): string | null => {
      if (!sameRecording(candidate.durationSec, durationSec, slack)) {
        return `runs ${candidate.durationSec ?? '?'}s against ${durationSec ?? '?'}s playing, outside ±${slack}s`;
      }
      if (!worthSwapping(candidate.format, floor.kbps)) return `isn't enough better than ${floor.kbps ?? '?'} kbps`;
      return null;
    };
    let exclude = floor.servedBy;
    if (inFlight) {
      const late = await inFlight;
      if (signal.aborted) return null;
      // It ran to an answer with no time limit: nothing there means nothing to find.
      if (!late) return null;
      const why = refusal(late);
      if (!why) return late;
      trackLog.d(`${late.sourceName}'s ${summary(late.format)} ${why}; asking the others`, videoId);
      exclude = late.configId;
    }
    const fresh = await addonStreamFor({ ...targetOf(meta), durationSec }, signal, { exclude });
    if (signal.aborted) return null;
    if (!fresh) {
      trackLog.d(`no better copy of '${meta.title}' on the addons`, videoId);
      return null;
    }
    const why = refusal(fresh);
    if (why) {
      trackLog.d(`${fresh.sourceName}'s ${summary(fresh.format)} ${why}; keeping what's playing`, videoId);
      return null;
    }
    return fresh;
  }

  /** Loads an already-resolved addon stream onto this engine's deck at [startSec]. */
  async loadAddonStream(
    videoId: string,
    stream: ResolvedAddonStream,
    meta: TrackMeta | null,
    startSec: number,
    autoplay: boolean,
  ): Promise<LoadedTrack> {
    const generation = ++this.generation;
    this.loading = true;
    this.abandonTrack();
    try {
      return await this.startAddonStream(await this.ensurePlayer(), videoId, stream, meta, startSec, autoplay, generation);
    } finally {
      if (generation === this.generation) this.loading = false;
    }
  }

  /** Merges or cuts over to [stream] where the track is. Back to YouTube, for good this launch, if it won't play. */
  private async swapIn(videoId: string, meta: TrackMeta, stream: ResolvedAddonStream): Promise<'swapped' | 'merged' | 'stopped'> {
    if (this.onMergeSource) {
      const merged = await this.onMergeSource(videoId, meta, stream);
      if (merged === 'merged') {
        this.onYouTube = null;
        return 'merged';
      }
      if (merged === 'cancelled') return 'stopped';
      if (merged === 'failed') {
        refuseUpgrades(videoId);
        return 'stopped';
      }
    }

    const at = this.audio.currentTime;
    const wasPlaying = !this.audio.paused;
    const generation = ++this.generation;
    this.loading = true;
    trackLog.i(`upgrading to ${summary(stream.format)} from ${stream.sourceName} at ${at.toFixed(1)}s`, videoId);
    try {
      const track = await this.startAddonStream(await this.ensurePlayer(), videoId, stream, meta, at, wasPlaying, generation);
      this.onRecovered(track);
      return 'swapped';
    } catch (error) {
      if (error instanceof SupersededError) return 'stopped';
      trackLog.w(`the upgrade to ${stream.sourceName} wouldn't play (${describe(error)}); back to YouTube`, videoId);
      refuseUpgrades(videoId);
      this.resumeOnYouTube(videoId, meta, at, wasPlaying);
      return 'stopped';
    } finally {
      if (generation === this.generation) this.loading = false;
    }
  }

  /** The same track from YouTube's own copy, where it was. */
  private resumeOnYouTube(videoId: string, meta: TrackMeta | null, at: number, wasPlaying: boolean) {
    this.load(videoId, { startSec: at, autoplay: wasPlaying, meta, youtubeOnly: true })
      .then((track) => this.onRecovered(track))
      .catch((failure: unknown) => {
        if (failure instanceof SupersededError) return;
        void this.stop();
        this.onFatal(videoId, describe(failure), failure instanceof UnplayableError);
      });
  }

  /**
   * "Upgrade quality" (PlaybackService.upgradeQualityNow): the playing track,
   * on YouTube's own copy, looked for again now. Clears a revert and a broken
   * upgrade, and asks the addons afresh rather than replaying cached answers.
   *
   * @returns whether a better copy was swapped in; null when there's nothing to look for.
   */
  async upgradeNow(): Promise<boolean | null> {
    const on = this.onYouTube;
    if (!on || this.loading || useUpgrades.getState().upgrading.includes(on.videoId)) return null;
    unpin(on.videoId);
    allowUpgrades(on.videoId);
    clearAddonLookups();
    trackLog.i('upgrade asked for by hand', on.videoId);
    const swapped = await this.secondLook(on.videoId, on.meta, on.kbps, null, true);
    if (!swapped) noteNothingBetter(on.videoId);
    return swapped;
  }

  /**
   * "Revert to original": the playing substitute back to YouTube's own
   * upload, where it is, and kept there (no lookup or second look) until the
   * listener asks for an upgrade.
   */
  revertToOriginal(): boolean {
    const playing = this.addonPlaying;
    if (!playing || isAddonKey(playing.key) || this.loading) return false;
    pin(playing.key);
    trackLog.i('reverted to the original by hand', playing.key);
    this.resumeOnYouTube(playing.key, playing.meta, this.audio.currentTime, !this.audio.paused);
    return true;
  }

  /**
   * An addon's stream through Shaka: a DASH or HLS manifest, or a plain file
   * (src= on the element). Every request goes through bitchord-media:// on
   * the desktop app. Refused when it's far shorter than the recording: an
   * addon's 30-second preview under a full-length row.
   */
  private async startAddonStream(
    player: shaka.Player,
    key: string,
    resolved: ResolvedAddonStream,
    meta: TrackMeta | null,
    startSec: number,
    autoplay: boolean,
    generation: number,
  ): Promise<LoadedTrack> {
    await player.unload();
    this.adapter?.dispose();
    this.adapter = null;
    this.current = null;
    this.direct = null;
    // The SABR adapter's dispose() unregisters Shaka's http(s) schemes; the addon's go through ours too.
    for (const scheme of ['http', 'https', MEDIA_SCHEME]) {
      shaka.net.NetworkingEngine.registerScheme(scheme, shaka.net.HttpFetchPlugin.parse, shaka.net.NetworkingEngine.PluginPriority.FALLBACK);
    }
    this.proxyMedia = true;
    this.onYouTube = null;
    this.addonPlaying = { key, meta, retried: this.addonPlaying?.key === key ? this.addonPlaying.retried : false };

    await timed(`${resolved.sourceName} load`, key, () =>
      player.load(proxied(resolved.url), startSec, mimeTypeFor(resolved.transport, resolved.format.codec)),
    );
    this.checkCurrent(generation);

    const length = Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : player.seekRange().end;
    const expected = meta?.durationSec ?? resolved.durationSec;
    if (expected && length > 0 && length < expected - lengthSlackSec()) {
      await player.unload();
      throw new Error(`the stream is ${Math.round(length)}s, too short for a ${expected}s recording (a preview?)`);
    }

    // A manifest offering several renditions: the richest one.
    const variants = player.getVariantTracks();
    const best = [...variants].sort((a, b) => (b.audioBandwidth ?? b.bandwidth) - (a.audioBandwidth ?? a.bandwidth))[0];
    if (best && !best.active) player.selectVariantTrack(best, true);
    const variant = best ?? variants.find((t) => t.active) ?? null;

    if (autoplay) {
      await this.audio.play().catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          trackLog.w('autoplay was blocked by the browser; waiting for a tap', key);
        } else throw error;
      });
    }
    await this.firstAudio(generation);

    const { format } = resolved;
    return {
      videoId: key,
      title: meta?.title ?? '',
      author: meta?.artist ?? '',
      durationSec: expected ?? Math.round(length),
      thumbnails: meta?.artworkUrl ? [{ url: meta.artworkUrl, width: 0, height: 0 }] : [],
      client: resolved.sourceName,
      addon: { configId: resolved.configId, name: resolved.sourceName },
      format: summary(format),
      stream: {
        codec: format.codec?.toUpperCase() ?? codecName(variant?.audioCodec ?? null),
        itag: null,
        bitrateKbps: format.kbps ?? (variant ? Math.round((variant.audioBandwidth ?? variant.bandwidth) / 1000) || null : null),
        sampleRateHz: format.sampleRateHz ?? variant?.audioSamplingRate ?? null,
        channels: variant?.channelsCount ?? null,
        bitDepth: format.bitDepth,
        mode: 'addon',
      },
      loudnessDb: null,
    };
  }

  /**
   * The addon stream stopped mid-track (an expired URL, a CDN refusing): a
   * picked addon row asks its addon once more for a fresh URL; a YouTube
   * track carries on from YouTube where it stopped.
   */
  private recoverAddon(error: shaka.util.Error) {
    const playing = this.addonPlaying;
    if (!playing || this.loading || error.severity !== shaka.util.Error.Severity.CRITICAL) return;
    trackLog.w(`addon stream failed: ${describe(error)}`, playing.key);
    const resumeAt = this.audio.currentTime;
    const wasPlaying = !this.audio.paused;
    const picked = isAddonKey(playing.key);
    if (picked && playing.retried) {
      this.addonPlaying = null;
      void this.stop();
      this.onFatal(playing.key, describe(error), false);
      return;
    }
    this.addonPlaying = picked ? { ...playing, retried: true } : null;
    // A substitute that broke isn't offered again this launch (refuseUpgrades).
    if (!picked) refuseUpgrades(playing.key);
    const reload: Promise<LoadedTrack> = picked
      ? streamForKey(playing.key, { fresh: true }).then(async (resolved) => {
          if (!resolved) throw new UnplayableError('The addon has no stream for this track');
          const generation = ++this.generation;
          return this.startAddonStream(await this.ensurePlayer(), playing.key, resolved, playing.meta, resumeAt, wasPlaying, generation);
        })
      : this.load(playing.key, { startSec: resumeAt, autoplay: wasPlaying, meta: playing.meta, youtubeOnly: true });
    reload
      .then((track) => this.onRecovered(track))
      .catch((failure: unknown) => {
        if (failure instanceof SupersededError) return;
        void this.stop();
        this.onFatal(playing.key, describe(failure), failure instanceof UnplayableError);
      });
  }

  private async startStream(
    player: shaka.Player | null,
    resolved: ResolvedPlayer,
    startSec: number,
    autoplay: boolean,
    generation: number,
  ): Promise<LoadedTrack> {
    const { videoId, client, info, signed } = resolved;
    await player?.unload(!config.ios);
    this.checkCurrent(generation);
    this.adapter?.dispose();
    this.adapter = null;
    this.current = { videoId, client, signed };
    this.direct = null;
    this.proxyMedia = false;
    this.addonPlaying = null;

    const direct = hasDirectAudio(info) || (config.ios && !!info.streaming_data?.hls_manifest_url);
    const mode = direct ? 'direct' : 'SABR';
    let selected: SelectedAudio;
    if (config.ios) {
      // Use native audio in both cases so the lock screen keeps working.
      if (!direct) throw new Error(`${client} offers SABR only, which needs Media Source Extensions`);
      selected = await this.loadIosAudio(player, resolved, startSec, generation, autoplay);
    } else {
      if (!player) throw new Error('Missing media player');
      const manifest = direct ? await this.directManifest(resolved) : await this.sabrManifest(player, resolved);
      this.checkCurrent(generation);
      await timed(`${client} ${mode} load`, videoId, () =>
        player.load(`data:application/dash+xml;base64,${btoa(manifest)}`, startSec, 'application/dash+xml'),
      );
      this.checkCurrent(generation);
      selected = this.selectAudio(player);
    }
    const format = `${selected.label} ${mode}`;
    if (direct) this.direct = resolved;

    if (autoplay && !this.native) {
      const playing = selected.earlyPlay ?? this.audio.play();
      await (config.ios ? startup(playing, 'audio playback') : playing).catch((error: unknown) => {
        // Autoplay without a gesture is refused; the track is loaded and the
        // play button will start it.
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          trackLog.w('autoplay was blocked by the browser; waiting for a tap', videoId);
          autoplay = false;
        } else if (selected.earlyPlay && error instanceof DOMException && error.name === 'AbortError' && !this.audio.error) {
          // A pause cancels the first play(). By the time Shaka completes,
          // the listener may have started the element again. Follow its
          // current state and wait for data below without issuing a third play.
          this.checkCurrent(generation);
          autoplay = !this.audio.paused;
        } else throw error;
      });
      this.checkCurrent(generation);
    }
    // iOS WebKit buffers past the metadata only once asked to play, so a
    // track loaded paused (the sleep timer's "after this song") would never
    // reach canplay and fail after the timeout.
    if (!this.native) await this.firstAudio(generation, config.ios && !autoplay);

    const basic = info.basic_info;
    return {
      videoId,
      title: basic.title ?? '',
      author: basic.author ?? '',
      durationSec: basic.duration ?? Math.round(player?.seekRange().end ?? this.audio.duration),
      thumbnails: [...(basic.thumbnail ?? [])]
        .map((t) => ({ url: t.url, width: t.width, height: t.height }))
        .sort((a, b) => b.width - a.width),
      client,
      addon: null,
      format,
      stream: { ...selected.stats, mode },
      loudnessDb: info.player_config?.audio_config?.loudness_db ?? null,
    };
  }

  /**
   * A plain DASH manifest over the response's own audio URLs, which Shaka
   * fetches by byte range. This is how Android plays YouTube: InnerTubeX runs
   * with SABR off and plays the direct URLs a client like VISIONOS returns.
   * YouTube.js deciphers each URL (signature and n parameter) with the player
   * script while rendering the manifest.
   */
  private async directManifest({ videoId, client, info }: ResolvedPlayer): Promise<string> {
    // The SABR adapter's dispose() unregisters Shaka's http(s) schemes
    // outright; put Shaka's own fetch plugin back before a plain load.
    for (const scheme of ['http', 'https']) {
      shaka.net.NetworkingEngine.registerScheme(
        scheme,
        shaka.net.HttpFetchPlugin.parse,
        shaka.net.NetworkingEngine.PluginPriority.FALLBACK,
      );
    }
    // BotGuard clients attach the streaming token to every media URL, as
    // InnerTubeX does on Android (`pot`, bound to the videoId).
    const pot = usesWebPo(client) ? await botguard.mint(videoId) : undefined;
    return info.toDash({
      format_filter: (format) => format.has_video || !format.has_audio,
      url_transformer: (url) => {
        if (pot) url.searchParams.set('pot', pot);
        return url;
      },
      manifest_options: { include_thumbnails: false },
    });
  }

  /** Prefer the server's segmented AAC stream. Plain AAC remains available
   * when a response has no usable audio-only HLS playlist. */
  private async loadIosAudio(
    player: shaka.Player | null,
    { videoId, client, info, yt, preparedAudio, signed }: ResolvedPlayer,
    startSec: number,
    generation: number,
    autoplay: boolean,
  ): Promise<SelectedAudio> {
    if (!this.native) requestPlaybackSession();
    const loadNative = async (url: string) => {
      const revision = await this.routeRevision;
      this.checkCurrent(generation);
      const source = { videoId, client, signed, ...(this.native?.ownsQueue && nativeAccount(ytAuthSnapshot())) };
      return startup(this.native!.load(url, startSec, info.basic_info?.duration ?? 0, source, revision, this.readQueue?.()), 'iOS audio playback');
    };
    const master = info.streaming_data?.hls_manifest_url;
    if (master && (this.native || this.audio.canPlayType(HLS_MIME))) {
      const playlist = await timed('audio playlist', videoId, async () => {
        if (preparedAudio) {
          this.trackAbort = preparedAudio.controller;
          const url = await preparedAudio.playlist;
          this.checkCurrent(generation);
          if (url) return url;
          // A speculative fetch can time out even after Play has taken it.
          // Give the foreground request its own signal. Access errors above
          // are thrown, so they never trigger this retry or the file path.
        }
        this.trackAbort = new AbortController();
        return iosAudioPlaylist(master, this.trackAbort);
      });
      this.checkCurrent(generation);
      if (playlist) {
        const stats = { codec: 'AAC', itag: null, bitrateKbps: null, sampleRateHz: null, channels: null };
        if (!player) {
          await timed(`${client} AVPlayer HLS load`, videoId, () => loadNative(playlist));
          this.checkCurrent(generation);
          return { label: 'HLS AAC', stats };
        }
        // Shaka waits at least 500 ms after metadata for native HLS captions.
        // For audio from the beginning, let WebKit buffer and play during
        // that wait. A resume must let Shaka seek first. Never play the old
        // source or a song that has since been replaced.
        let earlyPlay: Promise<void> | undefined;
        const start = () => {
          if (generation !== this.generation || this.audio.src !== playlist || earlyPlay) return;
          earlyPlay = this.audio.play();
          // Observe an early rejection until startStream awaits the same
          // promise, including the browser's normal NotAllowedError handling.
          void earlyPlay.catch(() => {});
        };
        if (autoplay && startSec === 0) this.audio.addEventListener('loadstart', start);
        try {
          await timed(`${client} HLS load`, videoId, () => startup(player.load(playlist, startSec, HLS_MIME), 'HLS metadata'));
        } finally {
          this.audio.removeEventListener('loadstart', start);
        }
        this.checkCurrent(generation);
        return {
          label: 'HLS AAC',
          earlyPlay,
          stats,
        };
      }
    }
    const format = plainAudioFormat(info);
    if (!format) throw new Error(`${client} has no AAC rendition to play as a file`);
    const url = new URL(await format.decipher(yt.session.player));
    const pot = usesWebPo(client) ? await botguard.mint(videoId) : undefined;
    if (pot) url.searchParams.set('pot', pot);
    this.checkCurrent(generation);
    // Shaka's src= load waits for the element's metadata with no end of its
    // own: a file that never answers would hold the track (and everything
    // after it) at "loading" forever. The next load or stop cancels it.
    await timed(`${client} file load`, videoId, () =>
      player ? startup(player.load(url.toString(), startSec, 'audio/mp4'), 'file metadata') : loadNative(url.toString()),
    );
    this.checkCurrent(generation);
    const kbps = Math.round((format.average_bitrate ?? format.bitrate) / 1000) || null;
    return {
      label: `${format.itag} mp4a ${kbps ?? '?'}kbps file`,
      stats: {
        codec: 'AAC',
        itag: String(format.itag),
        bitrateKbps: kbps,
        sampleRateHz: format.audio_sample_rate ?? null,
        channels: format.audio_channels ?? null,
      },
    };
  }

  /**
   * The playing track's picture, if it's a music video: its video-only
   * renditions from the same response, as a DASH manifest for a second,
   * muted player. Null for a song (YouTube's square art track), for a track
   * that streams over SABR, and while nothing is loaded.
   *
   * [height] keeps only the renditions of that height, which is how a picked
   * quality is held: Shaka would otherwise drop every codec but the preferred
   * one (StreamUtils.chooseCodecsAndFilterManifest), and YouTube's H.264
   * ladder stops at 1080p, so 1440p and 2160p are only reachable with the
   * manifest cut down to them.
   */
  async videoStream(height: number | null = null, maxHeight: number | null = null): Promise<VideoStream | null> {
    const resolved = this.direct;
    // The picture is a DASH stream for a second Shaka player, which needs
    // Media Source Extensions; the iOS app plays the song without it.
    if (!resolved || config.ios) return null;
    const { videoId, client, info } = resolved;
    const pictures = (info.streaming_data?.adaptive_formats ?? []).filter(
      (f) => f.has_video && !f.has_audio && f.width && f.height && (f.url || f.signature_cipher || f.cipher),
    );
    const largest = pictures.sort((a, b) => b.width! * b.height! - a.width! * a.height!)[0];
    if (!largest || largest.width! / largest.height! < MIN_VIDEO_ASPECT) return null;
    const heights = [...new Set(pictures.map((f) => f.height!))].sort((a, b) => b - a);
    let wanted = height !== null && heights.includes(height) ? height : null;
    if (wanted === null && maxHeight !== null && heights.length > 0) {
      const capped = heights.filter((h) => h <= maxHeight);
      wanted = capped.length > 0 ? capped[0]! : heights[heights.length - 1]!;
    }
    const pot = usesWebPo(client) ? await botguard.mint(videoId) : undefined;
    const manifest = await info.toDash({
      // YouTube.js drops the formats this returns true for.
      format_filter: (format) => !format.has_video || format.has_audio || (wanted !== null && format.height !== wanted),
      url_transformer: (url) => {
        if (pot) url.searchParams.set('pot', pot);
        return url;
      },
      manifest_options: { include_thumbnails: false },
    });
    return { videoId, manifest, aspect: largest.width! / largest.height!, heights };
  }

  /** The SABR session: googlevideo's adapter in front of Shaka (Kira, googlevideo's example). */
  private async sabrManifest(player: shaka.Player, { videoId, client, info, yt }: ResolvedPlayer): Promise<string> {
    const streaming = info.streaming_data!;
    const sessionClient = yt.session.context.client;
    // Kira and googlevideo's example describe the session's own client here.
    const adapter = new SabrStreamingAdapter({
      playerAdapter: new ShakaPlayerAdapter(),
      clientInfo: {
        osName: sessionClient.osName,
        osVersion: sessionClient.osVersion,
        clientName: parseInt(Constants.CLIENT_NAME_IDS[sessionClient.clientName as keyof typeof Constants.CLIENT_NAME_IDS]),
        clientVersion: sessionClient.clientVersion,
      },
    });

    // The GVS token is bound to the videoId. A cold-start token answers at
    // once and the real one is minted in the background, so a VOD never
    // waits on BotGuard (Kira).
    const coldStart = await botguard.coldStartToken(videoId);
    let webPoToken: string | undefined;
    let minting = false;
    adapter.onMintPoToken(async () => {
      if (!webPoToken && !minting) {
        minting = true;
        void botguard.mint(videoId).then((token) => {
          webPoToken = token;
          minting = false;
        });
      }
      return webPoToken ?? coldStart;
    });

    adapter.onReloadPlayerResponse(async (reloadContext) => {
      trackLog.d(`SABR asked for a fresh player response (${client})`, videoId);
      const response = await playerRequest(yt, videoId, client, reloadContext);
      const reloaded = new YT.VideoInfo([response], yt.actions, Utils.generateRandomString(16));
      adapter.setStreamingURL(await yt.session.player!.decipher(reloaded.streaming_data?.server_abr_streaming_url));
      adapter.setUstreamerConfig(
        (reloaded.player_config ?? info.player_config)?.media_common_config.media_ustreamer_request_config
          ?.video_playback_ustreamer_config,
      );
    });

    adapter.attach(player);
    this.adapter = adapter;

    adapter.setStreamingURL(await yt.session.player!.decipher(streaming.server_abr_streaming_url));
    adapter.setUstreamerConfig(info.player_config?.media_common_config.media_ustreamer_request_config?.video_playback_ustreamer_config);
    adapter.setServerAbrFormats(streaming.adaptive_formats.map(buildSabrFormat));

    return info.toDash({
      manifest_options: { is_sabr: true, captions_format: 'vtt', include_thumbnails: false },
    });
  }

  /** Picks Opus 251 (else AAC 140): the preferred codec's highest bitrate, avoiding DRC renditions. */
  private selectAudio(player: shaka.Player): { label: string; stats: Omit<StreamStats, 'mode'> } {
    const tracks = player.getVariantTracks().filter((t) => !/drc/i.test(t.originalAudioId ?? ''));
    const statsOf = (t: shaka.extern.Track) => ({
      codec: codecName(t.audioCodec),
      itag: (t.originalAudioId ?? '').split('-')[0] || null,
      bitrateKbps: Math.round((t.audioBandwidth ?? t.bandwidth) / 1000) || null,
      sampleRateHz: t.audioSamplingRate,
      channels: t.channelsCount,
    });
    for (const codec of this.preferredCodecs) {
      const best = tracks
        .filter((t) => t.audioCodec?.startsWith(codec))
        .sort((a, b) => (b.audioBandwidth ?? b.bandwidth) - (a.audioBandwidth ?? a.bandwidth))[0];
      if (best) {
        if (!best.active) player.selectVariantTrack(best, true);
        const itag = (best.originalAudioId ?? '').split('-')[0];
        return { label: `${itag} ${codec} ${Math.round((best.audioBandwidth ?? best.bandwidth) / 1000)}kbps`, stats: statsOf(best) };
      }
    }
    const active = player.getVariantTracks().find((t) => t.active);
    return active
      ? { label: `${active.originalAudioId} ${active.audioCodec}`, stats: statsOf(active) }
      : { label: 'unknown', stats: { codec: null, itag: null, bitrateKbps: null, sampleRateHz: null, channels: null } };
  }

  /** Resolves once the element has data to play (or only its metadata, with [metadataOnly]), or rejects after the timeout. */
  private firstAudio(generation: number, metadataOnly = false): Promise<void> {
    const audio = this.audio;
    const event = metadataOnly ? 'loadedmetadata' : 'canplay';
    if (audio.readyState >= (metadataOnly ? HTMLMediaElement.HAVE_METADATA : HTMLMediaElement.HAVE_FUTURE_DATA)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        audio.removeEventListener(event, done);
        if (generation !== this.generation) reject(new SupersededError('Replaced by a newer load'));
        else resolve();
      };
      const timer = setTimeout(() => {
        audio.removeEventListener(event, done);
        reject(new Error(`no audio within ${FIRST_AUDIO_TIMEOUT_MS / 1000}s`));
      }, FIRST_AUDIO_TIMEOUT_MS);
      audio.addEventListener(event, done);
    });
  }

  /**
   * Stop on access refusals on iOS. Other players can move to the next
   * client. Ordinary streaming interruptions use the failure callback.
   */
  private onShakaError(error: shaka.util.Error) {
    if (this.addonPlaying) return this.recoverAddon(error);
    const current = this.current;
    const line = `Shaka error ${error.code} (severity ${error.severity}): ${describe(error)}`;
    if (config.ios && isRefusal(error)) {
      if (this.loading || !current) return;
      const position = this.audio.currentTime;
      void this.stop();
      this.onFatal(current.videoId, 'YouTube declined the audio request. Try again later.', false, position);
      return;
    }
    if (config.ios && error.code === shaka.util.Error.Code.VIDEO_ERROR) return this.recoverPlainFile(line);
    if (!isRefusal(error)) {
      trackLog.d(line, current?.videoId ?? null);
      return;
    }
    trackLog.w(line, current?.videoId ?? null);
    if (this.loading || !current || error.severity !== shaka.util.Error.Severity.CRITICAL) return;
    // Recover once per track and client; later errors from the same stream are echoes.
    this.current = null;
    excludeClient(current.videoId, current.client, `stream error ${error.code}`, current.signed);
    const resumeAt = this.audio.currentTime;
    const wasPlaying = !this.audio.paused;
    this.load(current.videoId, { startSec: resumeAt, autoplay: wasPlaying })
      .then((track) => this.onRecovered(track))
      .catch((failure: unknown) => {
        if (failure instanceof SupersededError) return;
        void this.stop();
        this.onFatal(current.videoId, describe(failure), failure instanceof UnplayableError);
      });
  }

  /** When the iOS plain file last failed, per track: a few fresh URLs, not endless ones. */
  private plainFileFailures: { videoId: string; at: number[] } | null = null;

  /**
   * The iOS app's plain file failed on the element: the URL expired (a long
   * pause), went with the address it was bound to (Wi-Fi to cellular), or
   * the connection dropped. Not a refusal, and there is no other client to
   * move to, so the same client is asked for a fresh URL and the track picks
   * up where it stopped, once the network is back.
   */
  private recoverPlainFile(line: string) {
    const current = this.current;
    trackLog.w(line, current?.videoId ?? null);
    if (this.loading || !current) return;
    this.current = null;
    const now = Date.now();
    const recent = this.plainFileFailures?.videoId === current.videoId ? this.plainFileFailures.at.filter((t) => now - t < PLAIN_FILE_RETRY_WINDOW_MS) : [];
    recent.push(now);
    this.plainFileFailures = { videoId: current.videoId, at: recent };
    if (recent.length > PLAIN_FILE_RETRIES) {
      const position = this.audio.currentTime;
      void this.stop();
      this.onFatal(current.videoId, 'The stream kept stopping. Check your connection and try again.', false, position);
      return;
    }
    trackLog.i(`stream failed (${recent.length} of ${PLAIN_FILE_RETRIES}); asking for a fresh URL`, current.videoId);
    void this.reloadPlainFile(current.videoId, this.audio.currentTime, !this.audio.paused, this.generation);
  }

  /**
   * Loads [videoId] again from [resumeAt], a few times with a pause between
   * (a network handing over from Wi-Fi to cellular fails the first request or
   * two while `navigator.onLine` says all is well), each once the device is
   * online. Gives up quietly the moment any other load takes the engine, so a
   * late failure here never stops the track that came after.
   */
  private async reloadPlainFile(videoId: string, resumeAt: number, wasPlaying: boolean, generation: number): Promise<void> {
    // One route for the whole recovery. There may be no AVPlayer to pause
    // if headphones are removed during the delay between two attempts.
    const routeRevision = this.native ? audioBridge()?.audioRouteRevision?.().catch(() => -1) : undefined;
    let failure: unknown = null;
    for (const [attempt, pause] of PLAIN_FILE_RELOAD_PAUSES_MS.entries()) {
      if (pause) await sleep(pause);
      await untilOnline(ONLINE_WAIT_MS);
      if (generation !== this.generation) return;
      const load = this.load(videoId, { startSec: resumeAt, autoplay: wasPlaying, recovering: true, routeRevision });
      // The load's own number: anything after it is someone else's.
      generation = this.generation;
      try {
        this.onRecovered(await load);
        return;
      } catch (error) {
        if (error instanceof SupersededError || generation !== this.generation) return;
        failure = error;
        if (error instanceof UnplayableError || isYouTubeAccessDenied(error)) break;
        trackLog.w(`fresh URL attempt ${attempt + 1} of ${PLAIN_FILE_RELOAD_PAUSES_MS.length} failed: ${describe(error)}`, videoId);
      }
    }
    void this.stop();
    this.onFatal(videoId, describe(failure), failure instanceof UnplayableError, resumeAt);
  }

  async stop(): Promise<void> {
    this.generation++;
    this.abandonTrack();
    this.current = null;
    this.direct = null;
    this.addonPlaying = null;
    this.readQueue = undefined;
    this.native?.stop();
    await this.player?.unload(!config.ios);
    this.adapter?.dispose();
    this.adapter = null;
    collectGarbage();
  }
}

function nativeAccount(auth: ReturnType<typeof ytAuthSnapshot>) {
  const historyProfile = confirmedYtIdentity();
  return {
    hasAccount: auth.signedIn,
    ...(auth.signedIn && auth.active && { channelId: auth.active.id }),
    ...(auth.signedIn && auth.active?.profileId && { playbackProfile: auth.active.profileId }),
    ...(historyProfile && { historyProfile }),
  };
}

function nativeTrack(videoId: string, metadata?: NativeMetadata, meta?: TrackMeta | null): LoadedTrack {
  const artwork = metadata?.artwork || meta?.artworkUrl;
  return {
    videoId, client: 'VISIONOS', addon: null,
    title: meta?.title || metadata?.title || '',
    author: meta?.artist || metadata?.artist || '',
    durationSec: metadata?.duration || meta?.durationSec || 0,
    thumbnails: artwork ? [{ url: artwork, width: 0, height: 0 }] : [],
    format: metadata?.format ? metadata.format + ' direct' : 'AAC direct',
    stream: { mode: 'direct', codec: 'AAC', itag: null, bitrateKbps: null, sampleRateHz: null, channels: null },
    loudnessDb: null,
  };
}

/** The codec under its usual name rather than its RFC 6381 string (the phone's codecLabel). */
function codecName(codec: string | null): string | null {
  if (!codec) return null;
  if (codec.startsWith('opus')) return 'Opus';
  if (codec.startsWith('mp4a')) return 'AAC';
  if (codec.startsWith('ec-3')) return 'E-AC-3';
  if (codec.startsWith('ac-3')) return 'AC-3';
  return codec.toUpperCase();
}

/** Whether the response carries audio URLs to fetch directly (VISIONOS does; the web clients only offer SABR). */
function hasDirectAudio(info: YT.VideoInfo): boolean {
  return !!info.streaming_data?.adaptive_formats?.some((f) => f.has_audio && !f.has_video && (f.url || f.signature_cipher || f.cipher));
}

/**
 * The iOS app's plain file: the best AAC (mp4a) audio-only rendition in the
 * original language, never a DRC (loudness-compressed) one. AVFoundation
 * can't play YouTube's Opus, which comes in WebM.
 */
function plainAudioFormat(info: YT.VideoInfo) {
  const formats = (info.streaming_data?.adaptive_formats ?? []).filter(
    (f) =>
      f.has_audio &&
      !f.has_video &&
      f.mime_type.startsWith('audio/mp4') &&
      !f.is_drc &&
      !/drc/i.test(f.xtags ?? '') &&
      (f.url || f.signature_cipher || f.cipher),
  );
  const original = formats.filter((f) => !f.audio_track || f.audio_track.audio_is_default);
  return (original.length ? original : formats).sort((a, b) => b.bitrate - a.bitrate)[0] ?? null;
}

/** googlevideo saying no to this client, as opposed to pacing or a network blip. */
function isRefusal(error: shaka.util.Error): boolean {
  if (config.ios && isYouTubeAccessDenied(error)) return true;
  const status = error.data?.[1];
  if (error.code === shaka.util.Error.Code.BAD_HTTP_STATUS && (status === 401 || status === 403 || (config.ios && status === 429))) return true;
  // The adapter's "Server streaming error": stream protection status 3, a token is required.
  return error.code === shaka.util.Error.Code.HTTP_ERROR && error.data?.[0] === 'Server streaming error';
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class StartupTimeout extends Error {}

/** WebKit can leave both src= metadata and play() pending indefinitely. */
async function startup(task: Promise<unknown>, stage: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StartupTimeout(`Timed out waiting for ${stage}. Check your connection and try again.`)), FIRST_AUDIO_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The iOS plain file: fresh URLs per track within the window below, before the track counts as failed. */
const PLAIN_FILE_RETRIES = 3;
const PLAIN_FILE_RETRY_WINDOW_MS = 2 * 60_000;
/** One recovery's loads, and the pause before each. */
const PLAIN_FILE_RELOAD_PAUSES_MS = [0, 1_500, 4_000, 8_000];
/** How long a failed stream waits for the network to come back before asking again anyway. */
const ONLINE_WAIT_MS = 30_000;

/** Resolves when the device is online, or after [ms] regardless. */
function untilOnline(ms: number): Promise<void> {
  if (navigator.onLine) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      removeEventListener('online', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    addEventListener('online', done);
  });
}

function describe(error: unknown): string {
  if (error instanceof shaka.util.Error) {
    const detail = error.data?.[1];
    const status = typeof detail === 'number' ? ` HTTP ${detail}` : detail instanceof Error ? ` (${detail.message})` : '';
    const uri = typeof error.data?.[0] === 'string' ? ` ${error.data[0].slice(0, 80)}` : '';
    return `Shaka ${error.code}${status}${uri}`;
  }
  return error instanceof Error ? error.message : String(error);
}
