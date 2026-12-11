import { useQuery } from '@tanstack/react-query';
import { confirmedYtIdentity, useYtAuth } from '@/extension/useYtAuth';
import { queryClient } from '@/lib/queryClient';
import type { Track } from './types';

interface DeviceHistory {
  enabled: boolean;
  tracks: Track[];
  searches: string[];
}

const empty: DeviceHistory = { enabled: true, tracks: [], searches: [] };
const key = (identity: string) => 'bitchord:ios:history:' + identity;

// Keep signed-out and per-channel records separate from each other and
// from the account's watch history. There is no network query or upload.
function read(key: string): DeviceHistory {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(data?.tracks) && Array.isArray(data.searches)) {
      return {
        enabled: data.enabled !== false,
        tracks: data.tracks.filter((t: Track) => t?.videoId && typeof t.title === 'string' && Array.isArray(t.artists)),
        searches: data.searches.filter((s: unknown) => typeof s === 'string'),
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
  const { data } = useQuery({
    queryKey: [storageKey ?? 'device-history-pending'],
    initialData: () => storageKey ? read(storageKey) : empty,
    enabled: false,
    gcTime: Infinity,
  });
  return { ...data, ready: !!storageKey };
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
    localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    // A full store still allows this session's history. Never interrupt audio.
  }
}

export function recordPlay(track: Track) {
  if (!track.title || track.unavailable || !/^[\w-]{11}$/.test(track.videoId)) return;
  // Playlist edit and account history tokens don't belong to a local row.
  const { videoId, title, artists, album, thumbnail, durationSec, explicit } = track;
  const row = { videoId, title, artists, album, thumbnail, durationSec, explicit, index: null, plays: null };
  edit((h) => h.enabled ? { ...h, tracks: [row, ...h.tracks.filter((t) => t.videoId !== videoId)].slice(0, 200) } : h);
}

export function recordSearch(query: string) {
  const text = query.trim();
  if (!text) return;
  edit((h) => h.enabled ? {
    ...h, searches: [text, ...h.searches.filter((s) => s.toLowerCase() !== text.toLowerCase())].slice(0, 12),
  } : h);
}

export function forgetPlay(videoId: string) {
  edit((h) => ({ ...h, tracks: h.tracks.filter((t) => t.videoId !== videoId) }));
}

export function clearDeviceHistory(field: 'searches' | 'tracks') {
  edit((h) => ({ ...h, [field]: [] }));
}

export function setDeviceHistoryEnabled(enabled: boolean) {
  edit((h) => ({ ...h, enabled }));
}
