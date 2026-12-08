/** What the iOS app (ios/) offers the page, through its injected script (web/ios-bridge/src/page.ts). */
interface IOSApp {
  hold(seconds?: number): void;
  release(): void;
}

const app: IOSApp | null =
  typeof window !== 'undefined' ? ((window as { bitchordIOS?: IOSApp }).bitchordIOS ?? null) : null;

/**
 * Keeps the iOS app running across the gap between two songs. iOS suspends an
 * app in the background once its audio stops, and the page that would load
 * the next track goes with it; so a track that ends or stalls asks for a
 * moment (a background task), and audio playing again lets go of it.
 */
export function holdAcrossGaps(audio: HTMLMediaElement): void {
  if (!app) return;
  for (const event of ['ended', 'stalled', 'waiting', 'error'] as const) audio.addEventListener(event, () => app.hold(25));
  audio.addEventListener('playing', () => app.release());
}
