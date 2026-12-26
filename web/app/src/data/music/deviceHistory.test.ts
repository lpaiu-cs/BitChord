// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryClient } from '@/lib/queryClient';
import { extensionQueryKey } from '@/extension/useExtension';
import { ensureYtAuth, ytAuthQueryKey } from '@/extension/useYtAuth';
import { clearDeviceHistory, forgetPlay, matchWatchHistory, playReceipt, recordPlays, recordShareState, recordSearch, recordSustainedPlay, rememberRating, rememberRelated, setDeviceHistoryEnabled } from './deviceHistory';
import type { Track } from './types';

const recordPlay = (track: Track, starts = 1) => recordPlays(Array<Track>(starts).fill(track));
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
  it('keeps only a per-play outcome and does not save account watch rows or resurrect a removed song', () => {
    queryClient.setQueryData(ytAuthQueryKey, channel);
    const key = 'bitchord:ios:history:channel';
    const id = track(1).videoId;
    const first = {};
    recordPlays([track(1)], first);
    const receipt = playReceipt(first);
    expect(receipt).toBeDefined();
    expect(saved(key).receipts).toBeUndefined();
    recordShareState('other', id, 'sent', receipt);
    expect(saved(key).listening[id].shareState).toBeUndefined();
    matchWatchHistory('channel', new Set([id, 'unrelated01']));
    recordShareState('channel', id, 'sent', receipt);
    expect(saved(key).listening[id]).toMatchObject({ shareState: 'sent', count: 1, sustained: 0 });
    expect(saved(key).watchMatches).toBeUndefined();
    expect(queryClient.getQueryData([key])).toMatchObject({ watchMatches: [id] });
    expect(localStorage.getItem(key)).not.toContain('unrelated01');
    recordPlay(track(2));
    recordShareState('channel', id, 'partial', receipt);
    expect(saved(key).listening[id].shareState).toBe('partial');
    const second = {};
    recordPlays([track(1)], second);
    recordShareState('channel', id, 'failed', receipt);
    expect(saved(key).listening[id].shareState).toBeUndefined();
    const fresh = playReceipt(second);
    expect(fresh).not.toEqual(receipt);
    setDeviceHistoryEnabled(false);
    const skipped = {};
    expect(recordPlays([track(1)], skipped)).toBe(false);
    setDeviceHistoryEnabled(true);
    expect(playReceipt(skipped)).toBeUndefined();
    recordShareState('channel', id, 'sent', playReceipt(skipped));
    recordShareState('channel', id, 'failed', fresh);
    expect(saved(key).listening[id].shareState).toBeUndefined();
    setDeviceHistoryEnabled(true);
    forgetPlay(id);
    recordShareState('channel', id, 'failed', fresh);
    expect(saved(key).listening[id]).toBeUndefined();
    expect(saved(key).tracks.map((t: Track) => t.videoId)).toEqual([track(2).videoId]);
  });

  it('merges a detached queue once with the latest metadata, last-heard order and true play counts', () => {
    recordPlay(track(0));
    recordPlay(track(1));
    const writes = vi.spyOn(localStorage, 'setItem');
    recordPlays([track(1), track(2), track(2), track(3), { ...track(1), title: 'Latest' }]);
    expect(writes).toHaveBeenCalledTimes(1);
    const { tracks, listening } = saved();
    expect(tracks.map((t: Track) => t.title)).toEqual(['Latest', 'Song 3', 'Song 2', 'Song 0']);
    expect(tracks.map((t: Track) => listening[t.videoId].count)).toEqual([3, 1, 2, 1]);
  });

  it('bounds local ratings, ignores late account responses and clears them with listening history', () => {
    queryClient.setQueryData(ytAuthQueryKey, channel);
    const userKey = 'bitchord:ios:history:channel';
    recordPlay(track(1));
    setDeviceHistoryEnabled(false);
    rememberRating('channel', track(1).videoId, 'LIKE');
    setDeviceHistoryEnabled(true);
    rememberRating('other', track(1).videoId, 'LIKE');
    expect(saved(userKey).ratings).toBeUndefined();
    for (let n = 1; n <= 201; n++) rememberRating('channel', track(n).videoId, 'DISLIKE');
    expect(Object.keys(saved(userKey).ratings)).toHaveLength(200);
    expect(saved(userKey).ratings[track(1).videoId]).toBeUndefined();
    queryClient.clear();
    signedOut();
    recordPlay(track(1));
    rememberRating('channel', track(1).videoId, 'LIKE');
    expect(saved().ratings).toBeUndefined();
    queryClient.setQueryData(ytAuthQueryKey, channel);
    rememberRating('channel', track(2).videoId, 'INDIFFERENT');
    expect(saved(userKey).ratings[track(2).videoId]).toBeUndefined();
    expect(saved(userKey).ratings[track(3).videoId]).toBe('DISLIKE');
    clearDeviceHistory('tracks');
    expect(saved(userKey).ratings).toBeUndefined();
    rememberRating('channel', track(3).videoId, 'LIKE');
    expect(saved(userKey).ratings).toBeUndefined();
  });

  it('uses existing rows as one known start and retains counts, never play tokens, across relaunches', () => {
    const legacy = track(1);
    localStorage.setItem(storageKey, JSON.stringify({ tracks: [legacy], searches: [] }));
    recordPlay(track(1));
    recordSustainedPlay('anonymous', legacy.videoId);
    queryClient.clear();
    signedOut();
    recordPlay(track(1), 3);
    recordSearch('query');
    clearDeviceHistory('searches');
    expect(saved().listening[legacy.videoId]).toMatchObject({ count: 5, sustained: 1, lastPlayedAt: expect.any(Number) });
    expect(saved().tracks).toHaveLength(1);
    expect(saved().tracks[0]).not.toHaveProperty('historyToken');
    expect(saved().tracks[0]).not.toHaveProperty('count');
    forgetPlay(legacy.videoId);
    recordSustainedPlay('anonymous', legacy.videoId);
    expect(saved().listening[legacy.videoId]).toBeUndefined();
    recordPlay(legacy);
    expect(saved().listening[legacy.videoId].count).toBe(1);
    clearDeviceHistory('tracks');
    expect(saved().listening).toBeUndefined();
  });

  it('rejects stale progress and related songs after a pause, removal or profile switch', () => {
    const seed = track(1).videoId;
    recordPlay(track(1));
    const related = () => queryClient.getQueryData<{ related?: unknown[] }>([storageKey])?.related ?? [];
    rememberRelated('anonymous', track(0).videoId, [track(2)]);
    expect(related()).toEqual([]);
    setDeviceHistoryEnabled(false);
    recordSustainedPlay('anonymous', seed);
    rememberRelated('anonymous', seed, [track(2)]);
    expect(related()).toEqual([]);
    setDeviceHistoryEnabled(true);
    queryClient.setQueryData(ytAuthQueryKey, channel);
    recordPlay(track(1));
    recordSustainedPlay('anonymous', seed);
    rememberRelated('anonymous', seed, [track(2)]);
    expect(related()).toEqual([]);
    expect(saved('bitchord:ios:history:channel').listening[seed].sustained).toBe(0);
    signedOut();
    expect(saved().listening[seed].sustained).toBe(0);
    rememberRelated('anonymous', seed, [track(2)]);
    recordSearch('test');
    expect(related()).toHaveLength(1);
    expect(saved().related).toBeUndefined();
    forgetPlay(seed);
    expect(related()).toEqual([]);
    rememberRelated('anonymous', seed, [track(3)]);
    expect(related()).toEqual([]);
  });

  it('recovers from malformed old device rows and invalid counters without losing valid tracks', () => {
    localStorage.setItem(storageKey, JSON.stringify({
      tracks: [track(1), { ...track(2), artists: [null] }, null], searches: [42, 'ok'],
      listening: { [track(1).videoId]: { count: -5 }, [track(2).videoId]: { count: 100, lastPlayedAt: 5 } },
    }));
    recordPlay(track(1));
    expect(saved().tracks).toHaveLength(1);
    expect(saved().searches).toEqual(['ok']);
    expect(Object.keys(saved().listening)).toEqual([track(1).videoId]);
    expect(saved().listening[track(1).videoId].count).toBe(2);
  });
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
    expect(Object.keys(saved().listening)).toHaveLength(200);
    expect(saved().listening[track(0).videoId]).toBeUndefined();
    expect(saved().listening[track(101).videoId]?.count).toBe(2);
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
