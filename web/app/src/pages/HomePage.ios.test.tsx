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
import { fetchAccountHome, fetchHome, setTrackDisliked, setTrackLiked, type Paged } from '@/data/music/api';
import { useSetRating } from '@/data/music/queries';
import { searchYouTubeVideos } from '@/data/music/youtube';
import { usePlayer } from '@/state/player';
import { MusicMembershipNotice } from '@/playback/youtube/access';
import type { Shelf, Track } from '@/data/music/types';
import HomePage from './HomePage';

vi.mock('@/config', () => ({ config: { ios: true, standalone: true } }));
vi.mock('@/components/PageHeader', () => ({ PageHeader: () => <h1>Home</h1> }));
vi.mock('@/components/music/TrackMenu', () => ({ TrackMenu: () => null }));
vi.mock('@/data/music/api', () => ({
  fetchHome: vi.fn(), fetchAccountHome: vi.fn(), setTrackLiked: vi.fn(), setTrackDisliked: vi.fn(),
}));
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
  vi.mocked(fetchAccountHome).mockRejectedValue(new Error('No Music feed'));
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

const login = (profileId: string | null) => queryClient.setQueryData(ytAuthQueryKey, {
  ...guest, signedIn: true, browserSignedIn: true, active: { profileId, id: '0:own' },
});
function feed(...titles: string[]): Paged<Shelf[]> {
  return {
    data: titles.map((title) => ({
      title, layout: 'tracks', strapline: null, seeAll: null,
      items: [7, 4].map((id) => ({
        kind: 'song', id: String(id).padStart(11, '0'), title: 'Pick ' + id, artists: [], album: null,
        subtitle: '', thumbnail: null, wide: false, durationSec: null, explicit: false,
      })),
    })),
    next: null,
  };
}

it('waits for Music and keeps its shelf and song order without mixing in device picks or public searches', async () => {
  login('listener');
  recordPlay(song(1, 'Local'), 4);
  let finish!: (value: Paged<Shelf[]>) => void;
  vi.mocked(fetchAccountHome).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  await render();
  await settle(() => finish);
  expect(section('Listen Again')).toBeNull();
  expect(searchYouTubeVideos).not.toHaveBeenCalled();
  finish(feed('Quick picks', 'Recently Played', 'Mixed for you'));
  await settle(() => section('Mixed for you'));
  expect([...host.querySelectorAll('section')].map((el) => el.getAttribute('aria-label')))
    .toEqual(['Quick picks', 'Recently Played', 'Mixed for you']);
  expect([...section('Recently Played')!.querySelectorAll('li')].map((el) => el.textContent)).toEqual(['Pick 7', 'Pick 4']);
  expect(host.textContent).not.toContain('Local');
  expect(searchYouTubeVideos).not.toHaveBeenCalled();
  expect(fetchHome).not.toHaveBeenCalled();
  expect(fetchAccountHome).toHaveBeenCalledOnce();
});

it('shows the YouTube music feed alone and continues only on an explicit tap', async () => {
  login('listener');
  recordPlay(song(1, 'Device artist'), 4);
  const more = feed('Recommended for you');
  Object.assign(more.data[0]!.items[1]!, { id: '00000000009', title: 'Pick 9' });
  const next = vi.fn().mockResolvedValue(more);
  vi.mocked(fetchAccountHome).mockResolvedValue({ ...feed('Recommended for you'), source: 'youtube', next });
  await render();
  await settle(() => button('Show more'));
  expect(vi.mocked(fetchAccountHome).mock.calls[0]?.[0]).toBe('listener');
  expect(host.textContent).toContain('YouTube · Music feed');
  expect(host.textContent).not.toContain('On-device picks');
  expect(host.textContent).not.toContain('Device artist');
  expect(fetchHome).not.toHaveBeenCalled();
  expect(searchYouTubeVideos).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
  await act(async () => button('Show more')!.click());
  await settle(() => button('Pick 9'));
  expect(host.querySelectorAll('section')).toHaveLength(1);
  expect([...host.querySelectorAll('li')].map((el) => el.textContent)).toEqual(['Pick 7', 'Pick 4', 'Pick 9']);
  expect(next).toHaveBeenCalledOnce();
  expect(button('Show more')).toBeUndefined();
  expect(section('Recommended for you')).not.toBeNull();
});

it('can use Music without a device history or persistent channel identifier', async () => {
  login(null);
  vi.mocked(fetchAccountHome).mockResolvedValue(feed('My mixes'));
  await render();
  await settle(() => section('My mixes'));
  expect(localStorage.length).toBe(0);
  expect(fetchHome).not.toHaveBeenCalled();
  expect(searchYouTubeVideos).not.toHaveBeenCalled();
});

it('opens a playlist embedded in a track shelf without queuing its browse ID', async () => {
  login('listener');
  const response = feed('Mixed shelf');
  const item = response.data[0]!.items[1]!;
  item.kind = 'playlist';
  item.id = 'VLPL' + 'a'.repeat(32);
  vi.mocked(fetchAccountHome).mockResolvedValue(response);
  await render();
  await settle(() => section('Mixed shelf'));
  const link = section('Mixed shelf')!.querySelector('a');
  expect(link?.getAttribute('href')).toBe('/playlist/' + item.id);
  expect(link?.textContent).toContain('Pick 4');
  expect(button('Pick 4')).toBeUndefined();
  expect(button('Pick 7')).toBeDefined();
});

it('offers a manual refresh without losing cached shelves when a background refresh fails', async () => {
  login('listener');
  vi.mocked(fetchAccountHome).mockResolvedValueOnce(feed('Existing'))
    .mockRejectedValueOnce(new Error('HTTP 403')).mockResolvedValueOnce(feed('Updated'));
  await render();
  await settle(() => section('Existing'));
  await act(async () => { await queryClient.invalidateQueries({ queryKey: ['ios-account-home'] }); });
  await settle(() => button('Retry refresh'));
  expect(section('Existing')).not.toBeNull();
  await act(async () => button('Retry refresh')!.click());
  await settle(() => section('Updated'));
  expect(searchYouTubeVideos).not.toHaveBeenCalled();
  expect(fetchAccountHome).toHaveBeenCalledTimes(3);
});

it('keeps public searches disabled throughout a slow auth recheck after a refusal', async () => {
  login('listener');
  vi.mocked(fetchAccountHome).mockRejectedValue(new Error('HTTP 403'));
  await render();
  await settle(() => button('Retry YouTube Music'));
  const state = queryClient.getQueryData(ytAuthQueryKey);
  let finish!: () => void;
  let pending!: Promise<unknown>;
  act(() => {
    pending = queryClient.fetchQuery({
      queryKey: ytAuthQueryKey, staleTime: 0, queryFn: () => new Promise((resolve) => { finish = () => resolve(state); }),
    });
  });
  await settle(() => !button('Retry YouTube Music'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
  expect(fetchHome).not.toHaveBeenCalled();
  expect(searchYouTubeVideos).not.toHaveBeenCalled();
  await act(async () => { finish(); await pending; });
  await settle(() => button('Retry YouTube Music'));
  expect(fetchAccountHome).toHaveBeenCalledOnce();
});

it('postpones Music until the song loads, then uses it even with device history paused', async () => {
  login('listener');
  recordPlay(song(1, 'Local'), 4);
  setDeviceHistoryEnabled(false);
  vi.mocked(fetchAccountHome).mockResolvedValue(feed('For this account'));
  usePlayer.setState({ status: 'loading' });
  await render();
  expect(fetchAccountHome).not.toHaveBeenCalled();
  act(() => usePlayer.setState({ status: 'playing' }));
  await settle(() => section('For this account'));
  expect(fetchAccountHome).toHaveBeenCalledOnce();
  expect(fetchHome).not.toHaveBeenCalled();
  expect(searchYouTubeVideos).not.toHaveBeenCalled();
});

it('bounds the first page and ignores a late response after falling back', async () => {
  login('listener');
  recordPlay(song(1, 'Device artist'), 4);
  vi.mocked(searchYouTubeVideos).mockResolvedValue(page([]));
  let finish!: (value: Paged<Shelf[]>) => void;
  vi.mocked(fetchAccountHome).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  vi.useFakeTimers();
  try {
    await render();
    expect(fetchAccountHome).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_999); });
    expect(searchYouTubeVideos).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(section('Listen Again')).not.toBeNull();
    expect(vi.mocked(fetchAccountHome).mock.calls[0]?.[1]?.aborted).toBe(true);
    await act(async () => {
      finish(feed('Late recommendations'));
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(section('Late recommendations')).toBeNull();
    expect(section('Listen Again')).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the first page and retries only a failed continuation, without starting device picks', async () => {
  login('listener');
  recordPlay(song(1, 'Device artist'), 4);
  let onVisible!: () => void;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(visible: (entries: { isIntersecting: boolean }[]) => void) {
      onVisible = () => visible([{ isIntersecting: true }]);
    }
    observe() {}
    disconnect() {}
  });
  const next = vi.fn().mockRejectedValueOnce(new Error('HTTP 429')).mockResolvedValueOnce(feed('More mixes'));
  vi.mocked(fetchAccountHome).mockResolvedValue({ ...feed('My picks'), next });
  await render();
  await settle(() => section('My picks'));
  act(() => onVisible());
  await settle(() => button('Try Again'));
  expect(section('My picks')).not.toBeNull();
  expect(next).toHaveBeenCalledOnce();
  await act(async () => button('Try Again')!.click());
  await settle(() => section('More mixes'));
  expect(next).toHaveBeenCalledTimes(2);
  expect(section('My picks')).not.toBeNull();
  expect(fetchAccountHome).toHaveBeenCalledOnce();
  expect(searchYouTubeVideos).not.toHaveBeenCalled();
});

it('does not expose late replies after switching channel or signing out', async () => {
  login('first');
  let finish!: (value: Paged<Shelf[]>) => void;
  vi.mocked(fetchAccountHome).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(feed('Second feed'));
  await render();
  await settle(() => finish);
  act(() => { login('second'); });
  await settle(() => section('Second feed'));
  await act(async () => finish(feed('First feed')));
  expect(section('First feed')).toBeNull();
  expect(section('Second feed')).not.toBeNull();
  act(() => { queryClient.setQueryData(ytAuthQueryKey, guest); });
  await settle(() => section('Public playlists'));
  expect(section('Second feed')).toBeNull();
  expect(fetchAccountHome).toHaveBeenCalledTimes(2);
});

it('keeps local picks visible and explicitly reports a second Premium notice on retry', async () => {
  login('listener');
  recordPlay(song(1, 'Device artist'), 4);
  vi.mocked(searchYouTubeVideos).mockResolvedValue(page([]));
  let reject!: (error: Error) => void;
  vi.mocked(fetchAccountHome).mockRejectedValueOnce(new MusicMembershipNotice())
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
    .mockResolvedValueOnce(feed('Available now'));
  await render();
  await settle(() => host.textContent?.includes('Premium offer'));
  expect(host.querySelector('a[href="https://music.youtube.com/"]')).toBeTruthy();
  await act(async () => {
    button('Retry YouTube Music')!.click();
    button('Retry YouTube Music')?.click();
  });
  await settle(() => button('Checking…')?.disabled);
  expect(section('Listen Again')).not.toBeNull();
  expect(fetchAccountHome).toHaveBeenCalledTimes(2);
  await act(async () => reject(new MusicMembershipNotice()));
  await settle(() => host.textContent?.includes('Retry 1 · YouTube Music returned a Premium offer'));
  expect(section('Listen Again')).not.toBeNull();
  await act(async () => button('Retry YouTube Music')!.click());
  await settle(() => section('Available now'));
  expect(host.textContent).not.toContain('Premium offer');
  expect(section('Listen Again')).toBeNull();
  expect(fetchAccountHome).toHaveBeenCalledTimes(3);
});

it('uses only local results on an access refusal and returns to Music on an explicit retry', async () => {
  login('listener');
  recordPlay(song(1, 'Device artist'), 4);
  vi.mocked(fetchAccountHome).mockRejectedValueOnce(new Error('HTTP 403')).mockResolvedValueOnce(feed('Your mixes'));
  await render();
  await settle(() => section('Listen Again'));
  act(() => usePlayer.setState({ status: 'buffering' }));
  act(() => usePlayer.setState({ status: 'playing' }));
  expect(fetchAccountHome).toHaveBeenCalledOnce();
  expect(searchYouTubeVideos).not.toHaveBeenCalled();
  expect(fetchHome).not.toHaveBeenCalled();
  await act(async () => button('Retry YouTube Music')!.click());
  await settle(() => section('Your mixes'));
  expect(section('Listen Again')).toBeNull();
  expect(fetchAccountHome).toHaveBeenCalledTimes(2);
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
    const like = useSetRating(seed.videoId);
    const dislike = useSetRating(pick.videoId);
    return <>
      <button onClick={() => like.mutate({ liked: true })}>Like</button>
      <button onClick={() => dislike.mutate({ disliked: true })}>Dislike</button>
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

function RatingControls({ videoId }: { videoId: string }) {
  const menu = useSetRating(videoId);
  const star = useSetRating(videoId);
  return <>
    <button onClick={() => menu.mutate({ disliked: true })}>Dislike</button>
    <button onClick={() => star.mutate({ liked: true })}>Like</button>
    {star.isPaused && <span>Queued</span>}
    {(star.isSuccess || star.isError) && <span>Finished</span>}
  </>;
}

it.each([
  [true, false, 'DISLIKE'],
  [true, true, 'LIKE'],
  [false, true, 'LIKE'],
  [false, false, 'INDIFFERENT'],
] as const)('serializes ratings across two controls when dislike succeeds=%s and like succeeds=%s',
  async (firstOK, secondOK, expected) => {
    const pick = song(2, 'First');
    queryClient.setQueryData(ytAuthQueryKey, { ...guest, browserSignedIn: true, signedIn: true, active: { profileId: 'listener' } });
    const key = ['music', 'like', pick.videoId];
    queryClient.setQueryData(key, 'INDIFFERENT');
    recordPlay(song(1, 'First'));
    vi.mocked(searchYouTubeVideos).mockResolvedValue(page([pick, song(3, 'First')]));
    let finish!: () => void;
    vi.mocked(setTrackDisliked).mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      if (!firstOK) throw new Error('dislike failed');
    });
    vi.mocked(setTrackLiked).mockImplementationOnce(async () => {
      if (!secondOK) throw new Error('like failed');
    });
    await act(async () => root.render(
      <QueryClientProvider client={queryClient}><MemoryRouter><HomePage /><RatingControls videoId={pick.videoId} /></MemoryRouter></QueryClientProvider>,
    ));
    await settle(() => button('Song 2'));
    await act(async () => { button('Dislike')!.click(); button('Like')!.click(); });
    await settle(() => host.textContent?.includes('Queued'));
    expect(setTrackDisliked).toHaveBeenCalledOnce();
    expect(setTrackLiked).not.toHaveBeenCalled();
    await act(async () => finish());
    await settle(() => host.textContent?.includes('Finished'));
    expect(setTrackLiked).toHaveBeenCalledOnce();
    expect(queryClient.getQueryData(key)).toBe(expected);
    const saved = JSON.parse(localStorage.getItem('bitchord:ios:history:listener')!);
    expect(saved.ratings?.[pick.videoId] ?? 'INDIFFERENT').toBe(expected);
    await settle(() => !!button('Song 2') === (expected !== 'DISLIKE'));
  });

it('drops queued ratings and late replies when the active profile changes', async () => {
  const pick = song(2, 'First');
  const key = ['music', 'like', pick.videoId];
  const select = (profileId: string) => {
    queryClient.setQueryData(ytAuthQueryKey, { ...guest, browserSignedIn: true, signedIn: true, active: { profileId } });
    recordPlay(song(1, 'First'));
  };
  select('listener');
  let finish!: () => void;
  vi.mocked(setTrackDisliked).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}><RatingControls videoId={pick.videoId} /></QueryClientProvider>,
  ));
  await act(async () => { button('Dislike')!.click(); button('Like')!.click(); });
  await settle(() => !!finish && queryClient.isMutating() === 2);
  await act(async () => {
    select('other');
    queryClient.setQueryData(key, 'INDIFFERENT');
    finish();
  });
  await settle(() => queryClient.isMutating() === 0);
  expect(setTrackLiked).not.toHaveBeenCalled();
  expect(queryClient.getQueryData(key)).toBe('INDIFFERENT');
  for (const id of ['listener', 'other']) {
    expect(JSON.parse(localStorage.getItem('bitchord:ios:history:' + id)!).ratings).toBeUndefined();
  }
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
