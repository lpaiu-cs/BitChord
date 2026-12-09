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
 * it once audio is playing again. Only the element in front asks: the other
 * one emptying as it's stopped is no gap.
 *
 * The end is the earlier of the element's own length and [knownSec], the
 * length YouTube gave, since AVFoundation may read a file as longer than it
 * is (the player ends it a little past YouTube's; state/player.ts).
 */
export function holdAcrossGaps(audio: HTMLMediaElement, { inFront, knownSec }: { inFront: () => boolean; knownSec: () => number }): void {
  if (!app) return;
  const hold = () => {
    if (inFront()) app.hold(HOLD_SEC);
  };
  for (const event of ['ended', 'stalled', 'waiting', 'error', 'emptied', 'loadstart'] as const) audio.addEventListener(event, hold);
  let heldAhead = false;
  audio.addEventListener('timeupdate', () => {
    const own = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Infinity;
    const known = knownSec();
    const left = Math.min(own, known > 0 ? known : Infinity) - audio.currentTime;
    if (!Number.isFinite(left)) return;
    // A seek back from the last seconds: the next approach asks again.
    if (left > AHEAD_SEC) heldAhead = false;
    else if (!heldAhead && left > 0 && !audio.paused) {
      heldAhead = true;
      hold();
    }
  });
  audio.addEventListener('playing', () => {
    heldAhead = false;
    if (inFront()) app.release();
  });
}
