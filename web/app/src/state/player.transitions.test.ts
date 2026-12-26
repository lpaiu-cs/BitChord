// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { extensionQueryKey } from '@/extension/useExtension';
import { queryClient } from '@/lib/queryClient';
import { sleepAfterThisSong } from '@/playback/sleepTimer';
import { NativeAudio } from '@/playback/youtube/nativeAudio';
import { getPlayhead, pauseForSleep, usePlayer } from './player';

const radio = vi.hoisted(() => vi.fn());
const calls: { id: string; autoplay: boolean; route?: number; position: number }[] = [];
const offline = new Set<string>();
let route = 7;
let resolveUrl: Promise<void> | undefined;
let notify: (event: 'ended' | 'pause' | 'playing', details?: object) => void;

vi.mock('@/config', () => ({ config: { ios: true, standalone: true } }));
vi.mock('@/extension/useExtension', () => ({ extensionQueryKey: ['extension', 'detect'] }));
vi.mock('@/data/music/api', () => ({ fetchRadio: radio }));
vi.mock('@/playback/youtube/videoDeck', () => ({ followVideo() {} }));
vi.mock('@/addons/resolve', () => ({ warmAddonSearch() {} }));

// Keep the native transport, selection and queue logic in the test. Only
// substitute URL resolution and the AVPlayer events it would have produced.
vi.mock('@/playback/youtube/engine', () => ({
  YouTubeEngine: class {
    native: NativeAudio;
    constructor(audio: HTMLAudioElement) {
      type Listener = Parameters<ConstructorParameters<typeof NativeAudio>[1]['onAudio']>[0];
      let send: Listener;
      this.native = new NativeAudio(audio, {
        onAudio(listener) {
          send = listener;
          return () => {};
        },
        async audio(params) {
          if (params.action === 'play') {
            const paused = params.routeRevision !== route;
            notify(paused ? 'pause' : 'playing', { paused, revision: params.revision });
          }
          if (params.action !== 'load') return;
          const base = { id: String(params.id), duration: 2484, position: Number(params.position), revision: 0 };
          notify = (event, details) => send({ ...base, event, paused: true, ...details });
          if (params.videoId === 'rejected') {
            send({ ...base, event: 'error', paused: true, terminal: true, accessDenied: true, message: 'Declined in this app.' });
            return;
          }
          const paused = !params.autoplay || params.routeRevision !== route;
          send({ ...base, event: 'ready', paused });
          if (!paused) send({ ...base, event: 'playing', paused });
        },
      }, () => {});
    }

    async load(id: string, options: { autoplay: boolean; startSec: number; routeRevision: Promise<number> }) {
      const { autoplay, startSec, routeRevision } = options;
      this.native.select(autoplay, startSec);
      const revision = await routeRevision;
      calls.push({ id, autoplay, route: revision, position: startSec });
      if (resolveUrl) await resolveUrl;
      if (offline.has(id)) throw new Error('offline');
      await this.native.load('test', startSec, 2484, { videoId: id, client: 'VISIONOS', signed: false }, revision);
      return { videoId: id, title: id, author: 'IU', durationSec: 2484, thumbnails: [], stream: {} };
    }

    async prepare() {}
    async stop() { this.native.stop(); }
  },
}));

const player = usePlayer.getState;
const song = (id: string): Track => ({
  videoId: id, title: id, artists: [{ name: 'IU', id: null }], durationSec: 2484,
  album: null, thumbnail: null, explicit: false, plays: null, index: null,
});
const select = (...ids: string[]) => player().playTracks(ids.map(song), 0, { type: 'album', title: 'Album' });
const settle = () => vi.advanceTimersByTimeAsync(0);
const bridgeReady = () => queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt'] } });

beforeEach(() => {
  vi.useFakeTimers();
  route = 7;
  vi.stubGlobal('bitchordIOS', { audioRouteRevision: async () => route, async audio() {}, onAudio() {} });
  calls.length = 0;
  offline.clear();
  resolveUrl = undefined;
  radio.mockReset().mockResolvedValue({ candidates: [], seedIsVideo: false });
  usePlayer.setState({ autoplay: false, repeat: 'off', shuffle: false });
  bridgeReady();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function play(...ids: string[]) {
  select(...ids);
  await vi.waitFor(() => expect(player().status).toBe('playing'));
}

it('waits for the iOS bridge and plays only the last selection at its requested position', async () => {
  queryClient.clear();
  select('old');
  player().seek(32);
  select('new');
  expect(player().status).toBe('loading');
  expect(getPlayhead()?.sec).toBe(0);
  player().seek(1242);
  bridgeReady();
  await vi.waitFor(() => expect(player().status).toBe('playing'));
  expect(calls).toEqual([{ id: 'new', autoplay: true, position: 1242, route: 7 }]);
});

it('cancels a pending connection on pause, retaining the seek for an explicit Play', async () => {
  queryClient.clear();
  select('paused');
  player().seek(1242);
  player().togglePlay();
  bridgeReady();
  await settle();
  expect(player().status).toBe('paused');
  expect(calls).toHaveLength(0);
  player().togglePlay();
  await settle();
  expect(calls[0]?.position).toBe(1242);
});

it('offers retry on timeout and never starts unexpectedly on late connection', async () => {
  queryClient.clear();
  select('retry');
  await vi.advanceTimersByTimeAsync(5000);
  expect(player().status).toBe('error');
  expect(player().error).toContain('Tap Play');
  bridgeReady();
  await settle();
  expect(calls).toHaveLength(0);
  player().togglePlay();
  await settle();
  expect(player().status).toBe('playing');
});

it.each(['pause', 'unplug', 'after end', 'unplug after end'])('honors %s while awaiting suggestions', async (action) => {
  await play('last-' + action);
  let finish!: () => void;
  radio.mockImplementationOnce(() => new Promise((resolve) => {
    finish = () => resolve({ candidates: [{ track: song('new'), isVideo: false }], seedIsVideo: false });
  }));
  usePlayer.setState({ autoplay: true });
  if (action.endsWith('end')) notify('ended');
  else player().next();
  await vi.waitFor(() => expect(finish).toBeDefined());
  if (action.startsWith('unplug')) {
    route++;
    if (action === 'unplug') notify('pause');
  } else player().togglePlay();
  finish();
  await settle();
  if (action === 'unplug after end') expect(calls.at(-1)?.route).toBe(7);
  else expect(calls).toHaveLength(1);
  expect(player().status).toBe('paused');
});

it.each(['page', 'native', 'late event'])('keeps the next song stopped even on failure for a %s sleep signal', async (source) => {
  await play('a', 'b', 'c');
  offline.add('b');
  if (source === 'page') sleepAfterThisSong();
  notify('ended', { sleepAfterTrack: source === 'native', sleepEndsAt: source === 'late event' ? Date.now() - 1 : undefined });
  await vi.advanceTimersByTimeAsync(3000);
  expect(calls.map(({ id, autoplay }) => [id, autoplay])).toEqual([['a', true], ['b', false]]);
  expect(player().status).not.toBe('playing');
});

it('stops automatic advancement when Swift reports a client refusal without an HTTP status', async () => {
  await play('a', 'rejected', 'c');
  notify('ended');
  await vi.advanceTimersByTimeAsync(3000);
  expect(calls.map(({ id }) => id)).toEqual(['a', 'rejected']);
  expect(player()).toMatchObject({ status: 'error', error: 'Declined in this app.' });
});

it('tries each failing entry at most once per repeat-all cycle and allows manual retry', async () => {
  await play('a', 'b');
  usePlayer.setState({ repeat: 'all' });
  offline.add('a');
  offline.add('b');
  notify('ended');
  await vi.advanceTimersByTimeAsync(10000);
  expect(calls.map(({ id }) => id)).toEqual(['a', 'b', 'a']);
  expect(player().status).toBe('error');
  offline.clear();
  player().togglePlay();
  await settle();
  expect(player().status).toBe('playing');
});

it.each(['sleep', 'unplug'])('respects %s during a delayed skip after failure', async (cause) => {
  await play('a', 'b', 'c');
  offline.add('b');
  notify('ended');
  await settle();
  expect(player().status).toBe('error');
  if (cause === 'sleep') pauseForSleep();
  else route++;
  await vi.advanceTimersByTimeAsync(3000);
  expect(player().status).not.toBe('playing');
  if (cause === 'sleep') expect(calls).toHaveLength(2);
  else expect(calls.at(-1)).toMatchObject({ id: 'c', route: 7 });
});

it.each(['off', 'one'] as const)('keeps the original route across a late end event with repeat %s', async (repeat) => {
  await play('last', 'next');
  usePlayer.setState({ repeat });
  route++;
  notify('ended', { routeRevision: 7 });
  await settle();
  expect(player().status).toBe('paused');
  if (repeat === 'off') expect(calls.at(-1)).toMatchObject({ id: 'next', route: 7 });
  else expect(calls).toHaveLength(1);
});

it('preserves a seek made during a failed URL request for the next manual retry', async () => {
  await play('outgoing');
  let finish!: () => void;
  resolveUrl = new Promise((resolve) => { finish = resolve; });
  offline.add('long');
  select('long');
  await settle();
  player().seek(1242);
  finish();
  await settle();
  expect(player().status).toBe('error');
  expect(getPlayhead()?.sec).toBe(1242);
  offline.clear();
  player().togglePlay();
  await settle();
  expect(calls.at(-1)).toMatchObject({ id: 'long', position: 1242 });
});

it('repeats on the same route without loading another URL', async () => {
  await play('repeat');
  usePlayer.setState({ repeat: 'one' });
  notify('ended', { routeRevision: route });
  await settle();
  expect(player().status).toBe('playing');
  expect(getPlayhead()?.paused).toBe(false);
  expect(calls).toHaveLength(1);
});

it('cancels a pending skip at a page boundary when Previous restarts the current song', async () => {
  let finish!: () => void;
  const page = new Promise<{ data: Track[]; next: null }>((resolve) => {
    finish = () => resolve({ data: [song('101')], next: null });
  });
  player().playTracks([song('100')], 0, { type: 'playlist', title: 'Long' }, () => page);
  await settle();
  player().seek(45);
  player().next();
  player().previous();
  finish();
  await settle();
  expect(player().queue.map((item) => item.track.videoId)).toEqual(['100', '101']);
  expect(player().index).toBe(0);
  expect(getPlayhead()?.sec).toBe(0);
  expect(calls).toHaveLength(1);
});

it('does not wrap a partial playlist on network failure with repeat all enabled', async () => {
  let fail!: () => void;
  const page = new Promise<never>((_, reject) => { fail = () => reject(new Error('offline')); });
  usePlayer.setState({ repeat: 'all' });
  player().playTracks([song('99'), song('100')], 1, { type: 'playlist', title: 'Long' }, () => page);
  await settle();
  notify('ended');
  fail();
  await settle();
  expect(player().status).toBe('paused');
  expect(player().index).toBe(1);
  expect(calls).toHaveLength(1);
});

it('waits for the listener before reloading a denied continuation at the natural end', async () => {
  const nextPage = vi.fn().mockRejectedValueOnce(new Error('HTTP 429'))
    .mockResolvedValueOnce({ data: [song('101')], next: null });
  usePlayer.setState({ repeat: 'all' });
  player().playTracks([song('99'), song('100')], 1, { type: 'playlist', title: 'Long' }, nextPage);
  await settle();
  notify('ended');
  await settle();
  expect(nextPage).toHaveBeenCalledOnce();
  expect(player().status).toBe('paused');
  expect(player().index).toBe(1);
  const page = player().playlistPage;
  expect(page?.status).toBe('error');
  if (page?.status === 'error') page.retry();
  await settle();
  expect(nextPage).toHaveBeenCalledTimes(2);
  expect(player().queue.at(-1)?.track.videoId).toBe('101');
});

it('does not apply a delayed Next to a new station started from the same song', async () => {
  let finish!: () => void;
  const page = new Promise<{ data: Track[]; next: null }>((resolve) => {
    finish = () => resolve({ data: [song('101')], next: null });
  });
  player().playTracks([song('100')], 0, { type: 'playlist', title: 'Long' }, () => page);
  await settle();
  player().next();
  radio.mockResolvedValueOnce({ candidates: [{ track: song('radio'), isVideo: false }], seedIsVideo: false });
  await player().startRadio(song('100'));
  finish();
  await settle();
  expect(player().queue.map((item) => item.track.videoId)).toEqual(['100', 'radio']);
  expect(player().index).toBe(0);
  expect(calls).toHaveLength(1);
});

it.each(['offline', 'no playable rows'])('retains manual retry after the last URL fails and the continuation has %s', async (result) => {
  let finish!: () => void;
  const page = new Promise<{ data: Track[]; next: null }>((resolve, reject) => {
    finish = () => result === 'offline' ? reject(new Error('page unavailable')) : resolve({ data: [], next: null });
  });
  player().playTracks([song('99'), song('100')], 0, { type: 'playlist', title: 'Long' }, () => page);
  await settle();
  offline.add('100');
  notify('ended');
  await vi.advanceTimersByTimeAsync(1600);
  expect(player().status).toBe('error');
  finish();
  await settle();
  expect(player().status).toBe('error');
  expect(player().error).toBe('offline');
  offline.clear();
  player().togglePlay();
  await settle();
  expect(player().status).toBe('playing');
  expect(calls.map(({ id }) => id)).toEqual(['99', '100', '100']);
});
