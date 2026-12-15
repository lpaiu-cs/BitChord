// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Schedule = { endsAt: number | null; afterTrack: boolean };
const off = { endsAt: null, afterTrack: false };
let native: Schedule;
let stopAfterTrack: (() => void) | null;
const sleepTimer = vi.fn(async (state?: Schedule) => {
  if (state) native = state;
  return native;
});
const pauseForSleep = vi.fn();

vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/state/player', () => ({
  pauseForSleep,
  setSleepGain: vi.fn(),
  setStopAfterTrack: (callback: (() => void) | null) => { stopAfterTrack = callback; },
}));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.clearAllMocks();
  native = off;
  stopAfterTrack = null;
  vi.stubGlobal('bitchordIOS', { sleepTimer });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('resumes the same deadline after WebKit restarts and never pauses a later Control Center play', async () => {
  const first = await import('./sleepTimer');
  first.startSleepTimer(5);
  const endsAt = Date.now() + 300_000;
  expect(native).toEqual({ endsAt, afterTrack: false });

  vi.clearAllTimers();
  vi.resetModules();
  vi.advanceTimersByTime(120_000);
  const fresh = await import('./sleepTimer');
  await fresh.restoreIosSleepTimer();
  expect(fresh.useSleepTimer.getState().endsAt).toBe(endsAt);
  expect(sleepTimer).toHaveBeenLastCalledWith();
  native = off; // AVPlayer has paused. The listener can press Play before JS wakes.
  vi.advanceTimersByTime(181_000);
  expect(fresh.useSleepTimer.getState().endsAt).toBeNull();
  expect(pauseForSleep).not.toHaveBeenCalled();
  expect(sleepTimer).toHaveBeenCalledTimes(2);
});

it('restores the after-track callback before reconnect and ignores completion from an old timer', async () => {
  native = { endsAt: null, afterTrack: true };
  const clock = await import('./sleepTimer');
  await clock.restoreIosSleepTimer();
  expect(clock.useSleepTimer.getState().afterTrack).toBe(true);
  const old = stopAfterTrack!;
  clock.startSleepTimer(15);
  old();
  expect(clock.useSleepTimer.getState().endsAt).toBe(Date.now() + 900_000);
  expect(native).toEqual({ endsAt: Date.now() + 900_000, afterTrack: false });
  expect(stopAfterTrack).toBeNull();

  clock.sleepAfterThisSong();
  expect(native).toEqual({ endsAt: null, afterTrack: true });
  clock.cancelSleepTimer();
  expect(native).toEqual(off);
  expect(stopAfterTrack).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it('does not let a late native snapshot rearm a timer after Cancel', async () => {
  const clock = await import('./sleepTimer');
  sleepTimer.mockResolvedValueOnce({ endsAt: null, afterTrack: true });
  const restoring = clock.restoreIosSleepTimer();
  clock.cancelSleepTimer();
  await restoring;
  expect(clock.useSleepTimer.getState()).toMatchObject(off);
  expect(stopAfterTrack).toBeNull();
});

it('falls back to a single page pause when the native clock is unavailable', async () => {
  const clock = await import('./sleepTimer');
  sleepTimer.mockRejectedValueOnce(new Error('unknown handler'));
  clock.startSleepTimer(5);
  await vi.advanceTimersByTimeAsync(301_000);
  expect(pauseForSleep).toHaveBeenCalledTimes(1);
  expect(clock.useSleepTimer.getState()).toMatchObject(off);
});
