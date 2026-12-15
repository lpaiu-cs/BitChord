// @vitest-environment happy-dom
import { focusManager, onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { playTrack } from '@/components/music/play';
import { SearchConnectionError } from '@/playback/youtube/innertube';
import { queryClient } from '@/lib/queryClient';
import SearchPage from './SearchPage';

const { search, suggest, extension, catalog } = vi.hoisted(() => ({
  search: vi.fn(), suggest: vi.fn(), extension: vi.fn(), catalog: vi.fn(),
}));
vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/extension/useExtension', () => ({ useExtension: extension, extensionQueryKey: ['extension', 'detect'] }));
vi.mock('@/data/music/deviceHistory', () => ({ recordSearch: vi.fn() }));
vi.mock(import('@/playback/youtube/innertube'), async (importOriginal) => ({
  SearchConnectionError: (await importOriginal()).SearchConnectionError,
  getDiscoveryClient: vi.fn().mockImplementation(async () => ({ search, getSearchSuggestions: suggest })),
  getMusicClient: vi.fn().mockImplementation(async () => ({ music: { search: catalog } })),
}));
vi.mock(import('@/components/music/play'), async (original) => ({ ...await original(), playTrack: vi.fn() }));
vi.mock('@/lib/platform', () => ({ isCoarsePointer: () => true }));

const song = { type: 'Video', video_id: 'abcdefghijk', title: { text: 'Through the Night' } };
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  extension.mockReturnValue({ state: 'present', extension: { info: { capabilities: ['yt'] } } });
  search.mockReset().mockResolvedValue({ results: [song] });
  catalog.mockReset().mockResolvedValue({ contents: [{
    type: 'MusicCardShelf', title: { text: '아이유' }, subtitle: { text: 'Artist' },
    on_tap: { payload: { browseId: 'UCartist' } },
  }] });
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
async function press(label: string) {
  const button = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === label);
  expect(button).toBeDefined();
  await act(async () => button!.click());
  await flush();
}

async function submit() {
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await flush();
}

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
  await submit();
  expect(host.textContent).toContain('Through the Night');
  expect(search).toHaveBeenCalledTimes(2);
});

it('shows a failed retry of an empty search, then recovers on reconnect', async () => {
  search.mockResolvedValueOnce({ results: [] }).mockRejectedValueOnce(new SearchConnectionError('Network lost'));
  await renderSearch();
  onlineManager.setOnline(false);
  await press('Try Again');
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
  await submit();
  expect(search).toHaveBeenLastCalledWith('악뮤', { type: 'video' });
});

it('keeps suggestions open when the field is refocused immediately after submitting', async () => {
  await renderSearch();
  const input = host.querySelector('input')!;
  await act(async () => input.focus());
  await act(async () => { await vi.advanceTimersByTimeAsync(180); });
  await flush();
  expect(host.querySelector('[role="option"]')).toBeTruthy();
  await submit();
  await act(async () => input.focus());
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await flush();
  expect(document.activeElement).toBe(input);
  expect(host.querySelector('[role="option"]')?.textContent).toBe('아이유 밤편지');
});

it.each(['Songs', 'Playlists'])('looks one page ahead for %s when the first page is filtered out', async (tab) => {
  const hit = tab === 'Songs' ? song : { type: 'Playlist', id: 'PLtest', title: { text: '아이유 모음' } };
  const next = vi.fn().mockResolvedValue({ results: [hit] });
  if (tab === 'Playlists') search.mockResolvedValueOnce({ results: [song] });
  search.mockResolvedValueOnce({ results: [{ ...song, is_live: true }], has_continuation: true, getContinuation: next });
  await renderSearch();
  if (tab === 'Playlists') await press(tab);
  expect(next).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain(hit.title.text);
  expect(host.textContent).not.toContain('No results');
});

it('waits for Show more after two empty pages and retries a failed continuation in place', async () => {
  const third = vi.fn().mockRejectedValueOnce(new Error('HTTP 403')).mockResolvedValue({ results: [song] });
  const second = vi.fn().mockResolvedValue({ results: [], has_continuation: true, getContinuation: third });
  search.mockResolvedValueOnce({ results: [], has_continuation: true, getContinuation: second });
  await renderSearch();
  expect(second).toHaveBeenCalledTimes(1);
  expect(third).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain('No results');
  await press('Show more');
  expect(host.textContent).toContain('HTTP 403');
  expect(host.textContent).not.toContain('No results');
  await press('Try Again');
  expect(third).toHaveBeenCalledTimes(2);
  expect(search).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('Through the Night');
});

it('stops at a confirmation prompt even when YouTube supplies a continuation', async () => {
  const next = vi.fn();
  search.mockResolvedValueOnce({
    results: [{ type: 'BackgroundPromo', cta_button: {}, title: { text: 'Sign in to confirm' } }],
    has_continuation: true, getContinuation: next,
  });
  await renderSearch();
  expect(host.textContent).toContain('Sign in to confirm');
  expect(next).not.toHaveBeenCalled();
  expect(search).toHaveBeenCalledTimes(1);
});

it('keeps loaded songs and shows the confirmation message when Show more is refused', async () => {
  const next = vi.fn().mockRejectedValue(new Error('Sign in to confirm'));
  search.mockResolvedValueOnce({ results: [song], has_continuation: true, getContinuation: next });
  await renderSearch();
  expect(next).not.toHaveBeenCalled();
  await press('Show more');
  expect(host.textContent).toContain('Through the Night');
  expect(host.textContent).toContain('Sign in to confirm');
  expect(next).toHaveBeenCalledTimes(1);
});

it('restarts an empty search without replaying past Show more requests', async () => {
  const third = vi.fn().mockResolvedValue({ results: [] });
  const second = vi.fn().mockResolvedValue({ results: [], has_continuation: true, getContinuation: third });
  search.mockResolvedValue({ results: [], has_continuation: true, getContinuation: second });
  await renderSearch();
  await press('Show more');
  expect(host.textContent).toContain('No results');
  await press('Try Again');
  expect(search).toHaveBeenCalledTimes(2);
  expect(second).toHaveBeenCalledTimes(2);
  expect(third).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('Show more');
});

it.each(['submit', 'button'])('retries a catalog with no visible artists or albums via %s', async (mode) => {
  catalog.mockResolvedValueOnce({ contents: [{
    type: 'MusicCardShelf', title: { text: 'Hidden song' }, on_tap: { payload: { videoId: 'abc123' } },
  }] });
  await renderSearch();
  await press('Artists & Albums');
  expect(host.textContent).toContain('No Results');
  expect(host.textContent).toContain('Try Again');
  if (mode === 'submit') await submit();
  else await press('Try Again');
  expect(host.querySelector('a[href="/artist/UCartist"]')?.textContent).toContain('아이유');
  await submit();
  expect(catalog).toHaveBeenCalledTimes(2);
});

it('lets the listener resubmit a rejected catalog search without automatically retrying it', async () => {
  catalog.mockRejectedValueOnce(new Error('HTTP 403'));
  await renderSearch();
  await press('Artists & Albums');
  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(catalog).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('HTTP 403');
  await submit();
  expect(catalog).toHaveBeenCalledTimes(2);
  expect(host.querySelector('a[href="/artist/UCartist"]')?.textContent).toContain('아이유');
});

it('plays the song from the stacked byline and keeps Open artist in the row menu', async () => {
  search.mockResolvedValueOnce({ results: [{ ...song, author: { name: '아이유', id: 'UCartist' } }] });
  await renderSearch();
  const byline = host.querySelector<HTMLElement>('[data-variant="playlist"] .type-callout.truncate')!;
  expect(byline.textContent).toBe('아이유');
  expect(byline.querySelector('a')).toBeNull();
  await act(async () => byline.click());
  expect(playTrack).toHaveBeenCalledTimes(1);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="More options for Through the Night"]')!.click());
  await flush();
  expect(document.querySelector('[role="menu"]')?.textContent).toContain('Open artist');
  expect(playTrack).toHaveBeenCalledTimes(1);
});
