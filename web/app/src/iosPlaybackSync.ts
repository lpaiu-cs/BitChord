import { useEffect } from 'react';
import { config } from '@/config';
import { restoreIosSleepTimer } from '@/playback/sleepTimer';
import { recordPlay } from '@/data/music/deviceHistory';
import { confirmedYtIdentity } from '@/extension/useYtAuth';
import { queryClient } from '@/lib/queryClient';
import type { QueueEntry } from '@/playback/queue/timeline';
import { getCanonicalOrder, getShownPlayhead, reconnectIosAudio, restoreLastPlayback, restoreQueue, usePlayer, type RejoinedHistory } from '@/state/player';

/** The whole queue, written when it changes. */
const QUEUE_KEY = 'bitchord:ios:queue';
/** Where in the playing track, written often: small on purpose. */
const PLACE_KEY = 'bitchord:ios:place';
/** The first build's single record (a trimmed queue and the position); read once, then dropped. */
const OLD_KEY = 'bitchord:ios:playback';
const PLACE_INTERVAL_MS = 5_000;
const QUEUE_DELAY_MS = 1_000;

interface SavedQueue {
  queue: QueueEntry[];
  index: number;
  /** The order shuffle came from (player.ts `canonical`), so turning it off still works. */
  canonical: [string, number][] | null;
}

interface SavedPlace {
  entryId: string;
  positionSec: number;
}

function readJson(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

/** Whether it was written; storage full keeps the last good copy. */
function write(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function validQueue(value: unknown): SavedQueue | null {
  const saved = value as Partial<SavedQueue> | null;
  if (!saved || !Array.isArray(saved.queue) || !Number.isInteger(saved.index)) return null;
  if (!saved.queue[saved.index!]?.track?.videoId) return null;
  return { queue: saved.queue, index: saved.index!, canonical: Array.isArray(saved.canonical) ? saved.canonical : null };
}

/** The kept queue and place; `migrated` when they came from the first build's record. */
function readSaved(): { saved: SavedQueue; positionSec: number; migrated: boolean } | null {
  const saved = validQueue(readJson(QUEUE_KEY));
  if (saved) {
    const place = readJson(PLACE_KEY) as Partial<SavedPlace> | null;
    const here = place?.entryId === saved.queue[saved.index]!.entryId && typeof place.positionSec === 'number';
    return { saved, positionSec: here ? place.positionSec! : 0, migrated: false };
  }
  const old = readJson(OLD_KEY) as { queue?: unknown; index?: unknown; positionSec?: unknown } | null;
  const migrated = validQueue(old && { queue: old.queue, index: old.index, canonical: null });
  return migrated ? { saved: migrated, positionSec: typeof old?.positionSec === 'number' ? old.positionSec : 0, migrated: true } : null;
}

/**
 * The first build's record goes only once both new ones hold what it did:
 * until then it is still the only copy, and the next launch reads it again.
 * The place is written first and the queue last, since a new queue is what
 * readSaved takes over the old record: one without its place would restore
 * the track from the top.
 */
function finishMigration(restored: ReturnType<typeof readSaved>): void {
  if (restored?.migrated) {
    const { saved, positionSec } = restored;
    const entryId = saved.queue[saved.index]!.entryId;
    if (!write(PLACE_KEY, { entryId, positionSec } satisfies SavedPlace) || !write(QUEUE_KEY, saved)) return;
  }
  localStorage.removeItem(OLD_KEY);
}

function saveQueue(): void {
  const { queue, index } = usePlayer.getState();
  if (!queue[index]) return;
  write(QUEUE_KEY, { queue, index, canonical: getCanonicalOrder() } satisfies SavedQueue);
}

function savePlace(): void {
  const { queue, index } = usePlayer.getState();
  const entry = queue[index];
  if (!entry) return;
  const head = getShownPlayhead();
  if (!head) {
    // A switch or load under way: the element's time is another track's. A
    // new track counts from the top; the same one keeps what was written.
    if ((readJson(PLACE_KEY) as Partial<SavedPlace> | null)?.entryId === entry.entryId) return;
    write(PLACE_KEY, { entryId: entry.entryId, positionSec: 0 } satisfies SavedPlace);
    return;
  }
  write(PLACE_KEY, { entryId: entry.entryId, positionSec: head.sec } satisfies SavedPlace);
}

/**
 * The iOS app's queue and place in it, kept across a restart. iOS ends a
 * backgrounded app's web process when it wants the memory, and the page
 * comes back empty; the desktop app keeps the same in its own files
 * (desktopPlaybackSync.ts). Restored paused, and nothing loads until play.
 *
 * The queue is written whole when it changes; the place in the track every
 * few seconds while playing, on pause, after a paused seek and on exit.
 */
export function useIosPlaybackSync(): void {
  useEffect(() => {
    if (!config.ios) return;
    const restored = readSaved();
    if (restored) {
      const { saved, positionSec } = restored;
      const entry = saved.queue[saved.index]!;
      if (restoreLastPlayback({ track: entry.track, positionSec, source: entry.source })) {
        restoreQueue(saved.queue, saved.index, saved.canonical);
      }
    }
    finishMigration(restored);
    // Authentication can finish after the new document rejoins AVPlayer.
    // Never attribute a detached session to a recycled channel selector or
    // to the anonymous profile while the real account is still loading.
    let disposed = false;
    let stopWaiting: (() => void) | undefined;
    let rejoined: RejoinedHistory | undefined;
    const flush = () => {
      if (!rejoined) return;
      if (!rejoined.historyProfile) {
        rejoined.completed.length = 0;
        return;
      }
      const identity = confirmedYtIdentity();
      if (!identity) {
        stopWaiting ??= queryClient.getQueryCache().subscribe(flush);
        return;
      }
      stopWaiting?.();
      stopWaiting = undefined;
      const tracks = rejoined.completed.splice(0);
      if (identity === rejoined.historyProfile) tracks.forEach(recordPlay);
    };
    void restoreIosSleepTimer().then(() => {
      if (disposed) return;
      return reconnectIosAudio((session) => {
        if (disposed) return;
        rejoined = session;
        savePlace();
        flush();
      });
    }).catch(() => { /* The saved queue still works without a live player. */ });

    let queueTimer: ReturnType<typeof setTimeout> | undefined;
    let heardEntry: string | undefined;
    const unsubscribe = usePlayer.subscribe((s, prev) => {
      // Loading, prefetching and restoring a paused queue aren't plays.
      const entry = s.queue[s.index];
      const now = s.nowPlaying;
      if (s.status === 'playing' && entry && now?.videoId === entry.track.videoId && entry.entryId !== heardEntry && now.title) {
        heardEntry = entry.entryId;
        const track = {
          ...entry.track, title: now.title, thumbnail: now.artworkUrl, durationSec: now.durationSec || null,
          artists: entry.track.artists.length || !now.artist ? entry.track.artists : [{ name: now.artist, id: null }],
        };
        if (entry.entryId === rejoined?.entryId) {
          rejoined.entryId = null;
          rejoined.completed.push(track);
          flush();
        } else recordPlay(track);
      }
      if (s.queue !== prev.queue || s.index !== prev.index) {
        clearTimeout(queueTimer);
        queueTimer = setTimeout(saveQueue, QUEUE_DELAY_MS);
      }
      const pausedChange = s.status === 'paused' && (prev.status !== 'paused' || s.deck !== prev.deck);
      if (s.index !== prev.index || pausedChange) savePlace();
    });
    const placeTimer = setInterval(() => {
      if (usePlayer.getState().status === 'playing') savePlace();
    }, PLACE_INTERVAL_MS);
    const saveAll = () => {
      clearTimeout(queueTimer);
      saveQueue();
      savePlace();
    };
    const onHidden = () => {
      if (document.visibilityState === 'hidden') saveAll();
    };
    document.addEventListener('visibilitychange', onHidden);
    addEventListener('pagehide', saveAll);
    return () => {
      disposed = true;
      stopWaiting?.();
      unsubscribe();
      clearTimeout(queueTimer);
      clearInterval(placeTimer);
      document.removeEventListener('visibilitychange', onHidden);
      removeEventListener('pagehide', saveAll);
    };
  }, []);
}
