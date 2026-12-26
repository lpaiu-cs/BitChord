// @vitest-environment happy-dom
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { youtubeHistory } from '@/data/music/youtube';
import type { Track } from '@/data/music/types';
import { extensionQueryKey } from '@/extension/useExtension';
import { ytAuthQueryKey } from '@/extension/useYtAuth';
import { queryClient } from '@/lib/queryClient';
import RecentPage from './RecentPage';

vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/components/PageHeader', () => ({ PageHeader: () => null }));
vi.mock('@/components/PrefetchLink', () => ({ PrefetchLink: () => null }));
vi.mock('@/skeletons/PageSkeletons', () => ({ PlainSkeleton: () => null }));
vi.mock('@/components/music/TrackList', () => ({ TrackList: ({ tracks }: { tracks: Track[] }) => tracks[0]?.title }));
vi.mock('@/data/music/youtube', () => ({ youtubeHistory: vi.fn() }));

it('only reads watch history on request, even without a persistent key, and hides it when accounts change', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt.auth'] }, bridge: { subscribe: () => () => {} } });
  const auth = { signedIn: true, browserSignedIn: true, connected: true, problem: null };
  queryClient.setQueryData(ytAuthQueryKey, { ...auth, active: { id: '0:own', profileId: null } });
  const track = {
    videoId: 'abcdefghijk', title: 'Private song', artists: [], album: null, durationSec: 180,
    explicit: false, thumbnail: null, index: null, plays: null,
  };
  vi.mocked(youtubeHistory).mockResolvedValue({ data: [track], next: null });
  try {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><RecentPage /></QueryClientProvider>));
    expect(host.textContent).toContain('Device history unavailable');
    expect(youtubeHistory).not.toHaveBeenCalled();
    await act(async () => Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'YouTube')!.click());
    await act(async () => { await new Promise((done) => setTimeout(done, 10)); });
    expect(host.textContent).toContain('Private song');
    expect(youtubeHistory).toHaveBeenCalledWith(null);
    await act(async () => {
      queryClient.setQueryData(ytAuthQueryKey, { ...auth, active: { id: '0:own', profileId: 'other' } });
      await new Promise((done) => setTimeout(done, 10));
    });
    expect(host.textContent).not.toContain('Private song');
    expect(host.textContent).toContain('No songs played yet');
    expect(youtubeHistory).toHaveBeenCalledTimes(1);
    expect(localStorage.length).toBe(0);
  } finally {
    act(() => root.unmount());
    queryClient.clear();
    vi.unstubAllGlobals();
  }
});

it('checks the newest page on request and distinguishes a sent report from a watch entry', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const id = 'abcdefghijk';
  const storageKey = 'bitchord:ios:history:listener';
  const track = { videoId: id, title: 'Test song', artists: [], album: null, durationSec: 180,
    explicit: false, thumbnail: null, index: null, plays: null };
  const snapshot = JSON.stringify({ enabled: true, searches: [], tracks: [track],
    listening: { [id]: { count: 1, sustained: 1, lastPlayedAt: 12345, shareState: 'sent' } } });
  localStorage.setItem(storageKey, snapshot);
  queryClient.setQueryData(extensionQueryKey, { info: { capabilities: ['yt.auth'] }, bridge: { subscribe: () => () => {} } });
  queryClient.setQueryData(ytAuthQueryKey, { signedIn: true, browserSignedIn: true, connected: true, problem: null,
    active: { id: '0:own', profileId: 'listener' } });
  const next = vi.fn();
  vi.mocked(youtubeHistory).mockReset()
    .mockResolvedValueOnce({ data: [{ ...track, videoId: 'different01' }], next })
    .mockResolvedValueOnce({ data: [track], next: null });
  const click = async (label: string) => {
    await act(async () => Array.from(host.querySelectorAll('button')).find((b) => b.textContent === label)!.click());
    await act(async () => { await new Promise((done) => setTimeout(done, 15)); });
  };
  try {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><RecentPage /></QueryClientProvider>));
    expect(host.textContent).toContain('Report sent.');
    expect(youtubeHistory).not.toHaveBeenCalled();
    await click('YouTube');
    expect(host.textContent).toContain('Latest song not in these results');
    expect(host.textContent).toContain('0 of 1');
    await click('Check again');
    expect(host.textContent).toContain('Latest song found in YouTube history');
    expect(queryClient.getQueryData([storageKey])).toMatchObject({ watchMatches: [id] });
    expect(localStorage.getItem(storageKey)).toEqual(snapshot);
    expect(youtubeHistory).toHaveBeenCalledTimes(2);
    expect(youtubeHistory).toHaveBeenNthCalledWith(1, 'listener');
    expect(youtubeHistory).toHaveBeenNthCalledWith(2, 'listener');
    expect(next).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    queryClient.clear();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
