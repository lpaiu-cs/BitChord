// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const restoreQueue = vi.fn();
const restoreLastPlayback = vi.fn((_: { track: unknown; positionSec: number }) => true);

vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/state/player', () => ({
  getCanonicalOrder: () => null,
  getShownPlayhead: () => null,
  restoreLastPlayback: (args: { track: unknown; positionSec: number }) => restoreLastPlayback(args),
  restoreQueue: (...args: unknown[]) => restoreQueue(...args),
  usePlayer: { getState: () => ({ queue: [], index: -1, status: 'idle' }), subscribe: () => () => {} },
}));

const { useIosPlaybackSync } = await import('./iosPlaybackSync');

const OLD = 'bitchord:ios:playback';
const QUEUE = 'bitchord:ios:queue';
const PLACE = 'bitchord:ios:place';

const queue = Array.from({ length: 300 }, (_, i) => ({
  entryId: `e${i}`,
  track: { videoId: `video${String(i).padStart(6, '0')}`, title: `Song ${i}`, artists: [], album: null, durationSec: 200 },
  tier: 'context',
  source: null,
}));

let root: Root | null = null;
function mount() {
  const host = document.createElement('div');
  root = createRoot(host);
  act(() => root!.render(createElement(() => (useIosPlaybackSync(), null))));
}

beforeEach(() => {
  localStorage.clear();
  restoreQueue.mockClear();
  restoreLastPlayback.mockClear();
  localStorage.setItem(OLD, JSON.stringify({ queue, index: 5, positionSec: 42 }));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.restoreAllMocks();
});

describe('useIosPlaybackSync: the first build’s record', () => {
  it('is restored whole, written in the new form, and only then dropped', () => {
    mount();
    expect(restoreLastPlayback).toHaveBeenCalledWith(expect.objectContaining({ positionSec: 42 }));
    expect(restoreQueue).toHaveBeenCalledWith(queue, 5, null);
    expect(JSON.parse(localStorage.getItem(QUEUE)!).queue).toHaveLength(300);
    expect(JSON.parse(localStorage.getItem(PLACE)!)).toEqual({ entryId: 'e5', positionSec: 42 });
    expect(localStorage.getItem(OLD)).toBeNull();
  });

  it('stays when the new form can’t be written, so the next launch has it', () => {
    const setItem = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key === QUEUE) throw new DOMException('full', 'QuotaExceededError');
      setItem(key, value);
    });
    mount();
    expect(restoreQueue).toHaveBeenCalledWith(queue, 5, null);
    expect(localStorage.getItem(OLD)).not.toBeNull();
  });
});
