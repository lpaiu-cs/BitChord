import { MediaAccessError } from './iosAudio';
import type { PlayerClientName } from './resolver';

type Source = { videoId: string; client: PlayerClientName; signed: boolean };
export type DetachedAudio = Source & Pick<AudioEvent, 'id' | 'position' | 'duration' | 'paused' | 'revision'>;

interface AudioEvent {
  id: string;
  event: 'ready' | 'playing' | 'pause' | 'waiting' | 'time' | 'seeked' | 'ended' | 'error' | 'next' | 'previous' | 'resume';
  position: number;
  duration: number;
  paused: boolean;
  revision: number;
  status?: number;
  message?: string;
  sleepAfterTrack?: boolean;
  sleepEndsAt?: number;
  routeRevision?: number;
}

interface AudioBridge {
  audioRouteRevision?(): Promise<number>;
  detachedAudio?(): Promise<DetachedAudio | null>;
  audio(params: Record<string, unknown>): Promise<void>;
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
  private revision = 0;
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

  /** Reconnect after WebKit replaced the document without touching the stream. */
  attach(snapshot: DetachedAudio) {
    if (this.id === snapshot.id) return;
    this.id = snapshot.id;
    this.revision = snapshot.revision;
    this.position = snapshot.position;
    this.duration = snapshot.duration;
    this.paused = snapshot.paused;
    this.ready = true;
    this.unsubscribe = this.bridge.onAudio((event) => this.receive(event));
    // Read the latest state after subscribing. The song could have finished
    // or been paused from Control Center since the snapshot.
    void this.send('attach');
  }

  load(url: string, position: number, duration: number, source: Source, routeRevision?: number): Promise<void> {
    const autoplay = !this.paused;
    if (this.pendingSeek !== undefined) position = Math.min(this.pendingSeek, duration || Infinity);
    this.stop();
    this.id = crypto.randomUUID();
    this.position = position;
    this.duration = duration;
    this.paused = !autoplay;
    this.ended = this.ready = this.failed = this.seeking = false;
    this.unsubscribe = this.bridge.onAudio((event) => this.receive(event));
    const started = new Promise<void>((resolve, reject) => { this.pending = { resolve, reject }; });
    void this.send('load', { url, position, autoplay, duration, routeRevision, ...source });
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
    this.revision = 0;
    this.moving = this.ready = false;
    this.pending?.reject(new DOMException('Playback replaced', 'AbortError'));
    this.pending = undefined;
    void this.bridge.audio({ action: 'stop', id }).catch(() => {});
  }

  metadata(title: string, artist: string, artwork: string | null, duration: number) {
    if (this.id) void this.bridge.audio({ action: 'metadata', id: this.id, title, artist, artwork, duration }).catch(() => {});
  }

  private async send(action: string, params = {}) {
    const id = this.id;
    try {
      await this.bridge.audio({ action, id, ...params });
    } catch {
      if (id === this.id) this.fail(new Error('The iOS audio player could not complete the request.'));
    }
  }

  /** Repeat-one must check the route before rewinding the ended AVPlayer. */
  async replay(routeRevision: number): Promise<void> {
    if (!this.id || !this.ended) return;
    this.ended = this.paused = false;
    this.position = 0;
    this.emit('play');
    await this.send('play', { revision: ++this.revision, routeRevision });
  }

  private async transport(paused: boolean) {
    if ((!this.id && !this.selecting) || this.paused === paused) return;
    this.position = this.time();
    this.moving = false;
    this.paused = paused;
    if (!paused && this.ended) this.seek(0);
    this.emit(paused ? 'pause' : 'play');
    if (this.id) await this.send(paused ? 'pause' : 'play', { revision: ++this.revision });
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
    const skip = name === 'next' || name === 'previous';
    if (this.failed && !skip && name !== 'pause' && name !== 'resume') return;
    // A pause sent before a quick restart can arrive after Play. A real
    // interruption after Play carries the new revision and must still win.
    const stale = e.revision < this.revision;
    if (stale && !skip && name !== 'error' && name !== 'ready' && name !== 'seeked') return;
    if (this.seeking && name === 'time') return;
    this.tick = performance.now();
    if (Number.isFinite(e.position)) this.position = e.position;
    if (e.duration > 0) this.duration = e.duration;
    if (skip) return this.emit(name);
    if (name === 'resume') {
      this.paused = false;
      return this.emit('waiting');
    }
    if (name === 'error') {
      if (!stale) this.paused = e.paused;
      if ([401, 403, 429].includes(e.status ?? 0)) {
        return this.fail(new MediaAccessError('YouTube declined the audio request (HTTP ' + e.status + '). Try again later.'));
      }
      return this.fail(new Error(e.message || 'The iOS audio stream stopped.'));
    }
    if (name === 'time') return this.emit('timeupdate');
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
