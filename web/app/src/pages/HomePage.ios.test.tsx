// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { queryClient } from '@/lib/queryClient';
import { extensionQueryKey } from '@/extension/useExtension';
import { ytAuthQueryKey } from '@/extension/useYtAuth';
import { clearDeviceHistory, recordPlays, rememberRelated, setDeviceHistoryEnabled } from '@/data/music/deviceHistory';
import { fetchHome, setTrackDisliked, setTrackLiked } from '@/data/music/api';
import { useSetDisliked, useSetLiked } from '@/data/music/queries';
import { searchYouTubeVideos } from '@/data/music/youtube';
import { usePlayer } from '@/state/player';
import type { Track } from '@/data/music/types';
import HomePage from './HomePage';

vi.mock('@/config', () => ({ config: { ios: true, standalone: true } }));
vi.mock('@/components/PageHeader', () => ({ PageHeader: () => <h1>Home</h1> }));
vi.mock('@/components/music/TrackMenu', () => ({ TrackMenu: () => null }));
vi.mock('@/data/music/api', () => ({ fetchHome: vi.fn(), setTrackLiked: vi.fn(), setTrackDisliked: vi.fn() }));
vi.mock('@/data/music/youtube', () => ({ searchYouTubeVideos: vi.fn() }));

const recordPlay = (track: Track, starts = 1) => recordPlays(Array<Track>(starts).fill(track));
const song = (n: number, artist: string): Track => ({
  videoId: String(n).padStart(11, '0'), title: 'Song ' + n, artists: [{ name: artist, id: null }],
  durationSec: 210, thumbnail: null, explicit: false, album: null, plays: null, index: null,
});
const guest = { signedIn: false, browserSignedIn: false, connected: true, active: null, problem: null };
const page = (tracks: Track[]) => ({ data: tracks, next: null });
let host: HTMLElement;
let root: Root;
const section = (title: string) => host.querySelector('section[aria-label="' + title + '"]');
const render = async () => act(async () => root.render(
  <QueryClientProvider client={queryClient}><MemoryRouter><HomePage /></MemoryRouter></QueryClientProvider>,
));
// React Query notifies the component and its dependent queries on separate
// turns. Wait for rendered state, including under a busy parallel test run.
const settle = async (ready: () => unknown) => vi.waitFor(async () => {
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  expect(ready()).toBeTruthy();
}, { interval: 10, timeout: 3000 });
const button = (label: string) => Array.from(host.querySelectorAll('button')).find((b) => b.textContent === label);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  localStorage.clear();
  queryClient.clear();
  queryClient.setQueryData(extensionQueryKey, {
    info: { capabilities: ['yt', 'yt.auth'] }, bridge: { subscribe: () => () => {} },
  });
  queryClient.setQueryData(ytAuthQueryKey, guest);
  vi.mocked(fetchHome).mockResolvedValue({
    data: [{ title: 'Public playlists', layout: 'square', strapline: null, seeAll: null, items: [] }], next: null,
  });
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  usePlayer.setState({ status: 'idle' });
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('uses only confirmed rating changes and can hide a new pick before its first play', async () => {
  const seed = song(1, 'First');
  const pick = song(2, 'First');
  queryClient.setQueryData(ytAuthQueryKey, { ...guest, browserSignedIn: true, signedIn: true, active: { profileId: 'listener' } });
  recordPlay(seed);
  vi.mocked(searchYouTubeVideos).mockResolvedValue(page([pick, song(3, 'First')]));
  vi.mocked(setTrackLiked).mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined);
  vi.mocked(setTrackDisliked).mockResolvedValue(undefined);
  function Rate() {
    const like = useSetLiked();
    const dislike = useSetDisliked();
    return <>
      <button onClick={() => like.mutate({ videoId: seed.videoId, liked: true })}>Like</button>
      <button onClick={() => dislike.mutate({ videoId: pick.videoId, disliked: true })}>Dislike</button>
      {like.isError && <span>Rating failed</span>}
    </>;
  }
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}><MemoryRouter><HomePage /><Rate /></MemoryRouter></QueryClientProvider>,
  ));
  await settle(() => button('Song 2'));
  await act(async () => button('Like')!.click());
  await settle(() => host.textContent?.includes('Rating failed'));
  expect(section('Listen Again')).toBeNull();
  await act(async () => button('Like')!.click());
  await settle(() => section('Listen Again'));
  expect(section('Listen Again')?.textContent).toContain('Song 1');
  await act(async () => button('Dislike')!.click());
  await settle(() => !button('Song 2'));
  expect(section('For You')?.textContent).toContain('Song 3');
  expect(searchYouTubeVideos).toHaveBeenCalledOnce();
});

it('does not compete with an active song load for its first artist search', async () => {
  usePlayer.setState({ status: 'buffering' });
  recordPlay(song(1, 'First'), 3);
  vi.mocked(searchYouTubeVideos).mockResolvedValue(page([song(9, 'First')]));
  await render();
  await settle(() => section('Listen Again'));
  expect(searchYouTubeVideos).not.toHaveBeenCalled();
  act(() => usePlayer.setState({ status: 'playing' }));
  await settle(() => section('For You'));
  expect(searchYouTubeVideos).toHaveBeenCalledOnce();
});

it('renders familiar songs locally, streams in new picks independently, and queues the visible shelf', async () => {
  recordPlay(song(1, 'First - Topic'), 6);
  recordPlay(song(2, '둘'));
  const play = vi.spyOn(usePlayer.getState(), 'playTracks').mockImplementation(() => {});
  let finish!: (result: ReturnType<typeof page>) => void;
  vi.mocked(searchYouTubeVideos).mockImplementation(async (term) => term.startsWith('둘')
    ? new Promise((resolve) => { finish = resolve; })
    : page([song(1, 'First'), song(3, 'First'), song(4, 'First')]));
  await render();
  await settle(() => section('For You'));
  expect(fetchHome).not.toHaveBeenCalled();
  expect(searchYouTubeVideos).toHaveBeenCalledTimes(2);
  expect(searchYouTubeVideos).toHaveBeenCalledWith('First official audio');
  expect(searchYouTubeVideos).toHaveBeenCalledWith('둘 official audio');
  expect(section('For You')?.textContent).toContain('Song 3');
  expect(section('For You')?.textContent).not.toContain('Song 1');
  expect(section('Listen Again')?.textContent).toContain('Song 1');
  expect(section('Recently Played')?.textContent).toContain('Song 2둘');
  finish(page([song(5, '둘')]));
  await settle(() => button('Song 5'));
  expect(section('For You')?.textContent).toContain('Song 5');
  act(() => button('Song 5')!.click());
  expect(play).toHaveBeenCalledOnce();
  const [tracks, index, source] = play.mock.calls[0]!;
  expect(tracks.map((t) => t.title)).toEqual(['Song 3', 'Song 5', 'Song 4']);
  expect(tracks[index]?.title).toBe('Song 5');
  expect(source).toMatchObject({ title: 'For You', type: 'home' });
  await act(async () => button('Browse playlists')!.click());
  await settle(() => section('Public playlists'));
  expect(fetchHome).toHaveBeenCalledOnce();
  expect(section('Public playlists')).not.toBeNull();
});

it('survives a refused lookup, retries only on request and drops personal shelves on profile changes', async () => {
  recordPlay(song(1, 'Private'), 4);
  vi.mocked(searchYouTubeVideos).mockRejectedValueOnce(new Error('HTTP 403')).mockResolvedValue(page([song(7, 'Private')]));
  await render();
  await settle(() => button('Try Again'));
  expect(section('Listen Again')?.textContent).toContain('Song 1');
  expect(host.textContent).not.toContain('Couldn’t load this page');
  act(() => usePlayer.setState({ status: 'loading' }));
  act(() => usePlayer.setState({ status: 'playing' }));
  await settle(() => button('Try Again'));
  expect(searchYouTubeVideos).toHaveBeenCalledOnce();
  await act(async () => button('Try Again')!.click());
  await settle(() => section('For You'));
  expect(section('For You')?.textContent).toContain('Song 7');
  act(() => {
    queryClient.setQueryData(ytAuthQueryKey, { ...guest, browserSignedIn: true, signedIn: true, active: { profileId: 'other' } });
  });
  await settle(() => section('Public playlists'));
  expect(host.textContent).not.toContain('Private');
  expect(section('Recently Played')).toBeNull();
  expect(section('Public playlists')).not.toBeNull();
  expect(searchYouTubeVideos).toHaveBeenCalledTimes(2);
});

it('displays related picks on a network failure, then respects a history pause and removal', async () => {
  const seed = song(1, 'First');
  recordPlay(seed, 3);
  rememberRelated('anonymous', seed.videoId, [song(2, 'From radio')]);
  vi.mocked(searchYouTubeVideos).mockRejectedValue(new Error('offline'));
  await render();
  await settle(() => section('For You'));
  expect(section('For You')?.textContent).toContain('From radio');
  act(() => setDeviceHistoryEnabled(false));
  await settle(() => !section('For You'));
  expect(section('For You')).toBeNull();
  expect(section('Listen Again')).toBeNull();
  expect(section('Recently Played')?.textContent).toContain('First');
  act(() => clearDeviceHistory('tracks'));
  await settle(() => !section('Recently Played'));
  expect(section('Recently Played')).toBeNull();
  expect(searchYouTubeVideos).toHaveBeenCalledOnce();
});

it('keeps a paused or empty history on public playlists and sends no personalized query', async () => {
  recordPlay(song(1, 'First'));
  setDeviceHistoryEnabled(false);
  await render();
  await settle(() => section('Public playlists'));
  expect(section('Public playlists')).not.toBeNull();
  expect(searchYouTubeVideos).not.toHaveBeenCalled();
  expect(fetchHome).toHaveBeenCalledOnce();
});
