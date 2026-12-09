/** What the iOS app (ios/) offers the page, through its injected script (web/ios-bridge/src/page.ts). */
interface IOSApp {
  hold(seconds?: number): void;
  release(): void;
}

const app: IOSApp | null =
  typeof window !== 'undefined' ? ((window as { bitchordIOS?: IOSApp }).bitchordIOS ?? null) : null;

/** How long one hold lasts; the next event that needs one renews it. */
const HOLD_SEC = 25;
/** Asks for the hold this long before a track ends, so it's in place when the gap starts. */
const AHEAD_SEC = 12;

/**
 * Keeps the iOS app running across the gap between two songs. iOS suspends an
 * app in the background once its audio stops, and the page that would load
 * the next track goes with it; so the app asks for a moment (a background
 * task) before a track ends, when it ends, stalls or fails, and when a skip
 * empties the element (the lock screen's next and previous), and lets go of
 * it once audio is playing again.
 */
export function holdAcrossGaps(audio: HTMLMediaElement): void {
  if (!app) return;
  const hold = () => app.hold(HOLD_SEC);
  for (const event of ['ended', 'stalled', 'waiting', 'error', 'emptied', 'loadstart'] as const) audio.addEventListener(event, hold);
  let heldAhead = false;
  audio.addEventListener('timeupdate', () => {
    const left = audio.duration - audio.currentTime;
    if (!heldAhead && Number.isFinite(left) && left > 0 && left <= AHEAD_SEC && !audio.paused) {
      heldAhead = true;
      hold();
    }
  });
  audio.addEventListener('playing', () => {
    heldAhead = false;
    app.release();
  });
}
