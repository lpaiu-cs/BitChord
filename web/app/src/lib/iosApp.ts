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

/** AVFoundation can report roughly twice the duration of a YouTube AAC file.
 * Use the same end for the timeline, seeking, Media Session and gap handling. */
export function playbackDuration(mediaSec: number | undefined, knownSec: number): number {
  const media = mediaSec && Number.isFinite(mediaSec) && mediaSec > 0 ? mediaSec : 0;
  if (!Number.isFinite(knownSec) || knownSec <= 0) return media;
  return app && media ? Math.min(media, knownSec) : media || knownSec;
}

/**
 * Keeps the iOS app running across the gap between two songs. iOS suspends an
 * app in the background once its audio stops, and the page that would load
 * the next track goes with it; so the app asks for a moment (a background
 * task) before a track ends, during playback recovery, and when a skip
 * empties the element (the lock screen's next and previous), and lets go of
 * it once audio is playing again. Only the element in front asks: the other
 * one emptying as it's stopped is no gap. The player calls the returned
 * release function on an intentional pause. The element's own pause event
 * also fires during a failed URL refresh, when we still need the task.
 *
 * The end is the earlier of the element's own length and [knownSec], the
 * length YouTube gave, since AVFoundation may read a file as longer than it
 * is (the player ends it a little past YouTube's; state/player.ts).
 */
export function holdAcrossGaps(audio: HTMLMediaElement, { inFront, knownSec }: { inFront: () => boolean; knownSec: () => number }): (() => void) | undefined {
  if (!app) return;
  const hold = () => {
    if (inFront()) app.hold(HOLD_SEC);
  };
  for (const event of ['ended', 'error', 'emptied', 'loadstart'] as const) audio.addEventListener(event, hold);
  // HLS often stops downloading while there's still plenty to play. Only
  // ask once when playback runs out of data, so watchIosBuffering can
  // request a new URL if the native player doesn't resume on its own.
  let heldForBuffer = false;
  const buffering = () => {
    if (heldForBuffer || !inFront() || audio.paused || audio.ended || audio.error) return;
    if (audio.readyState >= audio.HAVE_FUTURE_DATA) return;
    heldForBuffer = true;
    app.hold(HOLD_SEC);
  };
  audio.addEventListener('stalled', buffering);
  audio.addEventListener('waiting', buffering);
  let heldAhead = false;
  audio.addEventListener('timeupdate', () => {
    const duration = playbackDuration(audio.duration, knownSec());
    if (!duration) return;
    const left = duration - audio.currentTime;
    // A seek back from the last seconds: the next approach asks again.
    if (left > AHEAD_SEC) heldAhead = false;
    else if (!heldAhead && left > 0 && !audio.paused) {
      heldAhead = true;
      hold();
    }
  });
  const release = () => {
    heldForBuffer = false;
    heldAhead = false;
    if (inFront()) app.release();
  };
  audio.addEventListener('playing', release);
  return release;
}
