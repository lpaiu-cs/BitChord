// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

const { audio, seek } = vi.hoisted(() => ({
  audio: Object.assign(new EventTarget(), { duration: 506, currentTime: 63, paused: true }),
  seek: vi.fn(),
}));
vi.mock('@/state/player', () => {
  const state = { nowPlaying: { videoId: 'song', durationSec: 253 }, seek, status: 'paused' };
  return {
    getAudio: () => audio,
    getPlayhead: () => ({ sec: audio.currentTime, paused: audio.paused }),
    getMixBeat: () => null,
    usePlayer: Object.assign((pick: (s: typeof state) => unknown) => pick(state), { getState: () => state }),
  };
});

it('uses the same iOS duration for the timestamps, accessible slider, keys and touch seek', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('bitchordIOS', {});
  const { useScrubber } = await import('./useScrubber');
  function Scrubber() {
    const { sliderProps, handlers, bar, remaining } = useScrubber();
    return <div {...sliderProps} {...handlers}><div ref={bar} /><span ref={remaining} /></div>;
  }
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    act(() => root.render(<Scrubber />));
    const slider = host.querySelector<HTMLElement>('[role=slider]')!;
    expect(slider.getAttribute('aria-valuetext')).toBe('1:03 of 4:13');
    expect(slider.textContent).toBe('-3:10');
    act(() => { slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
    expect(seek).toHaveBeenCalledWith(68);
    slider.setPointerCapture = vi.fn();
    slider.getBoundingClientRect = () => new DOMRect(20, 0, 300, 44);
    for (const type of ['pointerdown', 'pointerup']) {
      act(() => { slider.dispatchEvent(new PointerEvent(type, { clientX: 95, bubbles: true })); });
    }
    expect(seek).toHaveBeenLastCalledWith(63.25);

    const frame = vi.spyOn(window, 'requestAnimationFrame');
    audio.paused = false;
    audio.currentTime = 75;
    audio.dispatchEvent(new Event('timeupdate'));
    expect(slider.getAttribute('aria-valuetext')).toBe('1:15 of 4:13');
    expect(frame).not.toHaveBeenCalled();
    frame.mockRestore();
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('shows hours for long mixes without rounding up before each second', async () => {
  const { clock } = await import('./useScrubber');
  expect(clock(3599.99)).toBe('59:59');
  expect(clock(3600)).toBe('1:00:00');
  expect(clock(7313.85)).toBe('2:01:53');
  expect(clock(40000)).toBe('11:06:40');
});
