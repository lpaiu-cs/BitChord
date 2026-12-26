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
vi.mock('@/extension/useYtAuth', () => ({ ytAuthQueryKey: ['yt', 'auth'], confirmedYtIdentity: () => 'profile', ytAuthSnapshot: () => ({ signedIn: true, active: { id: 'channel', profileId: 'account' } }) }));
vi.mock('@/data/music/api', () => ({ fetchRadio: radio, fetchAudioVersion: audioVersion }));
vi.mock('@/playback/youtube/videoDeck', () => ({ followVideo() {} }));
vi.mock('@/playback/youtube/innertube', () => ({ getInnertube: guest, getSignedInnertube: account }));
vi.mock('@/playback/youtube/botguard', () => ({ botguard: {} }));
vi.mock('youtubei.js/web', () => ({ Utils: {}, YT: {}, Constants: { CLIENTS: { YTMUSIC: { VERSION: '1.0' } } } }));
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

it('pairs the live iOS history row with a report that starts after native loading resolves', async () => {
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { queryClient } = await import('@/lib/queryClient');
  const { useIosPlaybackSync } = await import('@/iosPlaybackSync');
  const { startHistoryReporting } = await import('@/playback/historyReporting');
  const call = vi.fn(async () => ({ status: 204, body: '', bodyEncoding: 'text' }));
  queryClient.setQueryData(['extension', 'detect'], { info: { capabilities: ['yt.stats'] }, bridge: { call } });
  const execute = vi.fn(async () => ({ data: { playbackTracking: {
    videostatsPlaybackUrl: { baseUrl: 'https://s.youtube.com/api/stats/playback' },
  } } }));
  account.mockResolvedValue({ session: { player: { signature_timestamp: 1 }, context: { client: {} } }, actions: { execute } });
  const saved = () => JSON.parse(localStorage.getItem('bitchord:ios:history:profile') ?? '{}').listening?.[first];
  await start(first, first);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  vi.useFakeTimers();
  const stop = startHistoryReporting();
  try {
    act(() => root.render(createElement(() => (useIosPlaybackSync(), null))));
    notify('ready');
    notify('playing');
    expect(state.getShownPlayhead()).toBeNull();
    expect(saved()).toMatchObject({ count: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.getShownPlayhead()?.paused).toBe(false);
    const advance = async (position: number) => {
      notify('time', { position });
      await vi.advanceTimersByTimeAsync(5000);
    };
    await advance(5);
    expect(execute).not.toHaveBeenCalled();
    await advance(10);
    expect(call).toHaveBeenCalledOnce();
    expect(saved()).toMatchObject({ count: 1, shareState: 'sent' });
    const playId = state.currentPlayId();
    notify('pause', { paused: true, position: 11 });
    notify('playing', { position: 11 });
    expect(state.currentPlayId()).toBe(playId);
    expect(saved().count).toBe(1);
    const replay = { ...rows()[0], sequence: 1, reason: 'repeat' };
    notify('transition', replay);
    notify('playing', replay);
    expect(state.currentPlayId()).not.toBe(playId);
    expect(saved().count).toBe(1);
    expect(saved().shareState).toBeUndefined();
    const { recordShareState } = await import('@/data/music/deviceHistory');
    recordShareState('profile', first, 'failed', playId);
    expect(saved().shareState).toBeUndefined();
    for (const position of [5, 10]) {
      notify('time', { ...replay, position });
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(call).toHaveBeenCalledTimes(2);
    expect(saved()).toMatchObject({ count: 1, shareState: 'sent' });
    const next = { ...rows()[1], sequence: 2, reason: 'next' };
    notify('transition', next);
    notify('playing', next);
    expect(saved().count).toBe(2);
    expect(saved().shareState).toBeUndefined();
  } finally {
    stop();
    act(() => root.unmount());
    vi.useRealTimers();
    account.mockClear();
  }
});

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
  expect(commands.slice(-3)).toEqual(['next', 'next', 'previous'].map((action) => ({
    action, id: commands[0]!.id, routeRevision: 7,
  })));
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
  expect(commands).toMatchObject([
    { action: 'attach', id: 'live', sequence: 2 },
    { action: 'queue', id: 'live', sequence: 2, entryId: 'id2', entries },
  ]);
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
  const [a, b] = rows();
  const next = { ...b, sequence: 1, reason: 'next', priorUserIds: [] };
  player().next();
  player().addToQueue([song(third)]);
  const pending = rows()[1];
  expect(calls('queue').at(-1)).toMatchObject({ sequence: 0, entries: [a, pending, b] });
  notify('transition', next);
  expect(calls('queue').at(-1)).toMatchObject({ sequence: 1, entryId: next.entryId, entries: [a, b, pending] });
  expect(calls('load')).toHaveLength(1);
});

it.each(['remove', 'drag', 'shuffle'] as const)('keeps the unplayed album tail after %s during Next', async (edit) => {
  await play(first, second, third);
  const [a, b, c] = rows();
  player().next();
  if (edit === 'remove') player().removeAt(1);
  else if (edit === 'drag') player().move(b!.entryId, { offset: 1 });
  else player().toggleShuffle();
  expect(rows()[1]).toEqual(c);
  const live = { ...b, previousEntryId: a!.entryId, sequence: 1, reason: 'next' };
  notify('transition', live);
  notify('playing', live);
  expect(player()).toMatchObject({ index: 1, status: 'playing', nowPlaying: { videoId: second } });
  expect(rows()).toEqual([a, b, c]);
  expect(calls('load')).toHaveLength(1);
});

it('inserts a removed live entry after the last native selection even if an earlier transition was missed', async () => {
  await play(first, second, third, first);
  const [a, b, c, d] = rows();
  player().next();
  player().next();
  player().removeAt(2);
  notify('playing', { ...c, previousEntryId: b!.entryId, sequence: 2, reason: 'next' });
  expect(rows()).toEqual([a, b, c, d]);
  expect(player().index).toBe(2);
});

it('does not replay a consumed manual row after missing several playing events', async () => {
  await play(first, second, third);
  player().playNext([song(first)]);
  const [a, user, b, c] = rows();
  notify('playing', {
    ...c, sequence: 3, reason: 'ended', previousEntryId: b!.entryId, priorUserIds: [], dropped: [user!.entryId],
  });
  expect(rows()).toEqual([a, b, c]);
  expect(player().index).toBe(2);
});

it.each(['autoplay off', 'repeat all'])('discards a late radio response across a transition with %s', async (setting) => {
  state.usePlayer.setState({ autoplay: true });
  await play(first, second);
  const [a, b] = rows();
  const appended = [{ ...b, entryId: 'radio', videoId: third, tier: 'autoplay' }];
  if (setting === 'autoplay off') player().setAutoplay(false);
  else player().cycleRepeat();
  notify('transition', { ...a, appended });
  notify('transition', { ...b, sequence: 1, reason: 'next', previousEntryId: a!.entryId, appended });
  expect(rows()).toEqual([a, b]);
  expect(player().queue.map((row) => row.track.videoId)).toEqual([first, second]);
});

it.each(['web', 'lock screen'])('cancels a pending page skip when Previous restarts from the %s', async (origin) => {
  let finish!: () => void;
  player().playTracks([song(first)], 0, { type: 'playlist', title: 'Playlist' }, () => new Promise((resolve) => {
    finish = () => resolve({ data: [song(second)], next: null });
  }));
  await vi.waitFor(() => expect(calls('queue').at(-1)).toMatchObject({ hasContinuation: true }));
  notify('playing', { position: 45 });
  await vi.waitFor(() => expect(player().nowPlaying?.format).toBe('HLS AAC direct'));
  player().next();
  notify('next', { position: 45 });
  if (origin === 'web') player().previous();
  else notify('restart');
  notify('seeked', { position: 0 });
  finish();
  await vi.waitFor(() => expect(calls('queue').at(-1)).toMatchObject({ hasContinuation: false }));
  expect(rows().map((row) => row.videoId)).toEqual([first, second]);
  expect(player().index).toBe(0);
  expect(calls('load')).toHaveLength(1);
});

it('uses the original output for a remote Next delivered after the next page and a route change', async () => {
  await play(first, second);
  notify('next', { routeRevision: 6 });
  await vi.waitFor(() => expect(calls('load')).toHaveLength(2));
  expect(calls('load').at(-1)).toMatchObject({ videoId: second, routeRevision: 6 });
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

it('starts the original after a short Music Only wait and keeps a late match for a later tap', async () => {
  state.usePlayer.setState({ preferMusicOnly: true });
  let finish!: (track: Track) => void;
  audioVersion.mockImplementation(() => new Promise<Track>((resolve) => { finish = resolve; }));
  vi.useFakeTimers();
  try {
    player().playTrack(song(first), { type: 'home', title: 'On Repeat' });
    await vi.advanceTimersByTimeAsync(2_499);
    expect(calls('load')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2);
    await vi.waitFor(() => expect(calls('load')).toHaveLength(1));
    expect(calls('load')[0]).toMatchObject({ videoId: first });
    notify('ready');
    notify('playing');
    finish(song(third));
    await vi.advanceTimersByTimeAsync(100);
    expect(player().nowPlaying?.videoId).toBe(first);
    expect(rows()[0]?.videoId).toBe(first);
    expect(calls('load')).toHaveLength(1);
    player().playTrack(song(first), { type: 'home', title: 'On Repeat' });
    await vi.waitFor(() => expect(calls('load')).toHaveLength(2));
    expect(calls('load')[1]).toMatchObject({ videoId: third });
    expect(audioVersion).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('evaluates the new Music Only neighbour on the second of two immediate Next taps', async () => {
  const cut = 'zyxwvutsrqp';
  state.usePlayer.setState({ preferMusicOnly: true });
  audioVersion.mockImplementation(async (id: string) => id === third ? song(cut) : null);
  await play(first, second, third);
  const [a, b, c] = rows();
  player().next();
  player().next();
  expect(calls('next')).toHaveLength(1);
  notify('transition', { ...b, previousEntryId: a!.entryId, sequence: 1, reason: 'next' });
  await vi.waitFor(() => expect(calls('load').at(-1)).toMatchObject({
    entryId: c!.entryId, videoId: cut, routeRevision: 7,
  }));
  expect(rows().map((row) => row.videoId)).toEqual([first, second, cut]);
  expect(calls('load').map((load) => load.videoId)).toEqual([first, cut]);
});

it.each(['pause', 'route change', 'rejection'])('cancels pending Music Only skips on %s', async (reason) => {
  state.usePlayer.setState({ preferMusicOnly: true });
  audioVersion.mockResolvedValue(null);
  await play(first, second, third);
  const [a, b] = rows();
  player().next();
  player().next();
  if (reason === 'pause') player().togglePlay();
  if (reason === 'rejection') {
    notify('restart');
    player().next();
    expect(calls('next')).toHaveLength(2);
  }
  notify('transition', {
    ...b, sequence: 1, reason: 'next', previousEntryId: a!.entryId, routeRevision: reason === 'route change' ? 8 : 7,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(player().index).toBe(1);
  expect(calls('load')).toHaveLength(1);
  expect(audioVersion).not.toHaveBeenCalledWith(third);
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

it.each(['addToQueue', 'playNext'] as const)('keeps %s across Next through to the following song', async (action) => {
  await play(first, second);
  const next = { ...rows()[1], sequence: 1, reason: 'next', priorUserIds: [] };
  player().next();
  player()[action]([song(third)]);
  const pending = rows()[1]!;
  notify('transition', next);
  notify('ready', next);
  notify('playing', next);
  expect(player().nowPlaying?.videoId).toBe(second);
  expect(player().queue.map((row) => row.track.videoId)).toEqual([first, second, third]);
  expect(rows().map((row) => row.videoId)).toEqual([first, second, third]);
  expect(rows()[2]).toEqual(pending);
  player().next();
  notify('playing', { ...pending, sequence: 2, reason: 'next' });
  expect(player().nowPlaying?.videoId).toBe(third);
  expect(calls('load')).toHaveLength(1);
});

it.each(['transition', 'ready'] as const)('rebases only the new manual rows on %s after two rapid skips', async (event) => {
  await play(first, second);
  player().playNext([song(third)]);
  const [a, skipped, b] = rows();
  player().next();
  player().next();
  player().playNext([song(third), song(first)]);
  const added = rows().slice(1, 3);
  const next = { ...b, sequence: 2, reason: 'next', priorUserIds: [skipped!.entryId] };
  notify(event, next);
  expect(rows()).toEqual([a, skipped, b, ...added]);
  notify('transition', { ...skipped, sequence: 1, reason: 'next' });
  notify('playing', { ...next, dropped: [skipped!.entryId] });
  expect(rows()).toEqual([a, b, ...added]);
  expect(player().queue.map((row) => row.entryId)).toEqual(rows().map((row) => row.entryId));
  expect(player().index).toBe(1);
});

it('keeps edits when only the playing event arrives and drops the outgoing user song', async () => {
  await play(first, second);
  player().addToQueue([song(third)]);
  const [a, user, b] = rows();
  notify('playing', { ...user, sequence: 1, reason: 'next' });
  player().playNext([song(first)]);
  const added = rows()[2];
  notify('playing', { ...b, sequence: 2, reason: 'ended', priorUserIds: [], dropped: [user!.entryId] });
  expect(rows()).toEqual([a, b, added]);
  expect(player().index).toBe(1);
});

it('moves late additions to the front of a new repeat-all cycle', async () => {
  state.usePlayer.setState({ repeat: 'all' });
  await play(first, second);
  const [a, b] = rows();
  notify('playing', { ...b, sequence: 1, reason: 'ended' });
  player().next();
  player().addToQueue([song(third)]);
  const pending = rows()[2]!;
  const wrap = { ...a, sequence: 2, reason: 'next', priorUserIds: [], dropped: [] };
  notify('transition', wrap);
  notify('playing', wrap);
  expect(rows()).toEqual([a, pending, b]);
  expect(player().index).toBe(0);
});

it('resumes the just paused next track with a new revision', async () => {
  await play(first, second);
  const next = { ...rows()[1], sequence: 1, reason: 'next' };
  player().next();
  player().togglePlay();
  expect(calls('pause').at(-1)).toMatchObject({ revision: 1, sequence: 0 });
  notify('transition', next);
  notify('pause', { ...next, paused: true, revision: 1 });
  notify('ready', { ...next, paused: true, revision: 1 });
  expect(player().status).toBe('paused');
  player().togglePlay();
  expect(calls('play').at(-1)).toMatchObject({ revision: 2, sequence: 1 });
  notify('playing', { ...next, revision: 2 });
  notify('pause', { ...next, paused: true, revision: 1 });
  expect(player().status).toBe('playing');
});

it('never reuses a pause revision after a skip even before Swift replies to that pause', async () => {
  await play(first, second);
  const next = { ...rows()[1], sequence: 1, reason: 'next' };
  player().next();
  player().togglePlay();
  notify('transition', next);
  notify('playing', next);
  player().togglePlay();
  expect(calls('pause').at(-1)).toMatchObject({ revision: 2, sequence: 1 });
  notify('pause', { ...next, paused: true, revision: 4 });
  player().togglePlay();
  expect(calls('play').at(-1)).toMatchObject({ revision: 5, sequence: 1 });
});

it('retains a promoted manual entry and its source when the last web save is stale', async () => {
  const source = { type: 'radio' as const, title: 'Station' };
  const saved = [first, second, third].map((videoId, i) => ({
    entryId: 'id' + i, tier: i === 2 ? 'autoplay' as const : 'context' as const, track: song(videoId), source,
  }));
  state.restoreQueue(saved, 0, null);
  const entries = [saved[0]!, saved[2]!, saved[1]!].map((entry, i) => ({
    entryId: entry.entryId, videoId: entry.track.videoId, duration: 2484, tier: i === 1 ? 'user' : 'context',
  }));
  detachedAudio.mockResolvedValue({
    ...entries[0], id: 'live', position: 10, sequence: 0, revision: 0, paused: false,
    entries, signed: false, client: 'VISIONOS', autoplay: true,
  });
  await state.reconnectIosAudio();
  player().setAutoplay(false);
  expect(player().queue.map((row) => row.track.videoId)).toEqual([first, third, second]);
  expect(player().queue[1]).toEqual({ ...saved[2], tier: 'user' });
  expect(saved[2]!.tier).toBe('autoplay');
});

it.each([true, false])('does not republish a consumed user entry when returning from radio with drop metadata=%s', async (withDrops) => {
  await play(first);
  state.usePlayer.setState({ autoplay: true });
  const origin = rows()[0]!;
  const rec = { ...origin, tier: 'autoplay', videoId: third, entryId: 'radio', title: 'R' };
  notify('transition', { ...origin, appended: [rec] });
  player().addToQueue([song(second)]);
  const user = rows()[1]!;
  expect(rows().map((row) => row.tier)).toEqual(['context', 'user', 'autoplay']);
  for (const [index, entry] of [user, rec, origin].entries()) {
    const event = { ...entry, sequence: index + 1, reason: index === 2 ? 'previous' : 'ended', dropped: [] };
    notify('transition', event);
    notify('ready', event);
    notify('playing', { ...event, dropped: index === 1 && withDrops ? [user.entryId] : [] });
  }
  expect(player().nowPlaying?.videoId).toBe(first);
  expect(rows().map((row) => row.videoId)).toEqual([first, third]);
});

it('restores history for a consumed entry missing from both the saved and live queues', async () => {
  const current = { entryId: 'live', videoId: second, title: 'Still here', tier: 'context', duration: 120 };
  const consumed = { entryId: 'consumed', videoId: third, tier: 'user', title: 'Already heard', duration: 32 };
  detachedAudio.mockResolvedValue({
    ...current, id: 'live', position: 12, sequence: 2, revision: 0, paused: false, entries: [current],
    signed: false, client: 'VISIONOS', historyProfile: 'profile', playedEntryIds: ['consumed'], playedEntries: [consumed],
  });
  const heard = vi.fn();
  await state.reconnectIosAudio(heard);
  expect(heard).toHaveBeenCalledWith(expect.objectContaining({
    historyProfile: 'profile',
    completed: [expect.objectContaining({ videoId: third, title: consumed.title, durationSec: 32 })],
  }));
  expect(player().queue.map((row) => row.entryId)).toEqual(['live']);
});

it('stops both radio loaders after a refusal, but preserves AutoPlay for a new selection', async () => {
  await play(first, second);
  radio.mockRejectedValueOnce(new Error('Request failed with status code 429'));
  player().setAutoplay(true);
  await vi.waitFor(() => expect(calls('queue').at(-1)).toMatchObject({
    allowRadio: false, radioDenied: true, autoplay: true,
  }));
  const advance = { ...rows()[1], sequence: 1, reason: 'ended' };
  notify('transition', advance);
  notify('playing', advance);
  expect(player().nowPlaying?.videoId).toBe(second);
  player().cycleRepeat();
  player().cycleRepeat();
  player().cycleRepeat();
  expect(calls('queue').at(-1)).toMatchObject({ allowRadio: false, radioDenied: true });
  expect(radio).toHaveBeenCalledOnce();
  player().playTrack(song(third), { type: 'album', title: 'Next' });
  await vi.waitFor(() => expect(calls('load')).toHaveLength(2));
  expect(calls('queue').at(-1)).toMatchObject({ allowRadio: true, autoplay: true });
  notify('ready', { videoId: third });
  notify('playing', { videoId: third });
  await vi.waitFor(() => expect(radio).toHaveBeenCalledWith(third));
  expect(radio).toHaveBeenCalledTimes(2);
});

it.each(['event', 'reattach'])('respects a native radio refusal from %s without stopping audio', async (source) => {
  if (source === 'event') {
    await play(first);
    notify('radioDenied', { radioDenied: true });
  } else {
    const row = { entryId: 'id', tier: 'context', videoId: first, title: first, duration: 240 };
    detachedAudio.mockResolvedValue({
      ...row, id: 'live', position: 20, sequence: 1, revision: 0, paused: false, entries: [row],
      signed: false, client: 'VISIONOS', radioDenied: true,
    });
    await state.reconnectIosAudio();
    notify('playing', { ...row, sequence: 1 });
  }
  player().setAutoplay(true);
  player().addToQueue([song(second)]);
  expect(calls('queue').at(-1)).toMatchObject({ allowRadio: false, radioDenied: true, autoplay: true });
  expect(rows().map((r) => r.videoId)).toEqual([first, second]);
  expect(player().status).toBe('playing');
  expect(radio).not.toHaveBeenCalled();
});

it('remembers a refused Music Only lookup across edits but allows a manual selection to match again', async () => {
  state.usePlayer.setState({ preferMusicOnly: true });
  audioVersion.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('HTTP 429')).mockResolvedValueOnce(song(third));
  await play(first, second, third);
  await vi.waitFor(() => expect(audioVersion).toHaveBeenCalledWith(second));
  player().removeAt(2);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(audioVersion).toHaveBeenCalledTimes(2);
  player().next();
  await vi.waitFor(() => expect(calls('load').at(-1)?.videoId).toBe(third));
  expect(audioVersion.mock.calls.filter(([id]) => id === second)).toHaveLength(2);
});

it('only a successful Start Radio on the same song resets the native and web refusal', async () => {
  await play(first);
  notify('radioDenied', { radioDenied: true });
  player().setAutoplay(true);
  await player().startRadio(song(first));
  expect(calls('queue').at(-1)).toMatchObject({ allowRadio: false, radioDenied: true });
  radio.mockResolvedValueOnce({ candidates: [{ track: song(third), isVideo: false }], seedIsVideo: false });
  await player().startRadio(song(first));
  expect(calls('load')).toHaveLength(1);
  expect(calls('queue').at(-1)).toMatchObject({ allowRadio: true, radioRevision: 1 });
  notify('radioDenied', { radioDenied: true });
  player().addToQueue([song(second)]);
  expect(calls('queue').at(-1)).toMatchObject({ allowRadio: true, radioRevision: 1 });
  notify('radioDenied', { radioDenied: true, radioRevision: 1 });
  player().addToQueue([song(first)]);
  expect(calls('queue').at(-1)).toMatchObject({ allowRadio: false, radioDenied: true, radioRevision: 1 });
});
