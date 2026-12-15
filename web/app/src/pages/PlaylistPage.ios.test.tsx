// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Paged } from '@/data/music/api';
import type { Track } from '@/data/music/types';
import { queryClient } from '@/lib/queryClient';
import { MobilePlayerBar } from '@/shell/MobilePlayerBar';
import { UpNext } from '@/shell/UpNext';
import { restoreQueue, usePlayer } from '@/state/player';
import { useToast } from '@/state/toast';
import PlaylistPage from './PlaylistPage';

const { fetchPlaylist, fetchRadio, viewport } = vi.hoisted(() => ({
  fetchPlaylist: vi.fn(), fetchRadio: vi.fn(), viewport: { end: false },
}));
vi.mock('@/config', () => ({ config: { ios: true, standalone: true } }));
vi.mock('@/extension/useExtension', () => ({
  extensionQueryKey: ['extension', 'detect'],
  useExtension: () => ({ state: 'present', extension: { info: { capabilities: ['yt'] } } }),
}));
vi.mock('@/data/music/api', () => ({ fetchPlaylist, fetchRadio }));
vi.mock('@/party/listenTogether', () => ({
  useParty: (select: (state: unknown) => unknown) => select({ code: null, playback: { autoplayEnabled: false } }),
}));
vi.mock('@/shell/useScrubber', () => ({ useScrubber: () => ({ bar: null }) }));
vi.mock('@/components/music/TrackMenu', () => ({ TrackMenu: () => null }));
vi.mock('@/components/music/DetailHeader', () => ({
  DetailHeader: ({ onPlay, onShuffle }: { onPlay: () => void; onShuffle: () => void }) => (
    <><button id="play" onClick={onPlay}>Play</button><button id="shuffle" onClick={onShuffle}>Shuffle</button></>
  ),
}));
// Render real TrackList rows without depending on layout in happy-dom.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 54,
    options: { scrollMargin: 0 },
    getVirtualItems: () => [0, 4, ...(viewport.end ? [count - 1] : [])].map((index) => ({ key: index, index, start: index * 54 })),
  }),
}));
vi.mock('@/playback/youtube/engine', () => ({
  YouTubeEngine: class {
    audio: HTMLAudioElement;
    native = { metadata() {} };
    constructor(audio: HTMLAudioElement) { this.audio = audio; }
    async stop() {}
    async prepare() {}
    async load(videoId: string) {
      Object.defineProperty(this.audio, 'paused', { value: false, configurable: true });
      this.audio.dispatchEvent(new Event('playing'));
      return { videoId, title: videoId, author: 'IU', durationSec: 200, thumbnails: [], stream: {} };
    }
  },
}));

function song(n: number): Track {
  return {
    videoId: String(n).padStart(11, '0'), title: `곡 ${n}`, artists: [], album: null,
    thumbnail: null, explicit: false, durationSec: 200, index: null, plays: null,
  };
}
type Page = Paged<Track[]>;
const first = Array.from({ length: 100 }, (_, i) => song(i + 1));
const last = { data: [song(101)], next: null };
const player = usePlayer.getState;
const order = () => player().queue.map((entry) => Number(entry.track.videoId));
const complete = Array.from({ length: 101 }, (_, i) => i + 1);
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  viewport.end = false;
  queryClient.setQueryData(['extension', 'detect'], { info: { capabilities: ['yt'] } });
  usePlayer.setState({ index: -1, queue: [], nowPlaying: null, status: 'idle', repeat: 'off', shuffle: false, autoplay: false, preferMusicOnly: false });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreQueue([], -1, null);
  useToast.getState().dismiss();
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function run(action: () => void) {
  await act(async () => {
    action();
    await vi.advanceTimersByTimeAsync(25);
  });
}
async function renderPlaylist(more: () => Promise<Page>) {
  fetchPlaylist.mockResolvedValue({ page: { title: '내 플리', tracks: first, meta: '101 songs' }, more });
  await run(() => root.render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/playlist/PLx']}>
        <Routes><Route path="/playlist/:id" element={<PlaylistPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await run(() => {});
}

async function start(selector: string) {
  let release!: (page: Page) => void;
  const more = vi.fn(() => new Promise<Page>((resolve) => { release = resolve; }));
  await renderPlaylist(more);
  await run(() => host.querySelector<HTMLButtonElement>(selector)!.click());
  expect(more).toHaveBeenCalledTimes(1);
  expect(player().queue).toHaveLength(100);
  return { release, more };
}

it.each(['#play', '#shuffle', '[aria-label="Play 곡 5"]'])('plays immediately from %s and queues all 101 after leaving', async (selector) => {
  const { release } = await start(selector);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(player().status).toBe('playing');
  const selected = player().queue[player().index]!;
  if (selector !== '#shuffle') expect(selected.track).toEqual(song(selector === '#play' ? 1 : 5));
  await run(() => root.render(null));
  await run(() => release(last));
  expect(player().queue[player().index]).toBe(selected);
  expect(player().queue.every((entry) => entry.source?.id === 'PLx')).toBe(true);
  if (selector === '#shuffle') {
    expect(order().sort((a, b) => a - b)).toEqual(complete);
    player().toggleShuffle();
    expect(order().slice(1)).toEqual(complete.filter((n) => n !== Number(selected.track.videoId)));
  } else {
    expect(order()).toEqual(complete);
  }
});

it('shares the continuation with a simultaneous scroll without adding the page twice', async () => {
  viewport.end = true;
  const { release, more } = await start('#play');
  await run(() => release(last));
  expect(host.querySelector('[aria-label="Play 곡 101"]')).not.toBeNull();
  expect(order()).toEqual(complete);
  expect(more).toHaveBeenCalledTimes(1);
});

it('preserves manual edits, history and duplicate playlist occurrences across multiple pages', async () => {
  const { release } = await start('[aria-label="Play 곡 5"]');
  await run(() => {
    player().removeAt(5);
    player().addToQueue([song(200)]);
    player().playNext([song(201)]);
    player().next();
  });
  const before = player().queue;
  expect(order().slice(0, 8)).toEqual([1, 2, 3, 4, 5, 201, 200, 7]);
  await run(() => release({ data: [song(1)], next: async () => last }));
  expect(player().queue.slice(0, before.length)).toEqual(before);
  expect(player().queue[player().index]?.track).toEqual(song(201));
  expect(order().slice(-2)).toEqual([1, 101]);
});

it('restores playlist order without displacing Play Next after enabling shuffle mid-request', async () => {
  const { release } = await start('[aria-label="Play 곡 5"]');
  await run(() => {
    player().toggleShuffle();
    player().playNext([song(201)]);
  });
  const arranged = player().queue;
  await run(() => release(last));
  expect(player().queue.slice(0, 6)).toEqual(arranged.slice(0, 6));
  expect(player().queue.filter((entry) => entry.track.videoId !== song(101).videoId)).toEqual(arranged);
  await run(() => player().toggleShuffle());
  expect(order()).toEqual([1, 2, 3, 4, 5, 201, ...complete.slice(5)]);
});

it('discards late pages even when another queue starts from the same song and source', async () => {
  const { release } = await start('#play');
  await run(() => player().playTracks([song(1), song(201)], 0, player().queue[0]!.source!));
  await run(() => release(last));
  expect(order()).toEqual([1, 201]);
});

it('keeps an explicit pause while a skip waits at the page boundary', async () => {
  viewport.end = true;
  const { release } = await start('[aria-label="Play 곡 100"]');
  await act(async () => { await vi.dynamicImportSettled(); });
  await run(() => player().next());
  await run(() => usePlayer.setState({ status: 'paused' }));
  await run(() => release(last));
  expect(player().status).toBe('paused');
  expect(player().index).toBe(99);
  expect(order()).toEqual(complete);
});

it('keeps the playlist when picking a single song and drops it only once a radio replaces it', async () => {
  const { release } = await start('#play');
  await run(() => player().playTrack(song(200), { title: 'Search', type: 'search' }));
  let later!: (page: Page) => void;
  const next = () => new Promise<Page>((resolve) => { later = resolve; });
  await run(() => release({ ...last, next }));
  expect(order()).toEqual([200, ...complete.slice(1)]);
  fetchRadio.mockResolvedValue({ candidates: [{ track: song(300), isVideo: false }], seedIsVideo: false });
  await act(async () => { await player().startRadio(song(200)); });
  await run(() => later({ data: [song(102)], next: null }));
  expect(order()).toEqual([200, 300]);
});

it('waits at the boundary for playable tracks before offering radio', async () => {
  viewport.end = true;
  fetchRadio.mockResolvedValue({ candidates: [{ track: song(300), isVideo: false }], seedIsVideo: false });
  usePlayer.setState({ autoplay: true });
  const { release } = await start('[aria-label="Play 곡 100"]');
  await run(() => player().next());
  expect(player().index).toBe(99);
  expect(fetchRadio).not.toHaveBeenCalled();
  await run(() => release({ data: [], next: async () => last }));
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(player().index).toBe(100);
  expect(order().slice(-2)).toEqual([101, 300]);
});

it('keeps loaded songs usable after repeat failures and resumes on Retry', async () => {
  const more = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockRejectedValueOnce(new Error('Offline')).mockResolvedValue(last);
  await renderPlaylist(more);
  await run(() => host.querySelector<HTMLButtonElement>('#play')!.click());
  const retry = () => useToast.getState().current!.action!.run();
  await run(retry);
  await run(() => {
    player().playNext([song(200)]);
    player().next();
  });
  expect(order().slice(0, 3)).toEqual([1, 200, 2]);
  expect(more).toHaveBeenCalledTimes(2);
  await run(retry);
  expect(order()).toEqual([1, 200, ...complete.slice(1)]);
  expect(more).toHaveBeenCalledTimes(3);
});

it.each(['retry', 'next'])('offers %s after a page error outlives its toast with repeat and AutoPlay off', async (action) => {
  let reject!: (reason: Error) => void;
  const more = vi.fn()
    .mockImplementationOnce(() => new Promise<Page>((_, fail) => { reject = fail; }))
    .mockResolvedValueOnce(last);
  await run(() => {
    player().playTracks(first, 99, { type: 'playlist', title: '내 플리' }, more);
    root.render(<><MobilePlayerBar /><UpNext /></>);
  });
  const next = () => host.querySelector<HTMLButtonElement>('[aria-label="Next"]')!;
  const retry = () => host.querySelector<HTMLButtonElement>('[aria-label="Retry loading playlist songs"]');
  expect(next().disabled).toBe(false);
  expect(host.textContent).toContain('Loading more playlist songs');
  expect(host.textContent).not.toContain('Nothing in Up Next');
  await run(() => next().click());
  expect(more).toHaveBeenCalledTimes(1);
  await run(() => reject(new Error('Offline')));
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(useToast.getState().current).toBeNull();
  expect(retry()).not.toBeNull();
  expect(next().disabled).toBe(false);
  expect(host.textContent).not.toContain('Nothing in Up Next');
  if (action === 'retry') {
    await run(() => retry()!.click());
    expect(player().index).toBe(99);
    expect(host.textContent).toContain('곡 101');
  }
  await run(() => next().click());
  expect(more).toHaveBeenCalledTimes(2);
  expect(player().index).toBe(100);
  expect(next().disabled).toBe(true);
  expect(retry()).toBeNull();
  expect(host.textContent).toContain('Nothing in Up Next');
});
