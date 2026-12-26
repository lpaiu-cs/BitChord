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
const recordPlays = vi.fn();
const recordSustainedPlay = vi.fn();
const currentState = vi.fn();
const playhead = vi.fn();
const confirmIosProfile = vi.fn();
const acknowledgeIosPlay = vi.fn();
const reconnectIosAudio = vi.fn();
const subscribe = vi.fn((_listener: (state: unknown, prev: unknown) => void) => () => {});

vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/data/music/deviceHistory', () => ({ recordPlays, recordSustainedPlay }));
vi.mock('@/state/player', () => ({
  reconnectIosAudio, confirmIosProfile, acknowledgeIosPlay,
  currentPlayId: () => 'live-play',
  getCanonicalOrder: () => null,
  getShownPlayhead: playhead,
  restoreLastPlayback: (args: { track: unknown; positionSec: number }) => restoreLastPlayback(args),
  restoreQueue: (...args: unknown[]) => restoreQueue(...args),
  usePlayer: { getState: currentState, subscribe },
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
  recordPlays.mockReset().mockReturnValue(true);
  recordSustainedPlay.mockClear();
  playhead.mockReset().mockReturnValue(null);
  currentState.mockReset().mockReturnValue({ queue: [], index: -1, status: 'idle' });
  confirmIosProfile.mockClear();
  acknowledgeIosPlay.mockClear();
  subscribe.mockClear();
  localStorage.setItem(OLD, JSON.stringify({ queue, index: 5, positionSec: 42 }));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.restoreAllMocks();
});

it('recovers the selected song and shuffle order after a playlist tile was saved as a track', () => {
  const tile = { ...queue[0]!, track: { ...queue[0]!.track, videoId: 'VLPL' + 'a'.repeat(32) } };
  const rows = [tile, queue[1], queue[2]];
  localStorage.setItem(QUEUE, JSON.stringify({ queue: rows, index: 0, canonical: [['e2', 0], ['e0', 1], ['e1', 2]] }));
  localStorage.setItem(PLACE, JSON.stringify({ entryId: 'e0', positionSec: 91 }));
  mount();
  expect(restoreLastPlayback).toHaveBeenCalledWith(expect.objectContaining({ track: queue[1]!.track, positionSec: 0 }));
  expect(restoreQueue).toHaveBeenCalledWith(rows.slice(1), 0, [['e2', 0], ['e1', 2]]);
});

it('records only a playing entry and does not count a resume or a prefetched queue update again', () => {
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt.auth'] } });
  queryClient.setQueryData(ytAuthQueryKey, { signedIn: false, browserSignedIn: false });
  mount();
  const listener = subscribe.mock.calls[0]![0];
  const state = { queue, index: 5, nowPlaying: queue[5]!.track, status: 'paused' };
  listener(state, state);
  listener({ ...state, status: 'loading' }, state);
  expect(recordPlays).not.toHaveBeenCalled();
  const playing = { ...state, status: 'playing' };
  listener(playing, state);
  listener({ ...playing, queue: [...queue] }, playing);
  listener(playing, state);
  expect(recordPlays).toHaveBeenCalledTimes(1);
  expect(acknowledgeIosPlay).toHaveBeenCalledExactlyOnceWith(queue[5]!.entryId);
  expect(recordPlays).toHaveBeenCalledWith([expect.objectContaining({ videoId: queue[5]!.track.videoId })],
    'live-play');
});

it('only credits sustained progress once, excluding the restored position, scrubs, and pauses', () => {
  vi.useFakeTimers();
  try {
    queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt.auth'] } });
    queryClient.setQueryData(ytAuthQueryKey, { signedIn: false, browserSignedIn: false });
    mount();
    const listener = subscribe.mock.calls[0]![0];
    const playing = { queue, index: 5, nowPlaying: queue[5]!.track, status: 'playing' };
    const paused = { ...playing, status: 'paused' };
    currentState.mockReturnValue(playing);
    listener(playing, paused);
    const sample = (sec: number) => {
      playhead.mockReturnValue({ sec, paused: false });
      vi.advanceTimersByTime(5_000);
    };
    [42, 47, 150, 155].forEach(sample);
    currentState.mockReturnValue(paused);
    listener(paused, playing);
    sample(160);
    currentState.mockReturnValue(playing);
    listener(playing, paused);
    [165, 170, 175, 180].forEach(sample);
    expect(recordSustainedPlay).not.toHaveBeenCalled();
    [185, 190, 195].forEach(sample);
    expect(recordSustainedPlay).toHaveBeenCalledExactlyOnceWith('anonymous', queue[5]!.track.videoId);
    expect(recordPlays).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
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
  expect(recordPlays).not.toHaveBeenCalled();
  const signedIn = current !== 'anonymous';
  queryClient.setQueryData(ytAuthQueryKey, {
    browserSignedIn: signedIn, signedIn, connected: true, problem: null,
    active: signedIn ? { id: '0:own', profileId: current } : null,
  });
  expect(recordPlays.mock.calls.flatMap(([tracks]) => tracks).map((track) => track.videoId)).toEqual(
    match ? queue.slice(3, 6).map((entry) => entry.track.videoId) : [],
  );
});

describe('native listening history after WebKit reconnects', () => {
  function confirm(profileId: string) {
    queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt.auth'] } });
    queryClient.setQueryData(ytAuthQueryKey, {
      browserSignedIn: true, signedIn: true, connected: true, problem: null,
      active: { id: '0:own', profileId },
    });
  }

  async function rejoin(indexes: number[]) {
    reconnectIosAudio.mockImplementationOnce((onRejoin) => onRejoin({
      entryId: queue[5]!.entryId, historyProfile: 'profile', heardCurrent: true,
      completed: indexes.map((index) => queue[index]!.track),
    }));
    mount();
    await vi.waitFor(() => expect(reconnectIosAudio).toHaveBeenCalledOnce());
    const playing = { queue, index: 5, nowPlaying: queue[5]!.track, status: 'playing' };
    return () => subscribe.mock.calls[0]![0](playing, playing);
  }

  it('forwards the whole ordered batch with repeats and the final song even without a new playing event', async () => {
    const indexes = [5, 3, 3, 4, 5];
    await rejoin(indexes);
    expect(recordPlays).not.toHaveBeenCalled();
    confirm('profile');
    expect(recordPlays).toHaveBeenCalledExactlyOnceWith(indexes.map((i) => queue[i]!.track), undefined);
  });

  it.each([true, false])('records the live song only once when playing resumes before identity confirmation = %s', async (early) => {
    const resume = await rejoin([4, 5]);
    if (early) resume();
    expect(recordPlays).not.toHaveBeenCalled();
    confirm('profile');
    resume();
    expect(recordPlays.mock.calls.flatMap(([tracks]) => tracks).map((track) => track.videoId)).toEqual(
      queue.slice(4, 6).map((entry) => entry.track.videoId),
    );
  });

  it('does not replay the current song into a different account after reattaching', async () => {
    confirm('other');
    const resume = await rejoin([4, 5]);
    resume();
    confirm('profile');
    resume();
    expect(recordPlays).not.toHaveBeenCalled();
  });
});

it('renews the future queue owner even for a new session of the same profile without replaying deleted history', async () => {
  reconnectIosAudio.mockImplementationOnce((onRejoin) => onRejoin({
    entryId: queue[5]!.entryId, historyProfile: 'A', heardCurrent: true, completed: [],
  }));
  mount();
  await vi.waitFor(() => expect(reconnectIosAudio).toHaveBeenCalledOnce());
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt.auth'] } });
  for (const profileId of ['A', 'B', 'B', 'A']) {
    queryClient.setQueryData(ytAuthQueryKey, {
      browserSignedIn: true, signedIn: true, connected: true, problem: null,
      active: { id: '0:own', profileId },
    });
    const playing = { queue, index: 5, nowPlaying: queue[5]!.track, status: 'playing' };
    subscribe.mock.calls[0]![0](playing, playing);
  }
  expect(confirmIosProfile.mock.calls).toEqual([['A'], ['B'], ['B'], ['A']]);
  expect(recordPlays).not.toHaveBeenCalled();
});

it.each(['A', 'B'])('holds a live start while refreshing A and commits only for the same confirmed owner %s', async (next) => {
  const profile = (profileId: string) => ({
    signedIn: true, browserSignedIn: true, connected: true, active: { id: '0:own', profileId },
  });
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt.auth'] } });
  queryClient.setQueryData(ytAuthQueryKey, profile('A'));
  mount();
  let finish!: () => void;
  const refresh = queryClient.fetchQuery({
    queryKey: ytAuthQueryKey, staleTime: 0,
    queryFn: () => new Promise((resolve) => { finish = () => resolve(profile(next)); }),
  });
  const playing = { queue, index: 5, nowPlaying: queue[5]!.track, status: 'playing' };
  subscribe.mock.calls[0]![0](playing, playing);
  expect(recordPlays).not.toHaveBeenCalled();
  expect(acknowledgeIosPlay).not.toHaveBeenCalled();
  finish();
  await refresh;
  expect(recordPlays).toHaveBeenCalledTimes(next === 'A' ? 1 : 0);
  expect(acknowledgeIosPlay).toHaveBeenCalledExactlyOnceWith(queue[5]!.entryId);
});
