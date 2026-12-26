import { MediaAccessError } from './iosAudio';
import type { PlayerClientName } from './resolver';
import type { NativeMetadata, NativeQueue, NativeSelection } from './nativeQueue';

type Source = {
  videoId: string; client: PlayerClientName; signed: boolean;
  hasAccount?: boolean; channelId?: string; playbackProfile?: string; historyProfile?: string;
} & Partial<Omit<NativeMetadata, 'duration'>>;
export type DetachedAudio = Source & Pick<AudioEvent, 'id' | 'position' | 'duration' | 'paused' | 'revision' | 'routeRevision'> &
  Partial<NativeQueue> & { sequence?: number; heardCurrent?: boolean; playedEntryIds?: string[]; playedEntries?: NativeQueue['entries'] };

// Events and detached snapshots can also contain an entire playlist. Keep
// only the display fields on the audio clock once those rows reach the store.
function metadataOf({ title, artist, artwork, duration, format }: NativeMetadata): NativeMetadata {
  return { title, artist, artwork, duration, format };
}

export class NativePlaybackError extends Error {
  constructor(
    message: string,
    readonly verification = false,
    readonly unsupportedFormat = false,
    readonly routeRevision?: number,
  ) {
    super(message);
    this.name = verification ? 'VerificationRequiredError' : 'NativePlaybackError';
  }
}

interface AudioEvent extends Partial<NativeSelection> {
  id: string;
  event: 'ready' | 'playing' | 'pause' | 'waiting' | 'time' | 'seeked' | 'ended' | 'error' | 'next' | 'previous' | 'resume' | 'restart' | 'transition' | 'radioDenied';
  position: number;
  duration: number;
  paused: boolean;
  revision: number;
  sequence?: number;
  terminal?: boolean;
  radioDenied?: boolean;
  radioRevision?: number;
  verification?: boolean;
  accessDenied?: boolean;
  unsupportedFormat?: boolean;
  status?: number;
  message?: string;
  sleepAfterTrack?: boolean;
  sleepEndsAt?: number;
  routeRevision?: number;
}

interface AudioBridge {
  nativeQueue?: boolean;
  audioRouteRevision?(): Promise<number>;
  detachedAudio?(): Promise<DetachedAudio | null>;
  audio(params: Record<string, unknown>): Promise<void | DetachedAudio>;
  onAudio(listener: (event: AudioEvent) => void): () => void;
}

export function audioBridge(): AudioBridge | undefined {
  if (typeof window === 'undefined') return;
  const bridge = (window as Window & { bitchordIOS?: AudioBridge }).bitchordIOS;
  return typeof bridge?.audio === 'function' && typeof bridge.onAudio === 'function' ? bridge : undefined;
}

/**
 * One adapter per deck. The detached element is only an event target for
 * the queue, lyrics and scrubber. Never put a src on it or start WebKit's
 * player alongside AVPlayer. No changes to other audio or DOM prototypes.
 */
export class NativeAudio {
  private id = '';
  private entryId?: string;
  private videoId?: string;
  private sequence = 0;
  private routeRevision?: number;
  onRestart?: () => void;
  onRadioDenied?: (revision: number) => void;
  metadataFromPlayer?: NativeMetadata;
  onTransition?: (selection: NativeSelection) => void;
  onQueueUpdate?: (selection: NativeSelection) => void;
  onReady?: (metadata: NativeMetadata) => void;

  get outputRevision(): number | undefined { return this.routeRevision; }

  get ownsQueue(): boolean {
    return !!this.bridge.nativeQueue;
  }

  /** A URL refresh or automatic advance keeps the session ID. The sequence
   * identifies the item within the session, even for repeat-one. */
  publish(queue: NativeQueue | undefined) {
    if (!this.ownsQueue || !this.id || !queue || (this.entryId && this.entryId !== queue.entryId)) return;
    // A Music Only switch keeps the entry but loads a different recording.
    // Swift accepts edits only for this session's current pair of IDs.
    if (queue.entries.find((row) => row.entryId === queue.entryId)?.videoId !== this.videoId) return;
    this.entryId = queue.entryId;
    void this.send('queue', queue);
  }

  skip(action: 'next' | 'previous'): boolean {
    if (!this.ownsQueue || !this.id || !this.entryId) return false;
    // Two rapid Next taps intentionally address two successive items.
    void this.send(action, this.routeRevision === undefined ? {} : { routeRevision: this.routeRevision }, false);
    return true;
  }

  private unsubscribe?: () => void;
  private pending?: { resolve(): void; reject(reason: Error): void };
  private position = 0;
  private duration = 0;
  private tick = 0;
  private moving = false;
  private paused = true;
  private ended = false;
  private seeking = false;
  private ready = false;
  private failed = false;
  // Ignore outdated events for this selection, but never reuse a command
  // number across selections, even while a pause is still in flight.
  private revision = 0;
  private issuedRevision = 0;
  private selecting = false;
  private pendingSeek?: number;

  constructor(
    private readonly element: HTMLAudioElement,
    private readonly bridge: AudioBridge,
    private readonly onFailure: (error: Error) => void,
  ) {
    Object.defineProperties(element, {
      play: { value: () => this.transport(false) },
      pause: { value: () => { void this.transport(true); } },
      paused: { get: () => this.paused },
      ended: { get: () => this.ended },
      seeking: { get: () => this.seeking },
      duration: { get: () => this.duration },
      readyState: { get: () => this.moving ? element.HAVE_ENOUGH_DATA : this.ready ? element.HAVE_METADATA : element.HAVE_NOTHING },
      currentTime: { get: () => this.time(), set: (sec: number) => this.seek(sec) },
    });
  }

  private time() {
    // Smooth the scrubber between native ticks. Never invent progress if the
    // native clock stalls, or treat time elapsed off screen as audio played.
    const delta = this.moving && !this.seeking ? Math.min(1, (performance.now() - this.tick) / 1000) : 0;
    return Math.min(this.duration || Infinity, this.position + delta);
  }

  private emit(name: string) {
    this.element.dispatchEvent(new Event(name));
  }

  /** Detach the old clock before resolving a new song. During a refresh
   * the old player is still the source of pause and route-change events. */
  select(autoplay: boolean, startSec = 0) {
    this.stop();
    this.position = startSec;
    this.selecting = true;
    this.paused = !autoplay;
  }

  confirmProfile(profile: string) {
    if (this.id && this.ownsQueue) void this.send('profile', { profile }, false);
  }

  acknowledgePlay(entryId: string) {
    if (this.id && this.ownsQueue && entryId === this.entryId) void this.send('heard', { entryId });
  }

  /** A lock-screen command may change the queue while WebKit loads the
   * engine. Subscribe first, then hydrate from the atomic handoff reply
   * before delivering any in-flight events to the new document. */
  async attach(snapshot: DetachedAudio, hydrate?: (latest: DetachedAudio) => void) {
    if (this.id === snapshot.id) return;
    this.id = snapshot.id;
    let buffered: AudioEvent[] | undefined = hydrate ? [] : undefined;
    this.unsubscribe = this.bridge.onAudio((event) => {
      if (buffered) buffered.push(event);
      else this.receive(event);
    });
    if (hydrate) {
      const latest = await this.bridge.audio({ action: 'attach', id: snapshot.id, sequence: snapshot.sequence ?? 0 })
        .catch((error: unknown) => {
          if (this.id === snapshot.id) {
            this.unsubscribe?.();
            this.unsubscribe = undefined;
            this.id = '';
          }
          throw error;
        });
      if (this.id !== snapshot.id) return;
      if (latest && latest.id === snapshot.id) snapshot = latest;
    }
    this.sequence = snapshot.sequence ?? 0;
    this.routeRevision = snapshot.routeRevision;
    this.entryId = snapshot.entryId;
    this.videoId = snapshot.videoId;
    this.metadataFromPlayer = metadataOf(snapshot);
    this.revision = this.issuedRevision = snapshot.revision;
    this.position = snapshot.position;
    this.duration = snapshot.duration;
    this.paused = snapshot.paused;
    this.ready = true;
    if (!hydrate) return this.send('attach');
    hydrate(snapshot);
    const events = buffered;
    buffered = undefined;
    for (const event of events ?? []) this.receive(event);
  }

  load(url: string | null, position: number, duration: number, source: Source, routeRevision?: number, queue?: NativeQueue): Promise<void> {
    const autoplay = !this.paused;
    if (this.pendingSeek !== undefined) position = Math.min(this.pendingSeek, duration || Infinity);
    this.stop();
    this.id = crypto.randomUUID();
    this.routeRevision = routeRevision;
    this.position = position;
    this.duration = duration;
    this.paused = !autoplay;
    this.ended = this.ready = this.failed = this.seeking = false;
    this.unsubscribe = this.bridge.onAudio((event) => this.receive(event));
    const started = new Promise<void>((resolve, reject) => { this.pending = { resolve, reject }; });
    this.entryId = queue?.entryId;
    this.videoId = source.videoId;
    void this.send('load', { ...(url && { url }), position, autoplay, duration, routeRevision, ...source,
      ...(queue && { entryId: queue.entryId }) });
    this.publish(queue);
    return started;
  }

  stop(preserveIntent = false) {
    this.selecting = preserveIntent;
    if (!preserveIntent) {
      this.paused = true;
      this.position = this.duration = 0;
      this.ended = this.failed = this.seeking = false;
      this.pendingSeek = undefined;
    }
    if (!this.id) return;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    const id = this.id;
    this.id = '';
    this.sequence = 0;
    this.videoId = this.entryId = this.metadataFromPlayer = undefined;
    this.revision = this.issuedRevision = 0;
    this.moving = this.ready = false;
    this.pending?.reject(new DOMException('Playback replaced', 'AbortError'));
    this.pending = undefined;
    void this.bridge.audio({ action: 'stop', id }).catch(() => {});
  }

  metadata(title: string, artist: string, artwork: string | null, duration: number) {
    if (this.id) void this.send('metadata', { title, artist, artwork, duration });
  }

  private async send(action: string, params = {}, scoped = true) {
    const id = this.id;
    const sequence = this.sequence;
    try {
      await this.bridge.audio({ action, id, ...(this.ownsQueue && scoped && { sequence }), ...params });
    } catch {
      if (action === 'metadata' || action === 'queue' || action === 'profile' || action === 'heard') return;
      if (id === this.id && sequence === this.sequence) this.fail(new Error('The iOS audio player could not complete the request.'));
    }
  }

  private nextRevision() {
    this.revision = ++this.issuedRevision;
    return this.revision;
  }

  /** Repeat-one must check the route before rewinding the ended AVPlayer. */
  async replay(routeRevision: number): Promise<void> {
    if (!this.id || !this.ended) return;
    this.ended = this.paused = false;
    this.position = 0;
    this.emit('play');
    await this.send('play', { revision: this.nextRevision(), routeRevision });
  }

  private async transport(paused: boolean) {
    if ((!this.id && !this.selecting) || this.paused === paused) return;
    this.position = this.time();
    this.moving = false;
    this.paused = paused;
    if (!paused && this.ended) this.seek(0);
    this.emit(paused ? 'pause' : 'play');
    if (this.id) await this.send(paused ? 'pause' : 'play', { revision: this.nextRevision() });
  }

  private seek(position: number) {
    if (!Number.isFinite(position)) return;
    if (this.selecting || this.failed) {
      // No URL yet. Use the most recent seek as the native load position.
      this.pendingSeek = this.position = Math.max(0, Math.min(this.duration || Infinity, position));
      this.emit('timeupdate');
      return;
    }
    if (!this.id) return;
    this.seeking = true;
    this.ended = false;
    this.position = Math.max(0, Math.min(this.duration || Infinity, position));
    this.emit('seeking');
    void this.send('seek', { position: this.position });
  }

  private fail(error: Error) {
    if (this.failed) return;
    this.failed = true;
    if (this.ownsQueue) this.ready = false;
    this.moving = false;
    if (this.pending) this.pending.reject(error);
    else this.onFailure(error);
    this.pending = undefined;
  }

  private receive(e: AudioEvent) {
    if (!this.id || e.id !== this.id) return;
    // A terminal media failure must not disable the listener's controls
    // while a replacement URL is being obtained.
    const name = e.event;
    // The denial belongs to this native queue, even if it crossed an advance.
    if (e.radioDenied) this.onRadioDenied?.(e.radioRevision ?? 0);
    if (name === 'radioDenied') return;
    if (e.routeRevision !== undefined) this.routeRevision = Math.max(this.routeRevision ?? 0, e.routeRevision);
    if (this.ownsQueue && e.sequence !== undefined) {
      if (e.sequence < this.sequence) return;
      if (e.revision > this.issuedRevision) this.issuedRevision = e.revision;
      if (e.sequence > this.sequence) {
        if (!e.entryId || !e.videoId) return;
        this.sequence = e.sequence;
        // A command still in flight for the outgoing item may have been
        // rejected on sequence mismatch. Adopt the accepted revision.
        this.revision = e.revision;
        this.entryId = e.entryId;
        this.videoId = e.videoId;
        this.ended = this.seeking = this.failed = this.moving = this.ready = false;
        this.position = e.position;
        this.duration = e.duration;
        this.paused = e.paused;
        this.metadataFromPlayer = metadataOf(e);
        // Swift can skip the first item or receive a remote command while
        // the page still awaits its startup. Never commit that older load.
        this.pending?.reject(new DOMException('Playback advanced', 'AbortError'));
        this.pending = undefined;
        this.onTransition?.({ ...e, entryId: e.entryId, videoId: e.videoId,
          client: e.client ?? 'VISIONOS', signed: !!e.signed });
      } else {
        if (e.revision > this.revision) this.revision = e.revision;
        if ((name === 'transition' || name === 'playing') && e.entryId && e.entryId === this.entryId && e.videoId &&
            (e.appended?.length || e.dropped?.length)) {
          // Radio can append rows before playback. Swift prunes consumed
          // entries only when the selected song actually starts.
          this.onQueueUpdate?.({ ...e, entryId: e.entryId, videoId: e.videoId,
            client: e.client ?? 'VISIONOS', signed: !!e.signed });
        }
      }
    }
    if (name === 'transition') return;
    if (name === 'restart') return this.onRestart?.();
    const skip = name === 'next' || name === 'previous';
    // A deliberate lock-screen Play can restart a transient failure in
    // the same queue slot. Swift will never revive a rejected stream.
    if (this.ownsQueue && (name === 'ready' || name === 'playing' || name === 'waiting') && e.revision >= this.revision) {
      this.failed = false;
    }
    if (this.failed && !skip && name !== 'pause' && name !== 'resume') return;
    // A pause sent before a quick restart can arrive after Play. A real
    // interruption after Play carries the new revision and must still win.
    const stale = e.revision < this.revision;
    if (stale && !skip && name !== 'error' && name !== 'ready' && name !== 'seeked') return;
    if (this.seeking && name === 'time') return;
    this.tick = performance.now();
    if (Number.isFinite(e.position)) this.position = e.position;
    if (e.duration > 0) this.duration = e.duration;
    if (skip) {
      this.element.dispatchEvent(new CustomEvent(name, { detail: { routeRevision: e.routeRevision } }));
      return;
    }
    if (name === 'resume') {
      this.paused = false;
      return this.emit('waiting');
    }
    if (name === 'error') {
      if (!stale) this.paused = e.paused;
      const message = e.status ? 'YouTube declined the audio request (HTTP ' + e.status + '). Try again later.' :
        e.message || 'The iOS audio stream stopped. Try again.';
      // Only a verification challenge can authorize a signed manual retry.
      if (!e.verification && (e.accessDenied || [401, 403, 429].includes(e.status ?? 0))) {
        return this.fail(new MediaAccessError(message));
      }
      if (this.ownsQueue || e.terminal) {
        const fallback = e.unsupportedFormat && !e.verification && e.status == null;
        return this.fail(new NativePlaybackError(message, e.verification, fallback, e.routeRevision));
      }
      return this.fail(new Error(e.message || 'The iOS audio stream stopped.'));
    }
    if (name === 'time') return this.emit('timeupdate');
    if (this.ownsQueue && (name === 'ready' || name === 'playing')) {
      this.metadataFromPlayer = metadataOf({ ...this.metadataFromPlayer, ...e });
      if ((name === 'ready' || !this.ready) && !this.pending) this.onReady?.(this.metadataFromPlayer);
      if (name === 'playing') this.ready = true;
    }
    if (name === 'ready') {
      // iOS can veto autoplay if the route changed during lookup. The
      // controls must show Play even when no player was around to pause.
      const pausedOnLoad = !stale && !this.paused && e.paused;
      if (!stale) this.paused = e.paused;
      this.ready = true;
      this.seeking = false;
      this.emit('loadedmetadata');
      this.emit('durationchange');
      if (pausedOnLoad) this.emit('pause');
    } else if (name === 'seeked') {
      this.seeking = false;
      this.emit('seeked');
      this.emit('timeupdate');
    } else if (name === 'ended') {
      if (this.ended) return;
      this.ended = this.paused = true;
      this.moving = false;
      const sleepAfterTrack = e.sleepAfterTrack || (e.sleepEndsAt != null && Date.now() >= e.sleepEndsAt);
      this.element.dispatchEvent(new CustomEvent('ended', { detail: { sleepAfterTrack, routeRevision: e.routeRevision } }));
    } else {
      this.paused = e.paused;
      const wasMoving = this.moving;
      this.moving = name === 'playing';
      if (this.moving) {
        this.ended = false;
        if (!wasMoving) this.emit('canplay');
      }
      if (!wasMoving || !this.moving) this.emit(name);
      else this.emit('timeupdate');
    }
    if (this.moving || (this.ready && this.paused)) {
      this.pending?.resolve();
      this.pending = undefined;
    }
  }
}
