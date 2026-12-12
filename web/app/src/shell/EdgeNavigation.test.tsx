// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commitsSwipe, EdgeNavigation } from './EdgeNavigation';

const { navigate, ui } = vi.hoisted(() => ({
  navigate: vi.fn(),
  ui: {
    modalDepth: 0, drawerOpen: false, fullScreen: false, fullScreenPhase: 'open', fullScreenPanel: '',
    setFullScreen: vi.fn(), setFullScreenPanel: vi.fn(), setDrawerOpen: vi.fn(),
  },
}));
vi.mock('react-router', () => ({ useNavigate: () => navigate, useLocation: () => ({ key: 'album' }) }));
vi.mock('@/state/ui', () => ({ useUi: { getState: () => ui } }));

const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.appendChild(host);
  history.replaceState({ idx: 2 }, '', '/album/palette');
  root = createRoot(host);
  act(() => root.render(<EdgeNavigation />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Object.assign(ui, { fullScreen: false, fullScreenPanel: '', drawerOpen: false, modalDepth: 0 });
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

// WKWebView may hand off scrolling and mark every touch non-cancelable.
function swipe(start = 3, end = 260, dy = 9, cancel = false, target: HTMLElement = host) {
  const touch = (type: string, clientX: number, clientY: number) => {
    const point = { clientX, clientY };
    target.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: false }), {
      touches: type === 'touchend' ? [] : [point], changedTouches: [point],
    }));
  };
  touch('touchstart', start, 200);
  touch('touchmove', end, 200 + dy);
  touch(cancel ? 'touchcancel' : 'touchend', end, 200 + dy);
}

it('pops one history entry from the left edge, even after native scrolling takes ownership', () => {
  swipe();
  expect(navigate).toHaveBeenCalledExactlyOnceWith(-1);
});

it('only goes forward from the right edge with a visible page and forward history', () => {
  const right = window.innerWidth - 4;
  vi.stubGlobal('history', { state: { idx: 2 }, length: 3 });
  swipe(right, right - 240);
  vi.stubGlobal('history', { state: { idx: 1 }, length: 3 });
  ui.fullScreen = true;
  swipe(right, right - 240);
  ui.fullScreen = false;
  expect(navigate).not.toHaveBeenCalled();
  swipe(right, right - 240);
  expect(navigate).toHaveBeenCalledExactlyOnceWith(1);
});

it('protects the page under the track menu while keeping back available after dismissal', () => {
  const menu = host.appendChild(document.createElement('div'));
  menu.setAttribute('role', 'menu');
  swipe();
  expect(navigate).not.toHaveBeenCalled();
  menu.remove();
  swipe();
  expect(navigate).toHaveBeenCalledExactlyOnceWith(-1);
});

it('dismisses only the top layer and never navigates the hidden page', () => {
  ui.drawerOpen = true;
  swipe();
  expect(ui.setDrawerOpen).toHaveBeenCalledExactlyOnceWith(false);
  ui.drawerOpen = false;
  ui.fullScreen = true;
  ui.fullScreenPanel = 'queue';
  swipe();
  expect(ui.setFullScreenPanel).toHaveBeenCalledExactlyOnceWith(null);
  expect(ui.setFullScreen).not.toHaveBeenCalled();
  ui.fullScreenPanel = '';
  swipe();
  expect(ui.setFullScreen).toHaveBeenCalledExactlyOnceWith(false);
  expect(navigate).not.toHaveBeenCalled();
});

it('leaves vertical scrolling, cancelled gestures, controls and dialogs alone', () => {
  swipe(45);
  swipe(3, 120, 260);
  swipe(3, 25);
  swipe(3, 250, 4, true);
  const slider = document.body.appendChild(document.createElement('div'));
  slider.setAttribute('role', 'slider');
  swipe(2, 290, 0, false, slider);
  slider.remove();
  ui.modalDepth = 1;
  swipe();
  expect(navigate).not.toHaveBeenCalled();
});

it('accepts deliberate pulls and quick flicks but lets a reversal or a small drift cancel', () => {
  expect(commitsSwipe(105, 0, 763)).toBe(true);
  expect(commitsSwipe(42, 0.75, 763)).toBe(true);
  expect(commitsSwipe(150, -0.8, 390)).toBe(false);
  expect(commitsSwipe(21, 0.9, 390)).toBe(false);
});
