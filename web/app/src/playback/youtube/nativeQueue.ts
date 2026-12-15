import type { QueueEntry, QueueTier } from '@/playback/queue/timeline';
import type { RepeatMode } from '@/state/player';
import type { PlayerClientName } from './resolver';

/** Only the fields the native player needs. Never mirror account history
 * tokens, editable playlist IDs or temporary media URLs across the bridge. */
export interface NativeMetadata {
  title?: string;
  artist?: string;
  artwork?: string | null;
  duration: number;
  format?: 'HLS AAC' | 'file';
}

export interface NativeEntry extends NativeMetadata {
  entryId: string;
  videoId: string;
  tier: QueueTier;
}

export interface NativeQueue {
  entryId: string;
  entries: NativeEntry[];
  repeat: RepeatMode;
  autoplay: boolean;
  allowRadio: boolean;
  hasContinuation: boolean;
  musicOnly: boolean;
}

export interface NativeSelection extends NativeMetadata {
  entryId: string;
  videoId: string;
  client: PlayerClientName;
  signed: boolean;
  paused: boolean;
  reason?: 'ended' | 'next' | 'previous' | 'repeat' | 'skip';
  dropped?: string[];
  entries?: NativeEntry[];
  appended?: NativeEntry[];
  playedEntryIds?: string[];
  repeat?: RepeatMode;
  autoplay?: boolean;
}

export function isNativePlayable({ track }: QueueEntry): boolean {
  return !track.unavailable && /^[\w-]{11}$/.test(track.videoId);
}

export function nativeQueue({ queue, index, repeat, autoplay }: {
  queue: QueueEntry[]; index: number; repeat: RepeatMode; autoplay: boolean;
}, hasContinuation: boolean, inParty: boolean, musicOnly: boolean): NativeQueue | undefined {
  const playing = queue[index];
  if (!playing) return;
  return {
    entryId: playing.entryId, repeat, autoplay, hasContinuation, musicOnly,
    allowRadio: !hasContinuation && !inParty && autoplay && repeat === 'off',
    // Placeholders for unmatched catalogue entries are not playable IDs.
    // They must not cause Swift to reject the whole queue.
    entries: queue.filter(isNativePlayable).map(({ entryId, tier, track }) => ({
      entryId, tier, videoId: track.videoId, title: track.title,
      artist: track.artists.map((a) => a.name).join(', '),
      artwork: track.thumbnail, duration: track.durationSec ?? 0,
    })),
  };
}

function restoreRow(entry: NativeEntry, saved?: QueueEntry): QueueEntry {
  if (saved?.track.videoId === entry.videoId) return saved;
  return {
    entryId: entry.entryId, tier: entry.tier, source: null,
    track: {
      videoId: entry.videoId, title: entry.title ?? '',
      artists: entry.artist ? [{ name: entry.artist, id: null }] : [],
      thumbnail: entry.artwork ?? null, durationSec: entry.duration || null,
      album: null, index: null, plays: null, explicit: false,
    },
  };
}

/** The web process may have missed several tracks, or been killed before
 * its last localStorage write. Match instances, including duplicate songs. */
export function reconcileQueue(saved: QueueEntry[], item: NativeSelection) {
  let queue = saved;
  if (item.entries?.length) {
    const existing = new Map(saved.map((row) => [row.entryId, row]));
    queue = item.entries.map((entry) => restoreRow(entry, existing.get(entry.entryId)));
    // iOS never receives unmatched catalogue rows. Preserve their places
    // in this queue, without reviving removed tracks from a stale document.
    if (queue.some((row) => existing.has(row.entryId))) {
      const live = new Set(queue.map((row) => row.entryId));
      saved.forEach((row, at) => {
        if (!isNativePlayable(row) && !live.has(row.entryId)) queue.splice(at, 0, row);
      });
    }
  }
  if (item.appended?.length) {
    const existing = new Set(queue.map((row) => row.entryId));
    const missing = item.appended.filter((entry) => !existing.has(entry.entryId));
    if (missing.length) queue = [...queue, ...missing.map((entry) => restoreRow(entry))];
  }
  if (item.dropped?.length) {
    const dropped = new Set(item.dropped);
    if (queue.some((entry) => dropped.has(entry.entryId))) queue = queue.filter((entry) => !dropped.has(entry.entryId));
  }
  let index = queue.findIndex((entry) => entry.entryId === item.entryId);
  if (index < 0 || queue[index]!.track.videoId !== item.videoId) {
    // Playback is already audible. Keep the live item controllable even
    // if a local copy was missing, stale or from a previous document.
    // A queued Music Only update and a native transition may cross. Keep
    // the occurrence's source and tier when Swift selected the original.
    const previous = queue[index];
    const row = restoreRow({ ...item, tier: previous?.tier ?? 'context' });
    if (previous) row.source = previous.source;
    queue = [...queue];
    if (index < 0) index = queue.length;
    queue[index] = row;
  }
  return { queue, index };
}
