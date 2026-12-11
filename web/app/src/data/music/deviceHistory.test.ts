// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '@/lib/queryClient';
import { ytAuthQueryKey } from '@/extension/useYtAuth';
import { clearDeviceHistory, forgetPlay, recordPlay, recordSearch, setDeviceHistoryEnabled } from './deviceHistory';
import type { Track } from './types';

const track = (n: number): Track => ({
  videoId: String(n).padStart(11, '0'), title: 'Song ' + n, artists: [{ name: 'IU', id: null }], album: null,
  thumbnail: null, durationSec: 201, index: 9, plays: null, explicit: false, historyToken: 'private',
  removal: { playlistId: 'PL01', setVideoId: 'token' },
});

const storageKey = 'bitchord:ios:history:anonymous';
const saved = (key = storageKey) => JSON.parse(localStorage.getItem(key) ?? '{}');
beforeEach(() => {
  queryClient.clear();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('device history', () => {
  it('keeps the 200 most recent songs in play order, once per id and without account actions', () => {
    for (let i = 0; i < 202; i++) recordPlay(track(i));
    queryClient.clear(); // a new session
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
    queryClient.setQueryData(ytAuthQueryKey, { signedIn: true, active: { id: 'channel' } });
    recordSearch('다른 계정');
    expect(saved('bitchord:ios:history:channel').searches).toEqual(['다른 계정']);
    queryClient.clear();
    clearDeviceHistory('searches');
    expect(saved().searches).toEqual([]);
    expect(saved().tracks).toHaveLength(1);
    clearDeviceHistory('tracks');
    expect(saved().tracks).toEqual([]);
  });

  it('respects the per-profile pause across restarts and survives an unavailable store', () => {
    setDeviceHistoryEnabled(false);
    queryClient.clear();
    recordPlay(track(1));
    recordSearch('hidden');
    expect(saved()).toEqual({ tracks: [], enabled: false, searches: [] });
    setDeviceHistoryEnabled(true);
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full'); });
    recordPlay(track(2));
    expect(queryClient.getQueryData([storageKey])).toMatchObject({ tracks: [{ title: 'Song 2' }] });
  });
});
