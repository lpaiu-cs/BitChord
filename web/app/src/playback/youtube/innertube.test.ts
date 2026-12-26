// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { getDiscoveryClient } from './innertube';

vi.mock('@/config', () => ({ config: { ios: true } }));

afterEach(() => vi.unstubAllGlobals());

it('gets Korean completions anonymously without loading the player, session config or IndexedDB', async () => {
  const fetch = vi.fn(async () => new Response('window.google.ac.h(["아이유",[["아이유 밤편지",0]]])'));
  vi.stubGlobal('fetch', fetch);
  const client = await getDiscoveryClient('public');
  expect(fetch).not.toHaveBeenCalled();
  expect(client.session.player).toBeUndefined();
  expect(client.session.context.client.clientName).toBe('WEB');
  expect(await client.getSearchSuggestions('아이유')).toEqual(['아이유 밤편지']);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(expect.objectContaining({
    hostname: 'suggestqueries-clients6.youtube.com', search: expect.stringContaining('oe=utf-8'),
  }), expect.objectContaining({ credentials: 'omit' }));
});

it.each(['songs', 'completions'])('cancels a stalled iOS search for %s', async (kind) => {
  const client = await getDiscoveryClient('public');
  vi.useFakeTimers();
  const abort = vi.fn();
  const fetch = vi.fn((_url: URL, { signal }: RequestInit) => new Promise<Response>((_, reject) => {
    signal!.addEventListener('abort', () => {
      abort();
      reject(new DOMException('Aborted', 'AbortError'));
    });
  }));
  vi.stubGlobal('fetch', fetch);
  try {
    const request = kind === 'songs' ? client.search('아이유', { type: 'video' }) : client.getSearchSuggestions('아이유');
    const result = expect(request).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(kind === 'songs' ? 12_001 : 4_001);
    expect(abort).toHaveBeenCalledOnce();
    await result;
  } finally {
    vi.useRealTimers();
  }
});

it('reports a search denial without leaking the request URL or response body', async () => {
  const client = await getDiscoveryClient('public');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('not public', { status: 403 })));
  await expect(client.search('아이유', { type: 'video' })).rejects.toThrow('YouTube declined this search (HTTP 403).');
});

it.each([
  { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } },
  { playabilityStatus: { status: 'LOGIN_REQUIRED' } },
  { playabilityStatus: { status: 'UNPLAYABLE', reason: 'Sign in to confirm you’re not a bot' } },
])('stops radio and version fallbacks before the parser discards %j', async (data) => {
  const request = vi.fn(async () => new Response(JSON.stringify(data)));
  vi.stubGlobal('fetch', request);
  const client = await getDiscoveryClient('public');
  const { fetchAudioVersion, fetchRadio, fetchWatchNext } = await import('@/data/music/api');
  const music = vi.spyOn(await import('./innertube'), 'getMusicClient').mockResolvedValue(client);
  try {
    await expect(fetchRadio('abcdefghijk')).rejects.toThrow(/declined/);
    expect(request).toHaveBeenCalledTimes(1);
    await expect(fetchAudioVersion('abcdefghijk')).rejects.toThrow(/declined/);
    expect(request).toHaveBeenCalledTimes(2);
    await expect(fetchWatchNext('abcdefghijk', false)).rejects.toThrow(/declined/);
    expect(request).toHaveBeenCalledTimes(3);
  } finally {
    music.mockRestore();
  }
});
