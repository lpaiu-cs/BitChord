// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { getDiscoveryClient } from './innertube';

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
