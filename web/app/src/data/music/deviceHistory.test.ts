// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '@/lib/queryClient';
import { extensionQueryKey } from '@/extension/useExtension';
import { ensureYtAuth, ytAuthQueryKey } from '@/extension/useYtAuth';
import { clearDeviceHistory, forgetPlay, recordPlay, recordSearch, setDeviceHistoryEnabled } from './deviceHistory';
import type { Track } from './types';

const track = (n: number): Track => ({
  videoId: String(n).padStart(11, '0'), title: 'Song ' + n, artists: [{ name: 'IU', id: null }], album: null,
  thumbnail: null, durationSec: 201, index: 9, plays: null, explicit: false, historyToken: 'private',
  removal: { playlistId: 'PL01', setVideoId: 'token' },
});

const storageKey = 'bitchord:ios:history:anonymous';
const saved = (key = storageKey) => JSON.parse(localStorage.getItem(key) ?? '{}');
const bridge = { info: { capabilities: ['yt.auth'] } };
const guest = { signedIn: false, browserSignedIn: false, connected: true, active: null, problem: null };
const channel = { ...guest, browserSignedIn: true, signedIn: true, active: { id: '0:own', profileId: 'channel' } };
function signedOut() {
  queryClient.setQueryData(extensionQueryKey, bridge);
  queryClient.setQueryData(ytAuthQueryKey, guest);
}
beforeEach(() => {
  queryClient.clear();
  localStorage.clear();
  vi.restoreAllMocks();
  signedOut();
});

describe('device history', () => {
  it('never uses a recycled channel selector as a storage key, even for an older bridge', () => {
    queryClient.setQueryData(ytAuthQueryKey, channel);
    recordPlay(track(1));
    setDeviceHistoryEnabled(false);
    queryClient.setQueryData(ytAuthQueryKey, { ...channel, active: { id: '0:own', profileId: 'other' } });
    recordSearch('separate');
    expect(saved('bitchord:ios:history:other')).toEqual({ tracks: [], searches: ['separate'], enabled: true });
    queryClient.setQueryData(ytAuthQueryKey, { ...channel, active: { id: '0:own' } });
    recordSearch('unknown');
    expect(localStorage.getItem('bitchord:ios:history:0:own')).toBeNull();
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(saved('bitchord:ios:history:channel')).toMatchObject({ enabled: false, tracks: [{ title: 'Song 1' }] });
  });

  it('keeps a paused channel private before detection, during a delayed auth read and after a failed refresh', async () => {
    queryClient.setQueryData(ytAuthQueryKey, channel);
    setDeviceHistoryEnabled(false);
    queryClient.clear();
    await ensureYtAuth();
    recordSearch('before detection');
    queryClient.setQueryData(extensionQueryKey, bridge);
    recordSearch('before auth');
    let resolve!: (profile: typeof channel) => void;
    const pending = queryClient.fetchQuery({
      queryKey: ytAuthQueryKey,
      queryFn: () => new Promise<typeof channel>((done) => { resolve = done; }),
      staleTime: 0,
    });
    recordPlay(track(1));
    recordSearch('private');
    setDeviceHistoryEnabled(true);
    resolve(channel);
    await pending;
    recordSearch('paused');
    await expect(queryClient.fetchQuery({
      queryKey: ytAuthQueryKey, retry: false, staleTime: 0,
      queryFn: async () => { throw new Error('offline'); },
    })).rejects.toThrow('offline');
    setDeviceHistoryEnabled(true);
    recordSearch('failed refresh');
    queryClient.setQueryData(ytAuthQueryKey, { ...guest, browserSignedIn: true, problem: 'could not read account' });
    recordSearch('missing channel');
    signedOut();
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(saved('bitchord:ios:history:channel')).toEqual({ tracks: [], enabled: false, searches: [] });
  });

  it('keeps the 200 most recent songs in play order, once per id and without account actions', () => {
    for (let i = 0; i < 202; i++) recordPlay(track(i));
    queryClient.clear(); // a new session
    signedOut();
    recordPlay(track(101));
    recordPlay({ ...track(9), unavailable: 'missing' });
    const { tracks } = saved();
    expect(tracks).toHaveLength(200);
    expect(tracks.slice(0, 2).map((t: Track) => t.title)).toEqual(['Song 101', 'Song 201']);
    expect(tracks.at(-1).title).toBe('Song 2');
    expect(tracks[0]).not.toHaveProperty('historyToken');
    expect(tracks[0]).not.toHaveProperty('removal');
    forgetPlay(track(101).videoId);
    expect(saved().tracks[0].title).toBe('Song 201');
  });

  it('separates accounts, keeps only submitted searches and clears each list independently', () => {
    recordPlay(track(1));
    for (let i = 0; i < 15; i++) recordSearch('query ' + i);
    recordSearch(' Query 4 ');
    recordSearch('');
    expect(saved().searches).toHaveLength(12);
    expect(saved().searches.slice(0, 2)).toEqual(['Query 4', 'query 14']);
    queryClient.setQueryData(ytAuthQueryKey, channel);
    recordSearch('다른 계정');
    expect(saved('bitchord:ios:history:channel').searches).toEqual(['다른 계정']);
    queryClient.clear();
    signedOut();
    clearDeviceHistory('searches');
    expect(saved().searches).toEqual([]);
    expect(saved().tracks).toHaveLength(1);
    clearDeviceHistory('tracks');
    expect(saved().tracks).toEqual([]);
  });

  it('respects the per-profile pause across restarts and survives an unavailable store', () => {
    setDeviceHistoryEnabled(false);
    queryClient.clear();
    signedOut();
    recordPlay(track(1));
    recordSearch('hidden');
    expect(saved()).toEqual({ tracks: [], enabled: false, searches: [] });
    setDeviceHistoryEnabled(true);
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full'); });
    recordPlay(track(2));
    expect(queryClient.getQueryData([storageKey])).toMatchObject({ tracks: [{ title: 'Song 2' }] });
  });
});
