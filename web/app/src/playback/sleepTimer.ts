import { create } from 'zustand';
import { config } from '@/config';
import { getPlayhead, pauseForSleep, setSleepGain, setStopAfterTrack, usePlayer } from '@/state/player';
import { trackLog } from '@/playback/trackLog';

/**
 * The phone's sleep timer (SleepTimer.kt): pause after so many minutes, or at
 * the end of the playing song, optionally fading the last 30 seconds out.
 * The fade rides on the player's volume (setSleepGain), so the volume slider
 * stays where the listener left it and comes back once playback has paused.
 */

/** SleepTimer.FADE_OUT_DURATION_MS. */
export const SLEEP_FADE_MS = 30_000;
export const SLEEP_PRESETS = [5, 15, 30, 45, 60] as const;
export const CUSTOM_MIN = 5;
export const CUSTOM_MAX = 240;
export const CUSTOM_STEP = 5;

const PREFS_KEY = 'bitchord:sleep-timer';
const TICK_MS = 250;

interface SleepTimerState {
  /** When the timer pauses playback (epoch ms), or null. */
  endsAt: number | null;
  /** Pausing at the end of the playing song instead. */
  afterTrack: boolean;
  /** AppSettings.sleepTimerFadeOut: on by default, as on the phone. */
  fadeOut: boolean;
  /** The Custom row's last length, in minutes. */
  customMinutes: number;
}

function loadPrefs(): Pick<SleepTimerState, 'fadeOut' | 'customMinutes'> {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<SleepTimerState>;
    return {
      // iOS doesn't let a page set the volume: there is no fade to draw.
      fadeOut: !config.ios && (saved.fadeOut ?? true),
      customMinutes: typeof saved.customMinutes === 'number' ? clampCustom(saved.customMinutes) : 90,
    };
  } catch {
    return { fadeOut: !config.ios, customMinutes: 90 };
  }
}

function savePrefs() {
  const { fadeOut, customMinutes } = useSleepTimer.getState();
  localStorage.setItem(PREFS_KEY, JSON.stringify({ fadeOut, customMinutes }));
}

export const clampCustom = (minutes: number) =>
  Math.min(CUSTOM_MAX, Math.max(CUSTOM_MIN, Math.round(minutes / CUSTOM_STEP) * CUSTOM_STEP));

export const useSleepTimer = create<SleepTimerState>()(() => ({ endsAt: null, afterTrack: false, ...loadPrefs() }));

type Schedule = Pick<SleepTimerState, 'endsAt' | 'afterTrack'>;
interface SleepBridge {
  sleepTimer(schedule?: Schedule): Promise<Schedule>;
}

function sleepBridge(): SleepBridge | undefined {
  if (!config.ios || typeof window === 'undefined') return;
  const bridge = (window as Window & { bitchordIOS?: SleepBridge }).bitchordIOS;
  return typeof bridge?.sleepTimer === 'function' ? bridge : undefined;
}

let generation = 0;
let nativeClock = false;
let ticker: ReturnType<typeof setInterval> | null = null;
let alarm: ReturnType<typeof setTimeout> | null = null;

function stopClock() {
  if (ticker) clearInterval(ticker);
  if (alarm) clearTimeout(alarm);
  ticker = null;
  alarm = null;
}

function run() {
  stopClock();
  const { endsAt, fadeOut } = useSleepTimer.getState();
  if (fadeOut) {
    ticker = setInterval(tick, TICK_MS);
    tick();
  } else if (endsAt !== null) {
    // Nothing to fade, so nothing to do until the end: wake once, then
    // (woken early) again. "After this song" waits on the player's own end.
    alarm = setTimeout(() => (Date.now() >= endsAt ? tick() : run()), Math.max(0, endsAt - Date.now()) + 50);
  }
}

/** An equal-power curve: the fade sounds even rather than dropping away at the end. */
const fadeGain = (remainingMs: number) =>
  remainingMs >= SLEEP_FADE_MS ? 1 : Math.sin((Math.max(0, remainingMs) / SLEEP_FADE_MS) * (Math.PI / 2));

function tick() {
  const { endsAt, afterTrack, fadeOut } = useSleepTimer.getState();
  if (endsAt !== null) {
    const remaining = endsAt - Date.now();
    if (remaining <= 0) {
      trackLog.i('sleep timer: pausing');
      // A late JS alarm must never pause a fresh Play from Control Center.
      // With AVPlayer the clock here is only for the menu's countdown.
      if (!nativeClock) pauseForSleep();
      finish();
      return;
    }
    setSleepGain(fadeOut ? fadeGain(remaining) : 1);
    return;
  }
  if (afterTrack) {
    const head = getPlayhead();
    const duration = usePlayer.getState().nowPlaying?.durationSec ?? 0;
    if (!fadeOut || !head || !duration) {
      setSleepGain(1);
      return;
    }
    setSleepGain(fadeGain((duration - head.sec) * 1000));
    return;
  }
  finish();
}

/** Clears the timer; the fade lifts once the pause has landed, so the next play is at full volume. */
function finish() {
  // AVPlayer consumes its own timer. A late page update must not disarm it.
  schedule({ endsAt: null, afterTrack: false }, false);
  setTimeout(() => {
    if (!useSleepTimer.getState().endsAt && !useSleepTimer.getState().afterTrack) setSleepGain(1);
  }, 400);
}

function schedule(state: Schedule, notifyNative = true) {
  const version = ++generation;
  const bridge = sleepBridge();
  nativeClock = !!bridge;
  useSleepTimer.setState(state);
  setStopAfterTrack(state.afterTrack ? () => {
    // Preparing the next paused song can outlive a change of timer.
    if (version !== generation) return;
    trackLog.i('sleep timer: stopped after the song');
    finish();
  } : null);
  if (bridge && notifyNative) {
    void bridge.sleepTimer(state).catch(() => {
      if (version !== generation) return;
      nativeClock = false;
      trackLog.w('sleep timer: native clock unavailable, using the page clock');
    });
  }
  if (state.endsAt !== null || state.afterTrack) run();
  else stopClock();
}

/** Restore before attaching AVPlayer. A cold launch has no native session,
 * so it cannot inherit an old timer from a previous listening session. */
export async function restoreIosSleepTimer(): Promise<void> {
  const bridge = sleepBridge();
  if (!bridge || generation !== 0) return;
  try {
    const saved = await bridge.sleepTimer();
    if (generation !== 0 || (!saved.afterTrack && saved.endsAt === null)) return;
    schedule(saved, false);
  } catch {
    trackLog.w('sleep timer: could not restore the native clock');
  }
}

export function startSleepTimer(minutes: number): void {
  schedule({ endsAt: Date.now() + minutes * 60_000, afterTrack: false });
  trackLog.i(`sleep timer: ${minutes} min`);
}

export function sleepAfterThisSong(): void {
  schedule({ endsAt: null, afterTrack: true });
  trackLog.i('sleep timer: after this song');
}

export function cancelSleepTimer(): void {
  schedule({ endsAt: null, afterTrack: false });
  setSleepGain(1);
}

export function setSleepFadeOut(on: boolean): void {
  useSleepTimer.setState({ fadeOut: on });
  savePrefs();
  if (!on) setSleepGain(1);
  // A timer under way keeps its end, on the clock the fade needs (or doesn't).
  const { endsAt, afterTrack } = useSleepTimer.getState();
  if (endsAt !== null || afterTrack) run();
}

export function setCustomMinutes(minutes: number): void {
  useSleepTimer.setState({ customMinutes: clampCustom(minutes) });
  savePrefs();
}

/** "1 h 30 min", "45 min". */
export function sleepDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m} min`;
  return m ? `${h} h ${m} min` : h === 1 ? '1 hour' : `${h} hours`;
}

/** "12:04" left, for the menu's row while a timer runs. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}
