import { skipToken, useQuery } from '@tanstack/react-query';
import { confirmedYtIdentity, useYtAuth } from '@/extension/useYtAuth';
import { queryClient } from '@/lib/queryClient';
import type { Track } from './types';

const shareStates = ['sent', 'declined', 'unavailable', 'failed', 'partial'] as const;
export type ShareState = typeof shareStates[number];

export interface Listening {
  /** Outcome of the last actual play. A receipt is not proof of a history entry. */
  shareState?: ShareState;
  count: number;
  sustained: number;
  lastPlayedAt: number;
}

export type Ratings = Record<string, 'LIKE' | 'DISLIKE'>;

interface DeviceHistory {
  enabled: boolean;
  tracks: Track[];
  searches: string[];
  // Keep private signals separate from Track. A track can be copied into
  // the queue, shared with native playback or shown in another list.
  listening?: Record<string, Listening>;
  ratings?: Ratings;
  // Session only. Never copy the account's video list into local storage.
  watchMatches?: string[];
  receipts?: Record<string, string>;
  // A small in-memory pool from normal radio requests. Not a second history.
  related?: { seed: string; tracks: Track[] }[];
}

const empty: DeviceHistory = { enabled: true, tracks: [], searches: [] };
const key = (identity: string) => 'bitchord:ios:history:' + identity;
const HISTORY_LIMIT = 200;
const videoID = /^[\w-]{11}$/;

export function isHistoryTrack(track: Track): boolean {
  return !!track && typeof track.videoId === 'string' && videoID.test(track.videoId) && typeof track.title === 'string' && !!track.title.trim() &&
    !track.unavailable && Array.isArray(track.artists) && track.artists.every((a) => typeof a?.name === 'string');
}

// Keep signed-out and per-channel records separate from each other and
// from the account's watch history. There is no network query or upload.
function read(key: string): DeviceHistory {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(data?.tracks) && Array.isArray(data.searches)) {
      const seen = new Set<string>();
      const tracks: Track[] = data.tracks.filter((t: Track) =>
        isHistoryTrack(t) && !seen.has(t.videoId) && seen.add(t.videoId)).slice(0, HISTORY_LIMIT);
      const listening: Record<string, Listening> = {};
      for (const { videoId } of tracks) {
        const stats = data.listening?.[videoId];
        if (!Number.isSafeInteger(stats?.count) || stats.count < 1 || !Number.isFinite(stats.lastPlayedAt)) continue;
        const { count, lastPlayedAt } = stats;
        const sustained = Number.isSafeInteger(stats.sustained) ? Math.max(0, Math.min(count, stats.sustained)) : 0;
        listening[videoId] = { count, lastPlayedAt, sustained };
        if (shareStates.includes(stats.shareState)) listening[videoId].shareState = stats.shareState;
      }
      const ratings: Ratings = {};
      if (tracks.length && data.ratings && typeof data.ratings === 'object') {
        for (const [id, value] of Object.entries(data.ratings).slice(-HISTORY_LIMIT)) {
          if (videoID.test(id) && (value === 'LIKE' || value === 'DISLIKE')) ratings[id] = value;
        }
      }
      return {
        enabled: data.enabled !== false,
        tracks,
        ...(Object.keys(listening).length && { listening }),
        ...(Object.keys(ratings).length && { ratings }),
        searches: data.searches.filter((s: unknown) => typeof s === 'string').slice(0, 12),
      };
    }
  } catch {
    // Storage can be unavailable or damaged.
  }
  return empty;
}

export function useDeviceHistory() {
  const auth = useYtAuth();
  const id = auth.state === 'ready' ? auth.confirmedIdentity : null;
  const storageKey = id && key(id);
  const { data = empty } = useQuery<DeviceHistory>({
    queryKey: [storageKey ?? 'device-history-pending'],
    queryFn: skipToken,
    initialData: () => storageKey ? read(storageKey) : empty,
    gcTime: Infinity,
  });
  return { ...data, ready: !!storageKey, checking: auth.state !== 'unavailable' && !storageKey };
}

function edit(change: (history: DeviceHistory) => DeviceHistory) {
  const id = confirmedYtIdentity();
  if (!id) return;
  const storageKey = key(id);
  const before = queryClient.getQueryData<DeviceHistory>([storageKey]) ?? read(storageKey);
  const next = change(before);
  if (next === before) return;
  queryClient.setQueryData([storageKey], next);
  try {
    localStorage.setItem(storageKey, JSON.stringify({ ...next, related: undefined, watchMatches: undefined, receipts: undefined }));
  } catch {
    // A full store still allows this session's history. Never interrupt audio.
  }
}

// AVPlayer can return many entries after WebKit restarts. Merge the whole
// batch (oldest first) in memory, then publish and write the profile once.
export function recordPlays(plays: Track[], playId?: string): boolean {
  const counts = new Map<string, number>();
  const recent: Track[] = [];
  for (let i = plays.length - 1; i >= 0; i--) {
    const track = plays[i]!;
    if (!isHistoryTrack(track)) continue;
    // Playlist edit and account history tokens don't belong to a local row.
    const { videoId, title, artists, album, thumbnail, durationSec, explicit } = track;
    if (!counts.has(videoId)) {
      recent.push({ videoId, title, artists, album, thumbnail, durationSec, explicit, index: null, plays: null });
    }
    counts.set(videoId, (counts.get(videoId) ?? 0) + 1);
  }
  if (!recent.length) return false;
  let recorded = false;
  edit((h) => {
    if (!h.enabled) return h;
    recorded = true;
    const tracks = [...recent, ...h.tracks.filter((t) => !counts.has(t.videoId))].slice(0, HISTORY_LIMIT);
    const retained = new Set(tracks.map((t) => t.videoId));
    const previous = new Set(h.tracks.map((t) => t.videoId));
    const listening: Record<string, Listening> = {};
    const lastPlayedAt = Date.now();
    for (const { videoId } of tracks) {
      const before = h.listening?.[videoId];
      const starts = counts.get(videoId);
      if (starts) {
        // Older builds retained one row per video, without a count or date.
        const count = before?.count ?? Number(previous.has(videoId));
        listening[videoId] = {
          count: Math.min(Number.MAX_SAFE_INTEGER, count + starts), sustained: before?.sustained ?? 0, lastPlayedAt,
        };
      } else if (before) listening[videoId] = before;
    }
    const related = h.related?.filter(({ seed }) => retained.has(seed));
    const receipts = Object.fromEntries(Object.entries(h.receipts ?? {}).filter(([id]) => retained.has(id) && !counts.has(id)));
    // Only an actual live start can own a report. Never use a restored
    // row, an earlier listen, or a delayed batch of detached queue entries.
    const current = plays.at(-1);
    if (playId && current && isHistoryTrack(current) && retained.has(current.videoId)) {
      receipts[current.videoId] = playId;
    }
    return { ...h, tracks, listening, related, receipts, watchMatches: h.watchMatches?.filter((id) => retained.has(id)) };
  });
  return recorded;
}

/** A loop of one queue entry is still a single local listen. Only its
 * latest reporting attempt may update that row, even if a prior one is
 * still in flight. A missing receipt means there was no live row to update. */
export function repeatPlay(videoId: string, previous: string, current: string) {
  edit((h) => {
    const stats = h.listening?.[videoId];
    if (!h.enabled || !stats || h.receipts?.[videoId] !== previous) return h;
    const next = { ...stats };
    delete next.shareState;
    return {
      ...h, receipts: { ...h.receipts, [videoId]: current },
      listening: { ...h.listening, [videoId]: next },
    };
  });
}

/** A late result may belong to a previous queue item. Never update a
 * newer listen of the same track, even after a clear and re-add. */
export function recordShareState(owner: string, videoId: string, state: ShareState, receipt: string | undefined) {
  if (owner === 'anonymous' || confirmedYtIdentity() !== owner) return;
  edit((h) => {
    const stats = h.listening?.[videoId];
    if (!h.enabled || !stats || !receipt || receipt !== h.receipts?.[videoId] || stats.shareState === state) return h;
    return { ...h, listening: { ...h.listening, [videoId]: { ...stats, shareState: state } } };
  });
}

// Only after the listener opens the YouTube tab. No new artist, title, or
// search term can flow from a non-music video into the device profile.
export function matchWatchHistory(owner: string, ids: Set<string>) {
  if (owner === 'anonymous' || confirmedYtIdentity() !== owner) return;
  queryClient.setQueryData<DeviceHistory>([key(owner)], (h) => {
    if (!h?.enabled) return undefined;
    const watchMatches = h.tracks.map((t) => t.videoId).filter((id) => ids.has(id));
    if (watchMatches.join(',') === (h.watchMatches ?? []).join(',')) return undefined;
    return { ...h, watchMatches };
  });
}

// Only explicit, successful ratings in this app. A listener can dislike a
// new pick straight from its menu, before it ever becomes a played track.
export function rememberRating(owner: string | null, videoId: string, rating: 'LIKE' | 'DISLIKE' | 'INDIFFERENT') {
  if (!owner || owner === 'anonymous' || confirmedYtIdentity() !== owner || !videoID.test(videoId)) return;
  edit((h) => {
    if (!h.enabled || !h.tracks.length) return h;
    const ratings = { ...h.ratings };
    delete ratings[videoId];
    if (rating !== 'INDIFFERENT') ratings[videoId] = rating;
    for (const id of Object.keys(ratings).slice(0, -HISTORY_LIMIT)) delete ratings[id];
    return { ...h, ratings };
  });
}

/** Only reuse recommendations for a song actually heard by this same profile.
 * Never ask for a mix because someone opened Home. */
export function rememberRelated(owner: string, seed: string, tracks: Track[]) {
  if (confirmedYtIdentity() !== owner || !tracks.length) return;
  const storageKey = key(owner);
  queryClient.setQueryData<DeviceHistory>([storageKey], (h) => {
    if (!h?.enabled || !h.tracks.some((t) => t.videoId === seed)) return undefined;
    const other = h.related?.filter((r) => r.seed !== seed) ?? [];
    return { ...h, related: [{ seed, tracks: tracks.slice(0, 16) }, ...other].slice(0, 6) };
  });
}

/** A later playback sample must never recreate a deleted row or cross accounts. */
export function recordSustainedPlay(owner: string, videoId: string) {
  if (confirmedYtIdentity() !== owner) return;
  edit((h) => {
    const stats = h.listening?.[videoId];
    if (!h.enabled || !stats || stats.sustained >= stats.count) return h;
    return { ...h, listening: { ...h.listening, [videoId]: { ...stats, sustained: stats.sustained + 1 } } };
  });
}

export function recordSearch(query: string) {
  const text = query.trim();
  if (!text) return;
  edit((h) => h.enabled ? {
    ...h, searches: [text, ...h.searches.filter((s) => s.toLowerCase() !== text.toLowerCase())].slice(0, 12),
  } : h);
}

export function forgetPlay(videoId: string) {
  edit((h) => {
    const listening = { ...h.listening };
    delete listening[videoId];
    const receipts = { ...h.receipts };
    delete receipts[videoId];
    const ratings = { ...h.ratings };
    delete ratings[videoId];
    const tracks = h.tracks.filter((t) => t.videoId !== videoId);
    return { ...h, tracks, listening, receipts, watchMatches: h.watchMatches?.filter((id) => id !== videoId), ratings: tracks.length ? ratings : undefined,
      related: h.related?.filter((r) => r.seed !== videoId)
        .map((r) => ({ ...r, tracks: r.tracks.filter((t) => t.videoId !== videoId) })) };
  });
}

export function clearDeviceHistory(field: 'searches' | 'tracks') {
  edit((h) => field === 'tracks'
    ? { ...h, tracks: [], listening: undefined, ratings: undefined, related: undefined, watchMatches: undefined, receipts: undefined }
    : { ...h, searches: [] });
}

export function setDeviceHistoryEnabled(enabled: boolean) {
  edit((h) => ({ ...h, enabled, watchMatches: undefined, receipts: undefined }));
}
