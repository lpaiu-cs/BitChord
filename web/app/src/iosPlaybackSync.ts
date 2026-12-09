import { useEffect } from 'react';
import { config } from '@/config';
import type { QueueEntry } from '@/playback/queue/timeline';
import { getPlayhead, restoreLastPlayback, usePlayer } from '@/state/player';

const KEY = 'bitchord:ios:playback';
const SAVE_INTERVAL_MS = 5_000;
/** How much of the queue is kept around the playing track. */
const KEEP_BEFORE = 50;
const KEEP_AFTER = 200;

interface SavedQueue {
  queue: QueueEntry[];
  index: number;
  positionSec: number;
}

function read(): SavedQueue | null {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as SavedQueue | null;
    if (!saved || !Array.isArray(saved.queue) || !Number.isInteger(saved.index)) return null;
    if (!saved.queue[saved.index]?.track?.videoId) return null;
    return saved;
  } catch {
    return null;
  }
}

function save(): void {
  const { queue, index, nowPlaying } = usePlayer.getState();
  if (!nowPlaying || !queue[index]) return;
  const start = Math.max(0, index - KEEP_BEFORE);
  const saved: SavedQueue = {
    queue: queue.slice(start, index + 1 + KEEP_AFTER),
    index: index - start,
    positionSec: getPlayhead()?.sec ?? 0,
  };
  try {
    localStorage.setItem(KEY, JSON.stringify(saved));
  } catch {
    // Storage full: the last good copy stays.
  }
}

/**
 * The iOS app's queue and place in it, kept across a restart. iOS ends a
 * backgrounded app's web process when it wants the memory, and the page
 * comes back empty; the desktop app keeps the same in its own files
 * (desktopPlaybackSync.ts). Restored paused, and nothing loads until play.
 */
export function useIosPlaybackSync(): void {
  useEffect(() => {
    if (!config.ios) return;
    const saved = read();
    if (saved) {
      const entry = saved.queue[saved.index]!;
      if (restoreLastPlayback({ track: entry.track, positionSec: saved.positionSec, source: entry.source })) {
        usePlayer.setState({ queue: saved.queue, index: saved.index });
      }
    }
    const timer = setInterval(save, SAVE_INTERVAL_MS);
    const onHidden = () => {
      if (document.visibilityState === 'hidden') save();
    };
    document.addEventListener('visibilitychange', onHidden);
    addEventListener('pagehide', save);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onHidden);
      removeEventListener('pagehide', save);
    };
  }, []);
}
