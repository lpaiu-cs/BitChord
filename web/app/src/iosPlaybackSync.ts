import { useEffect } from 'react';
import { config } from '@/config';
import { restoreIosSleepTimer } from '@/playback/sleepTimer';
import { recordPlays, recordSustainedPlay, repeatPlay } from '@/data/music/deviceHistory';
import { isPlaylistBrowseId } from '@/data/music/library';
import { confirmedYtIdentity, ytAuthQueryKey } from '@/extension/useYtAuth';
import { extensionQueryKey } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import type { QueueEntry } from '@/playback/queue/timeline';
import { acknowledgeIosPlay, confirmIosProfile, currentPlayId, getCanonicalOrder, getShownPlayhead, reconnectIosAudio, restoreLastPlayback, restoreQueue, usePlayer, type RejoinedHistory } from '@/state/player';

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
  // Older releases could save a playlist tile as a song. Keep all real
  // occurrences in order. If the selection was a tile, resume paused on
  // the next track, or the previous one when the tile was last.
  const tiles = new Set(saved.queue.filter((row) => isPlaylistBrowseId(row?.track?.videoId ?? '')).map((row) => row.entryId));
  if (tiles.size) {
    const queue = saved.queue.filter((row) => !tiles.has(row?.entryId));
    if (!queue.length) return null;
    const before = saved.queue.slice(0, saved.index).filter((row) => !tiles.has(row?.entryId)).length;
    const canonical = Array.isArray(saved.canonical) ? saved.canonical.filter(([id]) => !tiles.has(id)) : null;
    return { queue, index: Math.min(before, queue.length - 1), canonical };
  }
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
    let lastProfile: string | undefined;
    let rejoined: RejoinedHistory | undefined;
    let heardEntry: string | undefined;
    let heardPlay: string | undefined;
    let sample: { owner: string; videoId: string; position?: number; heard: number } | undefined;
    const pending: Array<{ owner: string; id: string; playId: string; track: RejoinedHistory['completed'][number] }> = [];
    const flush = (refresh = false) => {
      const identity = confirmedYtIdentity();
      if (!identity) return;
      if (sample && sample.owner !== identity) sample = undefined;
      // A new session may belong to the same profile. Swift compares the
      // verified session too, so an ordinary refresh keeps its prepared item.
      if (refresh || identity !== lastProfile) confirmIosProfile(identity);
      lastProfile = identity;
      const tracks = rejoined?.completed.splice(0) ?? [];
      if (identity !== rejoined?.historyProfile) tracks.length = 0;
      let playId: string | undefined;
      for (const entry of pending.splice(0)) {
        if (entry.owner === identity) {
          tracks.push(entry.track);
          playId = entry.playId;
        }
        acknowledgeIosPlay(entry.id);
      }
      const last = tracks.at(-1);
      if (last && recordPlays(tracks, playId)) {
        sample = { owner: identity, videoId: last.videoId, heard: 0 };
      }
    };
    const stopWaiting = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success') return;
      const key = event.query.queryKey;
      if ([ytAuthQueryKey, extensionQueryKey].some((k) => k[0] === key[0] && k[1] === key[1])) flush(true);
    });
    flush();
    void restoreIosSleepTimer().then(() => {
      if (disposed) return;
      return reconnectIosAudio((session) => {
        if (disposed) return;
        rejoined = session;
        lastProfile = undefined;
        // Swift includes the last audible entry even when it is still
        // playing. Its first playing event here only synchronizes the UI.
        if (session.heardCurrent) {
          heardEntry = session.entryId ?? undefined;
          heardPlay = currentPlayId();
          rejoined.entryId = null;
        }
        savePlace();
        flush();
      });
    }).catch(() => { /* The saved queue still works without a live player. */ });

    let queueTimer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = usePlayer.subscribe((s, prev) => {
      // Loading, prefetching and restoring a paused queue aren't plays.
      const entry = s.queue[s.index];
      const now = s.nowPlaying;
      const playId = currentPlayId();
      const audible = s.status === 'playing' && entry && now?.videoId === entry.track.videoId && !!now.title;
      if (audible && entry.entryId === heardEntry && heardPlay && playId !== heardPlay) {
        // AVPlayer counts consecutive loops of a queue slot once. Rotate
        // only its delivery receipt, including a start awaiting identity.
        const waiting = pending.at(-1);
        if (waiting?.playId === heardPlay) waiting.playId = playId;
        else repeatPlay(now.videoId, heardPlay, playId);
        heardPlay = playId;
      } else if (audible && entry.entryId !== heardEntry) {
        heardEntry = entry.entryId;
        heardPlay = playId;
        sample = undefined;
        const track = {
          ...entry.track, title: now.title, thumbnail: now.artworkUrl, durationSec: now.durationSec || null,
          artists: entry.track.artists.length || !now.artist ? entry.track.artists : [{ name: now.artist, id: null }],
        };
        const restored = entry.entryId === rejoined?.entryId;
        const owner = restored ? rejoined?.historyProfile : confirmedYtIdentity() ?? lastProfile;
        if (restored && rejoined) rejoined.entryId = null;
        if (owner) {
          pending.push({ owner, id: entry.entryId, playId, track });
          if (pending.length > 100) pending.shift();
          flush();
        }
      }
      if (sample && s.status !== 'playing') sample.position = undefined;
      if (s.queue !== prev.queue || s.index !== prev.index) {
        clearTimeout(queueTimer);
        queueTimer = setTimeout(saveQueue, QUEUE_DELAY_MS);
      }
      const pausedChange = s.status === 'paused' && (prev.status !== 'paused' || s.deck !== prev.deck);
      if (s.index !== prev.index || pausedChange) savePlace();
    });
    const placeTimer = setInterval(() => {
      const state = usePlayer.getState();
      if (state.status !== 'playing') return;
      savePlace();
      // Use the existing five-second checkpoint. Neither an initial resume
      // position nor a scrub across a song counts as listening through it.
      if (!sample || state.queue[state.index]?.entryId !== heardEntry || state.nowPlaying?.videoId !== sample.videoId) return;
      const head = getShownPlayhead();
      const position = head && !head.paused ? head.sec : undefined;
      if (position !== undefined && sample.position !== undefined) {
        const delta = position - sample.position;
        if (delta > 0 && delta <= PLACE_INTERVAL_MS / 1000 + 1.5) sample.heard += delta;
      }
      sample.position = position;
      if (sample.heard >= 30) {
        recordSustainedPlay(sample.owner, sample.videoId);
        sample = undefined;
      }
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
      stopWaiting();
      unsubscribe();
      clearTimeout(queueTimer);
      clearInterval(placeTimer);
      document.removeEventListener('visibilitychange', onHidden);
      removeEventListener('pagehide', saveAll);
    };
  }, []);
}
