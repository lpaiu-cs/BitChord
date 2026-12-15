// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { useIosPlaybackSync } from '@/iosPlaybackSync';
import type { Track } from '@/data/music/types';
import { asEntry } from '@/playback/queue/timeline';
import { UpNext } from '@/shell/UpNext';
import { getPlayhead, restoreLastPlayback, restoreQueue, usePlayer } from './player';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const radio = vi.hoisted(() => vi.fn());
vi.mock('@/data/music/api', () => ({ fetchRadio: radio }));
const config = vi.hoisted(() => ({ ios: true, standalone: true }));
vi.mock('@/config', () => ({ config }));
vi.mock('@/party/listenTogether', () => ({
  useParty: (select: (state: unknown) => unknown) => select({ code: null, playback: { autoplayEnabled: false } }),
}));

function song(id: string): Track {
  return {
    videoId: id, title: id, artists: [{ name: 'IU', id: null }], album: null,
    durationSec: 200, explicit: false, thumbnail: null, index: null, plays: null,
  };
}
const album = { title: 'Palette', type: 'album' } as const;
const player = usePlayer.getState;
const remaining = () => player().queue.slice(player().index + 1).map((e) => e.track.videoId);

beforeEach(() => {
  radio.mockReset();
  localStorage.clear();
  const queue = ['current', 'album1', 'album2'].map((id) => asEntry(song(id), 'context', album));
  usePlayer.setState({ queue, index: 0, shuffle: false, autoplay: false });
});

it('keeps queued songs across a jump, a single search pick and a shuffle round trip', () => {
  player().addToQueue([song('a'), song('b'), song('c')]);
  player().jumpTo(3);
  expect(remaining()).toEqual(['a', 'b', 'album1', 'album2']);
  player().toggleShuffle();
  player().moveToNext(player().index + 2);
  player().playTrack(song('picked'), { title: 'Search', type: 'search' });
  player().toggleShuffle();
  expect(remaining()).toEqual(['b', 'a', 'album1', 'album2']);
});

it('keeps additions during a station request and does not discard the album if loading fails', async () => {
  player().addToQueue([song('manual')]);
  radio.mockRejectedValueOnce(new Error('offline'));
  await expect(player().startRadio(song('current'))).rejects.toThrow('offline');
  expect(remaining()).toEqual(['manual', 'album1', 'album2']);
  radio.mockResolvedValueOnce({ candidates: [{ track: song('radio'), isVideo: false }], seedIsVideo: false });
  const pending = player().startRadio(song('current'));
  player().addToQueue([song('during')]);
  await pending;
  expect(remaining()).toEqual(['manual', 'during', 'radio']);
});

it('ignores a late station response after a different entry with the same track ID starts', async () => {
  radio.mockResolvedValueOnce({ candidates: [{ track: song('radio'), isVideo: false }], seedIsVideo: false });
  const pending = player().startRadio(song('current'));
  player().playTrack(song('current'), { title: 'Home', type: 'home' });
  await pending;
  expect(remaining()).toEqual(['album1', 'album2']);
});

function restoreSecondTrack(positionSec: number) {
  const track = song('resume');
  restoreLastPlayback({ track, positionSec, replace: true });
  restoreQueue([asEntry(song('earlier'), 'context', album), asEntry(track, 'context', album)], 1, null);
}

it('restarts a restored paused song past ten seconds, then goes back on a second press', () => {
  restoreSecondTrack(92);
  player().previous();
  expect(player().index).toBe(1);
  expect(player().status).toBe('paused');
  expect(getPlayhead()?.sec).toBe(0);
  player().previous();
  expect(player().index).toBe(0);
});

it('saves a paused seek and restart immediately without rewriting the queue or waiting for pagehide', () => {
  restoreSecondTrack(1);
  const root = createRoot(document.createElement('div'));
  act(() => root.render(createElement(() => (useIosPlaybackSync(), null))));
  const saved = () => JSON.parse(localStorage.getItem('bitchord:ios:place') ?? 'null');
  const entryId = player().queue[1]!.entryId;
  try {
    player().seek(92);
    expect(saved()).toEqual({ entryId, positionSec: 92 });
    player().previous();
    expect(saved()).toEqual({ entryId, positionSec: 0 });
    expect(localStorage.getItem('bitchord:ios:queue')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

// Hold the response until the user's second action has reached the player.
async function pendingNext(seed: string) {
  usePlayer.setState({ queue: [asEntry(song(seed), 'context', album)], index: 0, autoplay: true, repeat: 'off' });
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  radio.mockImplementationOnce(async () => {
    await pending;
    return { candidates: ['one', 'two'].map((id) => ({ track: song(id), isVideo: false })), seedIsVideo: false };
  });
  player().next();
  await vi.waitFor(() => expect(radio).toHaveBeenCalledWith(seed));
  return async () => {
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
}

it.each(['picked', 'last'])('keeps the new album on its first song (%s) after a late Next', async (id) => {
  const respond = await pendingNext('last');
  player().playTracks([song(id), song('second')], 0, album);
  await respond();
  expect(player().index).toBe(0);
  expect(remaining()).toEqual(['second']);
});

it('respects a manual addition while waiting for more music on the same entry', async () => {
  const respond = await pendingNext('manual');
  player().addToQueue([song('added')]);
  await respond();
  expect(player().queue[player().index]?.track.videoId).toBe('added');
  expect(remaining()).toEqual(['one', 'two']);
});

it('advances once when Next is pressed twice during the same refill', async () => {
  const respond = await pendingNext('double');
  player().next();
  await respond();
  expect(radio).toHaveBeenCalledTimes(1);
  expect(player().queue[player().index]?.track.videoId).toBe('one');
});

it('still advances if the player reloads the same entry while waiting', async () => {
  restoreSecondTrack(42);
  usePlayer.setState({ autoplay: true, repeat: 'off' });
  const entry = player().queue[1]!;
  radio.mockResolvedValueOnce({ candidates: [{ track: song('next'), isVideo: false }], seedIsVideo: false });
  player().next();
  // Resume loads audio for this entry, just as a source swap starts a new load.
  player().togglePlay();
  expect(player().queue[player().index]?.entryId).toBe(entry.entryId);
  await vi.waitFor(() => expect(player().queue[player().index]?.track.videoId).toBe('next'));
});

it('does not revive a pending Next after moving away and returning to the same entry', async () => {
  const respond = await pendingNext('return');
  const original = player().queue[0]!;
  usePlayer.setState({ queue: [asEntry(song('other'), 'context', album), original], index: 1 });
  player().jumpTo(0);
  player().jumpTo(1);
  await respond();
  expect(player().queue[player().index]?.entryId).toBe(original.entryId);
});

it('gets the new selection its own recommendations when Next overlaps a previous refill', async () => {
  const respond = await pendingNext('old');
  radio.mockResolvedValueOnce({ candidates: [{ track: song('new-radio'), isVideo: false }], seedIsVideo: false });
  player().playTracks([song('new')], 0, album);
  player().next();
  await respond();
  await vi.waitFor(() => expect(player().queue[player().index]?.track.videoId).toBe('new-radio'));
  expect(radio.mock.calls.map(([id]) => id)).toEqual(['old', 'new']);
  expect(player().queue.map((e) => e.track.videoId)).toEqual(['new', 'new-radio']);
});

it('drops recommendations if repeat was enabled before the response arrived', async () => {
  const respond = await pendingNext('repeat');
  player().cycleRepeat();
  await respond();
  expect(remaining()).toEqual([]);
});

it('drops on the line before a song in both directions, even after a manual insertion', () => {
  player().playTracks(['A', 'B', 'C', 'D'].map(song), 0, album);
  const [, b, c, d] = player().queue;
  player().playNext([song('B')]);
  player().move(b!.entryId, { before: d!.entryId });
  expect(remaining()).toEqual(['B', 'C', 'B', 'D']);
  expect(player().queue[3]).toBe(b);
  player().move(d!.entryId, { before: c!.entryId });
  expect(remaining()).toEqual(['B', 'D', 'C', 'B']);
});

it('moves by one via the menu without crossing the current song or dropping on a removed target', () => {
  const [current, a, b] = player().queue;
  player().move(a!.entryId, { offset: -1 });
  player().move(current!.entryId, { offset: 1 });
  player().move(b!.entryId, { before: 'gone' });
  expect(remaining()).toEqual(['album1', 'album2']);
  player().move(a!.entryId, { offset: 1 });
  expect(remaining()).toEqual(['album2', 'album1']);
  player().move(a!.entryId, { offset: -1 });
  expect(remaining()).toEqual(['album1', 'album2']);
});

it('does not move after a missing, playing or identical entry', () => {
  const original = player().queue;
  const [current, a, b] = original;
  player().move(a!.entryId, { after: 'missing' });
  player().move(b!.entryId, { after: current!.entryId });
  player().move(a!.entryId, { after: a!.entryId });
  player().move('missing', { after: b!.entryId });
  expect(player().queue).toBe(original);
});

it.each([true, false])('shows a line below only the last song and drops the chosen copy there (iOS=%s)', (ios) => {
  const queue = ['current', 'same', 'same', 'last'].map((id) => asEntry(song(id), 'context', album));
  usePlayer.setState({ queue, index: 0 });
  const host = document.createElement('div');
  const root = createRoot(host);
  const drag = (row: HTMLElement, type: string, clientY = 0) => {
    // happy-dom's DragEvent does not pass through pointer coordinates.
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
    Object.defineProperty(event, 'dataTransfer', { value: new DataTransfer() });
    act(() => { row.dispatchEvent(event); });
  };
  config.ios = ios;
  try {
    act(() => root.render(createElement(UpNext)));
    const [first, second, last] = host.querySelectorAll<HTMLElement>('li[draggable="true"]');
    for (const row of [second!, last!]) {
      vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 300, 55));
    }
    drag(first!, 'dragstart');
    drag(second!, 'dragover', 150);
    expect(second!.dataset.over).toBe('before');
    drag(last!, 'dragover', 105);
    expect(last!.dataset.over).toBe('before');
    drag(last!, 'dragover', 150);
    expect(last!.dataset.over).toBe('after');
    drag(first!, 'dragend');
    expect(host.querySelector('[data-over]')).toBeNull();
    expect(player().queue).toBe(queue);

    drag(first!, 'dragstart');
    drag(last!, 'dragover', 150);
    drag(last!, 'drop', 150);
    expect(player().queue).toEqual([queue[0], queue[2], queue[3], queue[1]]);
    expect(player().queue.at(-1)).toBe(queue[1]);
    expect(host.querySelector('[data-over]')).toBeNull();
  } finally {
    act(() => root.unmount());
    config.ios = true;
  }
});
