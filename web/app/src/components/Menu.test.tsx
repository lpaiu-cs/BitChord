// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { Menu, MenuItem } from './Menu';

vi.mock('@/config', () => ({ config: { ios: true } }));

it('keeps the menu backdrop through touch up and does not play the row when dismissed', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
  const host = document.body.appendChild(document.createElement('div'));
  const anchor = document.body.appendChild(document.createElement('button'));
  anchor.getBoundingClientRect = () => new DOMRect(300, window.innerHeight - 95, 44, 44);
  const root = createRoot(host);
  const play = vi.fn();
  const close = vi.fn();
  try {
    act(() => root.render(
      <div onClick={play}>
        <Menu anchor={anchor} onClose={close} label="Song actions">
          <MenuItem onSelect={vi.fn()}>Related songs</MenuItem>
        </Menu>
      </div>,
    ));
    const panel = document.querySelector<HTMLElement>('[role=menu]')!;
    expect(panel.style.bottom).toBe('51px');
    const backdrop = panel.previousElementSibling as HTMLElement;
    act(() => { panel.click(); });
    act(() => { backdrop.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', bubbles: true })); });
    expect(close).not.toHaveBeenCalled();
    act(() => { backdrop.click(); });
    expect(close).toHaveBeenCalledOnce();
    expect(play).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    anchor.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
