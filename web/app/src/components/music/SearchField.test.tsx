// @vitest-environment happy-dom
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import { SearchField } from './SearchField';

vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/data/music/queries', () => ({ useSuggestions: () => ({}) }));
vi.mock('./Artwork', () => ({ Artwork: () => null }));
vi.mock('./links', () => ({ hrefFor: vi.fn() }));
vi.mock('./play', () => ({ playTrack: vi.fn(), toTrack: vi.fn() }));
vi.mock('./TrackMenu', () => ({ TrackMenu: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('keeps a Korean query entered as soon as the search field appears', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const submit = vi.fn();
  const text = '아이유 밤편지';
  const field = () => container.querySelector<HTMLInputElement>('input[type=search]')!;
  function Page({ initial }: { initial: string }) {
    // Simulate autofill or a very fast user before passive mount effects.
    useLayoutEffect(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), text);
      field().dispatchEvent(new Event('input', { bubbles: true }));
    }, []);
    return <SearchField initial={initial} onSearch={submit} />;
  }
  const show = (initial: string) => act(() => root.render(<MemoryRouter><Page initial={initial} /></MemoryRouter>));
  try {
    await show('');
    expect(field().value).toBe(text);
    await act(() => { container.querySelector('form')!.requestSubmit(); });
    expect(submit).toHaveBeenCalledWith(text);
    await show('이전 검색');
    expect(field().value).toBe('이전 검색');
  } finally {
    await act(() => root.unmount());
    container.remove();
  }
});
