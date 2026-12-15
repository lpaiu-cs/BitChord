// @vitest-environment happy-dom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '@/lib/queryClient';
import { extensionQueryKey } from '@/extension/useExtension';
import { ytAuthQueryKey } from '@/extension/useYtAuth';

const restoreQueue = vi.fn();
const restoreLastPlayback = vi.fn((_: { track: unknown; positionSec: number }) => true);
const recordPlay = vi.fn();
const reconnectIosAudio = vi.fn();
const subscribe = vi.fn((_listener: (state: unknown, prev: unknown) => void) => () => {});

vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/data/music/deviceHistory', () => ({ recordPlay }));
vi.mock('@/state/player', () => ({
  reconnectIosAudio,
  getCanonicalOrder: () => null,
  getShownPlayhead: () => null,
  restoreLastPlayback: (args: { track: unknown; positionSec: number }) => restoreLastPlayback(args),
  restoreQueue: (...args: unknown[]) => restoreQueue(...args),
  usePlayer: { getState: () => ({ queue: [], index: -1, status: 'idle' }), subscribe },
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
  queryClient.clear();
  reconnectIosAudio.mockReset();
  restoreQueue.mockClear();
  restoreLastPlayback.mockClear();
  recordPlay.mockClear();
  subscribe.mockClear();
  localStorage.setItem(OLD, JSON.stringify({ queue, index: 5, positionSec: 42 }));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.restoreAllMocks();
});

it('records only a playing entry and does not count a resume or a prefetched queue update again', () => {
  mount();
  const listener = subscribe.mock.calls[0]![0];
  const state = { queue, index: 5, nowPlaying: queue[5]!.track, status: 'paused' };
  listener(state, state);
  listener({ ...state, status: 'loading' }, state);
  expect(recordPlay).not.toHaveBeenCalled();
  const playing = { ...state, status: 'playing' };
  listener(playing, state);
  listener({ ...playing, queue: [...queue] }, playing);
  listener(playing, state);
  expect(recordPlay).toHaveBeenCalledTimes(1);
  expect(recordPlay).toHaveBeenCalledWith(expect.objectContaining({ videoId: queue[5]!.track.videoId }));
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

  /** Storage that refuses [key], as a full one would. */
  const refuse = (key: string) => {
    const setItem = localStorage.setItem.bind(localStorage);
    return vi.spyOn(localStorage, 'setItem').mockImplementation((k: string, value: string) => {
      if (k === key) throw new DOMException('full', 'QuotaExceededError');
      setItem(k, value);
    });
  };

  it('stays when the new queue can’t be written, so the next launch has it', () => {
    refuse(QUEUE);
    mount();
    expect(restoreQueue).toHaveBeenCalledWith(queue, 5, null);
    expect(localStorage.getItem(OLD)).not.toBeNull();
  });

  it('stays when the new place can’t be written, and the next launch restores it from there', () => {
    const refused = refuse(PLACE);
    mount();
    expect(localStorage.getItem(OLD)).not.toBeNull();
    // No new queue without its place: it would be read as the finished migration, from the top.
    expect(localStorage.getItem(QUEUE)).toBeNull();

    act(() => root?.unmount());
    refused.mockRestore();
    restoreLastPlayback.mockClear();
    mount();
    expect(restoreLastPlayback).toHaveBeenCalledWith(expect.objectContaining({ positionSec: 42 }));
    expect(JSON.parse(localStorage.getItem(PLACE)!)).toEqual({ entryId: 'e5', positionSec: 42 });
    expect(localStorage.getItem(OLD)).toBeNull();
  });
});

it.each([
  ['profile', 'profile', true],
  ['profile', 'other', false],
  ['anonymous', 'anonymous', true],
  ['profile', 'anonymous', false],
  [undefined, 'profile', false],
] as const)('defers detached history for %s until the identity %s is confirmed', async (historyProfile, current, match) => {
  reconnectIosAudio.mockImplementationOnce((onRejoin) => onRejoin({
    entryId: queue[5]!.entryId, historyProfile, completed: [queue[3]!.track, queue[4]!.track],
  }));
  mount();
  await vi.waitFor(() => expect(reconnectIosAudio).toHaveBeenCalledOnce());
  const playing = { queue, index: 5, nowPlaying: queue[5]!.track, status: 'playing' };
  subscribe.mock.calls[0]![0](playing, playing);
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt.auth'] } });
  expect(recordPlay).not.toHaveBeenCalled();
  const signedIn = current !== 'anonymous';
  queryClient.setQueryData(ytAuthQueryKey, {
    browserSignedIn: signedIn, signedIn, connected: true, problem: null,
    active: signedIn ? { id: '0:own', profileId: current } : null,
  });
  expect(recordPlay.mock.calls.map(([track]) => track.videoId)).toEqual(
    match ? queue.slice(3, 6).map((entry) => entry.track.videoId) : [],
  );
});
