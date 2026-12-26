// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { searchSongs } from '@/data/music/api';
import { useSpotifyRows } from './queries';

const { call } = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/extension/bridge', () => ({ getBridge: () => ({ call }) }));
vi.mock('@/extension/useSpotifyAuth', () => ({
  useSpotifyAuth: () => ({ state: 'ready', auth: { signedIn: true, user: { name: 'tester' } } }),
}));
vi.mock('@/data/music/api', () => ({ searchSongs: vi.fn() }));

function Rows() {
  const rows = useSpotifyRows('playlist');
  return <button onClick={rows.retry}>{rows.status}:{rows.matching}</button>;
}

it('stops matching after a YouTube denial across pages and remounts until explicit retry', async () => {
  const tracks = Array.from({ length: 10 }, (_, i) => ({
    id: String(i), title: `Song ${i}`, artist: 'Artist', album: null, durationMs: 200000, imageUrl: null,
  }));
  let finishPage!: () => void;
  let denyLate!: (error: Error) => void;
  call.mockResolvedValueOnce({ items: tracks.slice(0, 8), raw: 8, total: 10 })
    .mockImplementationOnce(() => new Promise((resolve) => {
      finishPage = () => resolve({ items: tracks.slice(8), raw: 2, total: 10 });
    }));
  vi.mocked(searchSongs).mockRejectedValueOnce(new Error('HTTP 429'))
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { denyLate = reject; }))
    .mockRejectedValueOnce(new Error('HTTP 503'))
    .mockResolvedValue([]);

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Rows />));
    expect(searchSongs).toHaveBeenCalledTimes(6);
    await act(async () => finishPage());
    await act(async () => root.render(null));
    await act(async () => root.render(<Rows />));
    expect(host.textContent).toBe('error:6');
    expect(searchSongs).toHaveBeenCalledTimes(6);

    await act(async () => host.querySelector('button')!.click());
    await act(async () => denyLate(new Error('HTTP 403')));
    expect(host.textContent).toBe('ready:0');
    expect(searchSongs).toHaveBeenCalledTimes(12); // 10 songs plus the two refused requests.
    expect(call).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
