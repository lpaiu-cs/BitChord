// @vitest-environment happy-dom
import { focusManager, onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { SearchConnectionError } from '@/playback/youtube/innertube';
import { queryClient } from '@/lib/queryClient';
import SearchPage from './SearchPage';

const { search, suggest, extension } = vi.hoisted(() => ({
  search: vi.fn(), suggest: vi.fn(), extension: vi.fn(),
}));
vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/extension/useExtension', () => ({ useExtension: extension }));
vi.mock('@/data/music/deviceHistory', () => ({ recordSearch: vi.fn() }));
vi.mock(import('@/playback/youtube/innertube'), async (importOriginal) => ({
  SearchConnectionError: (await importOriginal()).SearchConnectionError,
  getDiscoveryClient: vi.fn().mockImplementation(async () => ({ search, getSearchSuggestions: suggest })),
}));
vi.mock('@/components/music/TrackList', () => ({ TrackList: ({ tracks }: { tracks: Track[] }) => tracks[0]?.title }));

const song = { type: 'Video', video_id: 'abcdefghijk', title: { text: 'Through the Night' } };
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  extension.mockReturnValue({ state: 'present', extension: { info: { capabilities: ['yt'] } } });
  search.mockReset().mockResolvedValue({ results: [song] });
  suggest.mockResolvedValue(['아이유 밤편지']);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  queryClient.clear();
  onlineManager.setOnline(true);
  vi.useRealTimers();
  focusManager.setFocused(undefined);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(20); });
async function renderSearch() {
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/search?q=아이유+밤편지']}><SearchPage /></MemoryRouter>
    </QueryClientProvider>,
  ));
  await flush();
}

it.each(['bridge', 'online'])('loads songs and completions when the %s event is late', async (late) => {
  if (late === 'bridge') extension.mockReturnValue({ state: 'checking' });
  else onlineManager.setOnline(false);
  await renderSearch();
  expect(host.textContent).toContain('Through the Night');
  await act(async () => host.querySelector('input')!.focus());
  await act(async () => { await vi.advanceTimersByTimeAsync(180); });
  await flush();
  expect(host.querySelector('[role="option"]')?.textContent).toBe('아이유 밤편지');
});

it('submitting the same Korean query again retries a cached empty page', async () => {
  search.mockResolvedValueOnce({ results: [] });
  await renderSearch();
  expect(host.textContent).toContain('No results');
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
  expect(host.textContent).toContain('Through the Night');
  expect(search).toHaveBeenCalledTimes(2);
});

it('shows a failed retry of an empty search, then recovers on reconnect', async () => {
  search.mockResolvedValueOnce({ results: [] }).mockRejectedValueOnce(new SearchConnectionError('Network lost'));
  await renderSearch();
  onlineManager.setOnline(false);
  const retry = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === 'Try Again');
  expect(retry).toBeDefined();
  await act(async () => retry!.click());
  await flush();
  expect(host.textContent).toContain('Network lost');
  await act(async () => onlineManager.setOnline(true));
  await flush();
  expect(host.textContent).toContain('Through the Night');
});

it('shows a retry after a server refusal without silently trying the same request', async () => {
  search.mockRejectedValueOnce(new Error('YouTube declined this search (HTTP 403).'));
  await renderSearch();
  await act(async () => {
    onlineManager.setOnline(false);
    focusManager.setFocused(false);
    onlineManager.setOnline(true);
    focusManager.setFocused(true);
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(search).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('HTTP 403');
  await act(async () => host.querySelector<HTMLElement>('[role="alert"] ~ button')!.click());
  await flush();
  expect(host.textContent).toContain('Through the Night');
});

it.each(['online', 'focus'])('recovers a transport failure on %s without reloading a successful search', async (event) => {
  const setActive = (v: boolean) => event === 'online' ? onlineManager.setOnline(v) : focusManager.setFocused(v);
  search.mockRejectedValueOnce(new SearchConnectionError('Network lost'));
  setActive(false);
  await renderSearch();
  expect(host.textContent).toContain('Network lost');
  await act(async () => setActive(true));
  await flush();
  expect(host.textContent).toContain('Through the Night');
  await act(async () => { setActive(false); setActive(true); });
  await flush();
  expect(search).toHaveBeenCalledTimes(2);
});

it('hides old completions as soon as a Korean query changes, even when typeahead fails', async () => {
  await renderSearch();
  const input = host.querySelector('input')!;
  await act(async () => input.focus());
  await act(async () => { await vi.advanceTimersByTimeAsync(180); });
  await flush();
  expect(host.querySelector('[role="option"]')?.textContent).toBe('아이유 밤편지');
  suggest.mockRejectedValueOnce(new Error('Unavailable'));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '악뮤');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(host.querySelector('[role="option"]')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(180); });
  await flush();
  expect(host.querySelector('[role="option"]')).toBeNull();
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
  expect(search).toHaveBeenLastCalledWith('악뮤', { type: 'video' });
});
