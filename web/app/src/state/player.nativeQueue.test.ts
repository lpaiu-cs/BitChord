// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import type { NativeAudio } from '@/playback/youtube/nativeAudio';
import type { NativeEntry } from '@/playback/youtube/nativeQueue';

const { guest, account, radio, audioVersion } = vi.hoisted(() => ({
  guest: vi.fn(), account: vi.fn(), radio: vi.fn(), audioVersion: vi.fn(),
}));
vi.mock('@/config', () => ({ config: { ios: true, standalone: true } }));
vi.mock('@/extension/useExtension', () => ({ extensionQueryKey: ['extension', 'detect'] }));
vi.mock('@/extension/useYtAuth', () => ({ confirmedYtIdentity: () => 'profile', ytAuthSnapshot: () => ({ signedIn: true, active: { id: 'channel', profileId: 'account' } }) }));
vi.mock('@/data/music/api', () => ({ fetchRadio: radio, fetchAudioVersion: audioVersion }));
vi.mock('@/playback/youtube/videoDeck', () => ({ followVideo() {} }));
vi.mock('@/playback/youtube/innertube', () => ({ getInnertube: guest, getSignedInnertube: account }));
vi.mock('@/playback/youtube/botguard', () => ({ botguard: {} }));
vi.mock('youtubei.js/web', () => ({ Utils: {}, YT: {} }));
vi.mock('shaka-player/dist/shaka-player.compiled', () => ({ default: { util: { Error: class extends Error {} } } }));

// Keep the real store, engine and event adapter. Only the iOS messages and
// network are fake. No extension-ready signal is needed for native playback.
type Bridge = ConstructorParameters<typeof NativeAudio>[1];
type Listener = Parameters<Bridge['onAudio']>[0];
const listeners = new Set<Listener>();
const commands: Record<string, unknown>[] = [];
const detachedAudio = vi.fn();
const bridge: Bridge = {
  nativeQueue: true, detachedAudio,
  audioRouteRevision: async () => 7,
  async audio(command) { commands.push(command); },
  onAudio(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
const calls = (action: string) => commands.filter((c) => c.action === action);
const rows = () => calls('queue').at(-1)!.entries as NativeEntry[];
let state: typeof import('./player');
const player = () => state.usePlayer.getState();
const first = 'abcdefghijk';
const second = 'ABCDEFGHIJK';
const third = '12345678901';
const song = (id: string): Track => ({
  videoId: id, title: '한글 ' + id, artists: [{ name: '아이유', id: null }], durationSec: 2484,
  album: null, thumbnail: null, explicit: false, plays: null, index: null,
});

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  localStorage.clear();
  vi.stubGlobal('bitchordIOS', bridge);
  commands.length = 0;
  listeners.clear();
  radio.mockResolvedValue({ candidates: [], seedIsVideo: false });
  state = await import('./player');
  await import('@/playback/youtube/engine');
  state.usePlayer.setState({ autoplay: false, repeat: 'off', shuffle: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
  expect(guest).not.toHaveBeenCalled();
  expect(account).not.toHaveBeenCalled();
});

function notify(event: Parameters<Listener>[0]['event'], details: object = {}) {
  for (const send of listeners) send({
    id: String(calls('load').at(-1)?.id ?? 'live'), event, videoId: first, position: 0, duration: 2484,
    sequence: 0, revision: 0, paused: false, client: 'VISIONOS', signed: false, format: 'HLS AAC', ...details,
  });
}

async function start(...ids: string[]) {
  player().playTracks(ids.map(song), 0, { type: 'album', title: 'Album' });
  await vi.waitFor(() => expect(calls('queue')).toHaveLength(1));
}

async function play(...ids: string[]) {
  await start(...ids);
  notify('ready');
  notify('playing');
  await vi.waitFor(() => expect(player().nowPlaying?.format).toBe('HLS AAC direct'));
}

it('loads by ID and sends the ordered queue before readiness, including subsequent edits and rapid skips', async () => {
  await start(first, second);
  expect(commands.map((c) => c.action)).toEqual(['load', 'queue']);
  expect(commands[0]).toMatchObject({
    videoId: first, sequence: 0, routeRevision: 7, signed: false, hasAccount: true, channelId: 'channel', playbackProfile: 'account', historyProfile: 'profile',
    title: song(first).title, artist: '아이유', autoplay: true, entryId: rows()[0]!.entryId,
  });
  expect(commands[0]).not.toHaveProperty('url');
  expect(commands[1]).toMatchObject({ id: commands[0]!.id, sequence: 0, repeat: 'off', autoplay: false, allowRadio: false });
  notify('ready');
  notify('playing');
  await vi.waitFor(() => expect(player().status).toBe('playing'));
  player().playNext([song(third), song(first)]);
  expect(rows().map((row) => row.videoId)).toEqual([first, third, first, second]);
  expect(new Set(rows().map((row) => row.entryId)).size).toBe(4);
  player().move(rows()[1]!.entryId, { offset: 1 });
  expect(rows().map((row) => row.videoId)).toEqual([first, first, third, second]);
  player().removeAt(2);
  expect(rows().map((row) => row.videoId)).toEqual([first, first, second]);
  player().toggleShuffle();
  expect(rows().map((row) => row.entryId)).toEqual(player().queue.map((row) => row.entryId));
  state.usePlayer.setState({ autoplay: true });
  expect(calls('queue').at(-1)).toMatchObject({ allowRadio: true });
  player().cycleRepeat();
  expect(calls('queue').at(-1)).toMatchObject({ repeat: player().repeat, allowRadio: false });
  player().next();
  player().next();
  player().previous();
  expect(commands.slice(-3)).toEqual(['next', 'next', 'previous'].map((action) => ({ action, id: commands[0]!.id })));
  expect(calls('load')).toHaveLength(1);
});

it('follows the exact native instance once and accepts a newer clock even if a pause or transition was lost', async () => {
  await play(first, first, second);
  const done = vi.fn();
  const unsubscribe = state.onTrackEnded(done);
  const original = rows();
  player().togglePlay();
  expect(calls('pause').at(-1)).toMatchObject({ revision: 1, sequence: 0 });
  const transition = { ...original[1], sequence: 1, reason: 'ended' };
  notify('transition', transition);
  notify('ready', transition);
  notify('playing', transition);
  notify('transition', transition);
  notify('pause', { paused: true, revision: 1 });
  notify('error', { terminal: true, status: 403 });
  expect(player()).toMatchObject({ index: 1, status: 'playing', error: null });
  expect(done).toHaveBeenCalledOnce();
  const appended = { ...original[0]!, entryId: 'radio', videoId: third, title: '추천곡' };
  notify('playing', { ...appended, sequence: 3, appended: [appended], dropped: [original[1]!.entryId] });
  expect(player()).toMatchObject({ index: 2, status: 'playing', nowPlaying: { videoId: third, title: '추천곡' } });
  expect(rows().map((row) => row.videoId)).toEqual([first, second, third]);
  expect(calls('queue').at(-1)).toMatchObject({ entryId: 'radio', sequence: 3 });
  expect(calls('load')).toHaveLength(1);
  unsubscribe();
});

it('accepts a lock-screen skip before the first track resolves', async () => {
  await start(first, second);
  const next = { ...rows()[1], sequence: 1, reason: 'next' };
  notify('transition', next);
  notify('playing', next);
  await Promise.resolve();
  expect(player()).toMatchObject({ index: 1, status: 'playing', nowPlaying: { videoId: second } });
  expect(calls('load')).toHaveLength(1);
  expect(calls('stop')).toHaveLength(0);
});

it('reattaches the native queue and completed tracks after WebKit restart without a load or seek', async () => {
  const entries = [first, second, first].map((videoId, i) => ({
    entryId: 'id' + i, videoId, title: song(videoId).title, artist: '아이유', duration: 2484, tier: 'context' as const,
  }));
  const live = {
    ...entries[2], id: 'live', position: 481, sequence: 2, revision: 1, paused: false,
    entries, historyProfile: 'profile', playedEntryIds: ['id0', 'id1'], repeat: 'all', autoplay: true, signed: false, client: 'VISIONOS',
  };
  detachedAudio.mockResolvedValue(live);
  const heard: string[] = [];
  await state.reconnectIosAudio(({ completed, historyProfile }) => {
    expect(historyProfile).toBe('profile');
    heard.push(...completed.map((t) => t.videoId));
  });
  expect(heard).toEqual([first, second]);
  expect(commands).toEqual([{ action: 'attach', id: 'live', sequence: 2 }]);
  notify('playing', live);
  expect(player()).toMatchObject({ index: 2, status: 'playing', repeat: 'all', autoplay: true });
  expect(state.getShownPlayhead()?.sec).toBeCloseTo(481, 0);
  expect(calls('load')).toHaveLength(0);
});

it('does not let a delayed reattachment replace a new selection', async () => {
  let finish!: () => void;
  detachedAudio.mockImplementation(() => new Promise((resolve) => {
    finish = () => resolve({ id: 'old', entryId: 'old', videoId: second });
  }));
  const reconnect = state.reconnectIosAudio();
  await play(first);
  finish();
  await reconnect;
  expect(calls('attach')).toHaveLength(0);
  expect(player().nowPlaying?.videoId).toBe(first);
});

it('requires an explicit signed retry after verification and never falls back after HTTP denial', async () => {
  await start(first, second);
  notify('error', { terminal: true, verification: true, unsupportedFormat: true, message: 'Verification required.' });
  await vi.waitFor(() => expect(player().error).toBe('Verification required.'));
  expect(calls('load')).toHaveLength(1);
  player().togglePlay();
  await vi.waitFor(() => expect(calls('load')).toHaveLength(2));
  expect(calls('load').at(-1)).toMatchObject({ videoId: first, signed: true, channelId: 'channel' });
  notify('error', { terminal: true, status: 403, unsupportedFormat: true });
  await vi.waitFor(() => expect(player().error).toContain('HTTP 403'));
  expect(calls('load')).toHaveLength(2);
});

it.each([true, false])('reflects an explicit native retry in the same slot with ready=%s', async (ready) => {
  await play(first, second);
  notify('error', { position: 30, terminal: true, paused: true, message: 'Timed out' });
  expect(player()).toMatchObject({ status: 'error', error: 'Timed out' });
  if (ready) notify('ready', { position: 30 });
  notify('playing', { position: 30 });
  expect(player()).toMatchObject({ status: 'playing', error: null });
  expect(state.getShownPlayhead()?.sec).toBeCloseTo(30, 0);
  expect(calls('load')).toHaveLength(1);
});

it('applies a same-song native radio update exactly once without interrupting the clock', async () => {
  state.usePlayer.setState({ autoplay: true });
  await play(first);
  const current = rows()[0]!;
  const extra = { ...current, tier: 'autoplay', videoId: second, entryId: 'radio', title: '추천곡' };
  const update = { ...current, appended: [extra], paused: true };
  notify('transition', update);
  notify('transition', update);
  expect(player()).toMatchObject({ status: 'playing', index: 0 });
  expect(rows().map((row) => row.entryId)).toEqual([current.entryId, extra.entryId]);
  expect(calls('queue')).toHaveLength(2);
  expect(calls('load')).toHaveLength(1);
});

it('keeps unavailable catalogue placeholders and original artist IDs across reattachment', async () => {
  const source = { type: 'album' as const, title: 'Album' };
  const original = [first, 'unknown', second].map((id, i) => ({
    entryId: 'id' + i, tier: 'context' as const, source,
    track: { ...song(id), artists: [{ name: '아이유', id: 'artist' }], ...(i === 1 && { unavailable: 'missing' as const }) },
  }));
  state.restoreQueue(original, 0, null);
  const entries = [original[0]!, original[2]!].map((e) => ({
    entryId: e.entryId, videoId: e.track.videoId, title: e.track.title, duration: 2484, tier: 'context',
  }));
  detachedAudio.mockResolvedValue({
    ...entries[1], id: 'live', position: 20, sequence: 1, revision: 0, paused: true,
    entries, signed: false, client: 'VISIONOS',
  });
  await state.reconnectIosAudio();
  expect(player()).toMatchObject({ index: 2, status: 'paused', queue: original });
  player().playNext([song(third)]);
  expect(rows().map((row) => row.videoId)).toEqual([first, second, third]);
});

it('replays a queue edit sent while the bridge was still delivering Next', async () => {
  await play(first, second);
  const next = { ...rows()[1], sequence: 1, reason: 'next' };
  player().next();
  player().addToQueue([song(third)]);
  const edited = rows();
  expect(calls('queue').at(-1)).toMatchObject({ sequence: 0 });
  notify('transition', next);
  expect(calls('queue').at(-1)).toMatchObject({ sequence: 1, entryId: next.entryId, entries: edited });
  expect(calls('load')).toHaveLength(1);
});

it('reserves a pending playlist boundary for the page and releases it when all tracks arrive', async () => {
  let finish!: () => void;
  state.usePlayer.setState({ autoplay: true });
  player().playTracks([song(first)], 0, { type: 'playlist', title: 'Playlist' }, () => new Promise((resolve) => {
    finish = () => resolve({ data: [song(second)], next: null });
  }));
  await vi.waitFor(() => expect(calls('queue').at(-1)).toMatchObject({ hasContinuation: true, allowRadio: false }));
  finish();
  await vi.waitFor(() => expect(calls('queue').at(-1)).toMatchObject({ hasContinuation: false, allowRadio: true }));
  expect(rows().map((row) => row.videoId)).toEqual([first, second]);
});

it('does not invoke compatibility decoding for verification or HTTP denial on a native successor', async () => {
  await play(first, second, third);
  for (const sequence of [1, 2]) {
    const next = { ...rows()[sequence], sequence, reason: 'next' };
    notify('transition', next);
    const error = sequence === 1 ? { verification: true, message: 'Verification required.' } : { status: 403 };
    notify('error', { ...next, ...error, unsupportedFormat: true, terminal: true, paused: false });
    expect(player().status).toBe('error');
    expect(player().error).toContain(sequence === 1 ? 'Verification required' : 'HTTP 403');
    expect(calls('load')).toHaveLength(1);
  }
});

async function pendingMusicOnly() {
  let finish!: (track: Track) => void;
  audioVersion.mockImplementation(async (videoId: string) => {
    if (videoId === second) return new Promise<Track>((resolve) => { finish = resolve; });
    return null;
  });
  state.usePlayer.setState({ preferMusicOnly: true });
  await play(first, second);
  await vi.waitFor(() => expect(finish).toBeDefined());
  expect(calls('queue').at(-1)).toMatchObject({ musicOnly: true });
  return async () => {
    finish(song(third));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
}

it('waits for the catalogue cut on a Music Only Next tap and loads it once', async () => {
  const finish = await pendingMusicOnly();
  const target = rows()[1]!;
  player().next();
  expect(calls('next')).toHaveLength(0);
  expect(calls('load')).toHaveLength(1);
  await finish();
  await vi.waitFor(() => expect(calls('load').at(-1)).toMatchObject({ videoId: third, entryId: target.entryId }));
  expect(calls('load')).toHaveLength(2);
  expect(audioVersion.mock.calls.filter(([id]) => id === second)).toHaveLength(1);
  notify('ready', { videoId: third });
  notify('playing', { videoId: third });
  expect(rows()[1]).toMatchObject({ entryId: target.entryId, videoId: third });
  expect(player().nowPlaying?.videoId).toBe(third);
});

it.each(['next', 'ended'])('keeps a native %s selection and future edits aligned when a Music Only lookup finishes late', async (reason) => {
  const finish = await pendingMusicOnly();
  const target = { ...rows()[1]!, sequence: 1, reason };
  notify('transition', target);
  notify('playing', target);
  await finish();
  expect(player().nowPlaying?.videoId).toBe(second);
  expect(player().queue[player().index]?.track.videoId).toBe(second);
  player().playNext([song(first)]);
  expect(calls('queue').at(-1)).toMatchObject({ sequence: 1, entryId: target.entryId });
  expect(rows().map((item) => item.videoId)).toEqual([first, second, first]);
  expect(calls('load')).toHaveLength(1);
});

it('prepares an inserted Music Only duplicate and keeps native skipping once both cuts are ready', async () => {
  const finish = await pendingMusicOnly();
  player().playNext([song(second)]);
  await finish();
  await vi.waitFor(() => expect(rows().map((row) => row.videoId)).toEqual([first, third, third]));
  expect(rows()[1]!.entryId).not.toBe(rows()[2]!.entryId);
  expect(audioVersion.mock.calls.filter(([id]) => id === second)).toHaveLength(1);
  player().next();
  expect(calls('next')).toHaveLength(1);
  expect(calls('load')).toHaveLength(1);
});

it('follows the Music Only occurrence when a preceding row is removed during Next', async () => {
  const finish = await pendingMusicOnly();
  const target = rows()[1]!;
  player().next();
  player().removeAt(0);
  await finish();
  await vi.waitFor(() => expect(calls('load').at(-1)).toMatchObject({ videoId: third, entryId: target.entryId }));
  expect(rows().map((row) => row.videoId)).toEqual([third]);
  expect(player().index).toBe(0);
});

it('keeps the original occurrence when a native transition crosses a completed Music Only edit', async () => {
  const finish = await pendingMusicOnly();
  const before = { ...rows()[1]!, sequence: 1, reason: 'ended' };
  await finish();
  expect(rows()[1]!.videoId).toBe(third);
  notify('transition', before);
  notify('playing', before);
  expect(player().queue[1]).toMatchObject({ source: { type: 'album' }, track: { videoId: second } });
  expect(player().nowPlaying?.videoId).toBe(second);
  expect(rows()[1]!.videoId).toBe(second);
});

it('uses Music Only for a previous item that was never prepared', async () => {
  state.usePlayer.setState({ preferMusicOnly: true });
  audioVersion.mockImplementation(async (videoId: string) => videoId === second ? song(third) : null);
  player().playTracks([song(second), song(first)], 1, { type: 'album', title: 'Album' });
  await vi.waitFor(() => expect(calls('load')).toHaveLength(1));
  notify('playing');
  await vi.waitFor(() => expect(player().status).toBe('playing'));
  player().previous();
  await vi.waitFor(() => expect(calls('load').at(-1)).toMatchObject({ videoId: third }));
  expect(rows().map((row) => row.videoId)).toEqual([third, first]);
});
