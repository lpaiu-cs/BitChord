// @vitest-environment happy-dom
import { isBridgeRequest, okResponse } from '@bitchord/shared/bridge';
import { focusManager, onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePlaylist, useSearch } from '@/data/music/queries';
import { queryClient } from '@/lib/queryClient';
import { getDiscoveryClient } from '@/playback/youtube/innertube';
import { confirmedYtIdentity, ensureYtAuth, useYtAuth, ytAuthQueryKey } from './useYtAuth';

vi.mock('@/config', () => ({ config: { ios: true } }));
// Keep the real bridge deadlines, client selection, and query chain. Only
// replace the native reply and the remote YouTube responses.
vi.mock('youtubei.js/web', () => ({
  UniversalCache: class {},
  Platform: { shim: {} },
  Innertube: {
    create: async () => ({
      session: { context: { client: {} } },
      music: { search: async () => ({ contents: [{
        type: 'MusicCardShelf', title: { text: '아이유' }, subtitle: { text: 'Artist' },
        on_tap: { payload: { browseId: 'UCartist' } },
      }] }) },
    }),
  },
}));

vi.mock('@/data/music/youtube', () => ({
  youtubePlaylist: async () => {
    await getDiscoveryClient('current');
    return { page: { title: '밤편지', tracks: [] }, more: null };
  },
}));

let root: Root;
let host: HTMLDivElement;
let silent = false;
let calls: string[];

function Account() {
  const auth = useYtAuth();
  return <span>{auth.state}</span>;
}

function Results() {
  const search = useSearch('아이유');
  const playlist = usePlaylist('PLfixture');
  return <span>{search.data?.artists[0]?.title} {playlist.data?.pages[0]?.header?.title}</span>;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected network')));
  vi.useFakeTimers();
  host = document.createElement('div');
  root = createRoot(host);
  silent = false;
  calls = [];
  onlineManager.setOnline(false);
  vi.spyOn(window, 'postMessage').mockImplementation((message: unknown) => {
    if (!isBridgeRequest(message)) return;
    calls.push(message.method);
    if (silent && message.method === 'yt.authState') return;
    const data = message.method === 'ping'
      ? okResponse<'ping'>(message.id, { protocol: 1, version: 'test', browser: 'chromium', capabilities: ['yt', 'yt.auth'] })
      : okResponse<'yt.authState'>(message.id, {
          signedIn: false, browserSignedIn: false, connected: true, accounts: [], active: null, problem: null,
        });
    window.dispatchEvent(new MessageEvent('message', { source: window, origin: window.location.origin, data }));
  });
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  onlineManager.setOnline(true);
  focusManager.setFocused(undefined);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount(account: boolean, results: boolean) {
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}>
      {account && <Account />}
      {results && <Results />}
    </QueryClientProvider>,
  ));
  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
  await vi.dynamicImportSettled();
  await act(async () => { await vi.advanceTimersByTimeAsync(20); });
}

it.each([false, true])('loads the catalog and playlist with a stale offline flag (account observer %s)', async (account) => {
  await mount(account, true);
  expect(calls).toEqual(['ping', 'yt.authState']);
  expect(host.textContent).toContain('아이유 밤편지');
  expect(confirmedYtIdentity()).toBe('anonymous');
});

it.each([false, true])('settles an offline auth timeout without confirming an unknown identity (observer %s)', async (account) => {
  silent = true;
  await mount(account, !account);
  focusManager.setFocused(false);
  const result = expect(ensureYtAuth()).rejects.toMatchObject({ code: 'timeout' });
  await act(async () => { await vi.advanceTimersByTimeAsync(20_100); });
  expect(queryClient.getQueryState(ytAuthQueryKey)).toMatchObject({ status: 'error', fetchStatus: 'idle' });
  await result;
  expect(calls).toEqual(['ping', 'yt.authState']);
  expect(confirmedYtIdentity()).toBeNull();
});
