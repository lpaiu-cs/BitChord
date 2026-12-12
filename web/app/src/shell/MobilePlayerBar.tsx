import { RotateCcw } from 'lucide-react';
import { useRef } from 'react';
import { ForwardIcon, PlayPauseIcon } from '@/components/icons/Transport';
import { Artwork } from '@/components/music/Artwork';
import { PillLoader } from '@/components/PillLoader';
import { usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { preloadFullScreenPlayer } from './fullScreenLoader';
import { useScrubber } from './useScrubber';

const button = 'grid size-11 shrink-0 place-items-center rounded-full text-primary disabled:opacity-40';

/**
 * The iOS app's player on a phone held upright, where the floating pill
 * (PlayerBar) doesn't fit and hides itself. The web player sends phones to
 * the Android app instead, so this exists for the iOS app only: the track,
 * play/pause and next, and a tap anywhere else opens the full-screen player,
 * where everything else is.
 */
export function MobilePlayerBar() {
  const nowPlaying = usePlayer((s) => s.nowPlaying);
  const playing = usePlayer((s) => s.status === 'playing');
  const loading = usePlayer((s) => s.status === 'loading' || s.status === 'buffering');
  // Why a track stopped: the pill's LCD says it on wider screens, and this bar is all a phone has.
  const error = usePlayer((s) => (s.status === 'error' ? s.error : null));
  const hasNext = usePlayer((s) => s.index + 1 < s.queue.length || s.repeat !== 'off' || (s.autoplay && s.index >= 0));
  const nextPulse = usePlayer((s) => s.nextPulse);
  const fullScreenClosed = useUi((s) => s.fullScreenPhase === 'closed');
  // The drawer's last rows (sign-in, Settings) sit where the bar is, and the
  // drawer can't rise above it from inside the page's scaled layer.
  const drawerOpen = useUi((s) => s.drawerOpen);
  const setFullScreen = useUi((s) => s.setFullScreen);
  const { togglePlay, next } = usePlayer.getState();
  const { bar } = useScrubber(!fullScreenClosed || drawerOpen);
  const start = useRef<{ x: number; y: number; id: number } | null>(null);

  if (!nowPlaying || drawerOpen) return null;
  return (
    <div
      className={`absolute inset-x-2 bottom-2 z-[calc(var(--z-web-chrome)-1)] sm:hidden ${fullScreenClosed ? '' : 'invisible'}`}
      role="region"
      aria-label="Player"
    >
      <div data-player-pill="mobile" className="glass-pill relative flex h-(--player-pill-height) items-center gap-1 overflow-hidden rounded-[16px] ps-2 pe-1">
        <button
          className="flex h-full min-w-0 flex-1 touch-none items-center gap-3 text-start"
          aria-label={`Open player: ${nowPlaying.title}, ${error ?? nowPlaying.artist}`}
          onPointerDown={(e) => {
            void preloadFullScreenPlayer();
            start.current = e.isPrimary && e.pointerType === 'touch' ? { x: e.clientX, y: e.clientY, id: e.pointerId } : null;
          }}
          onPointerCancel={() => { start.current = null; }}
          onPointerUp={(e) => {
            const from = start.current;
            start.current = null;
            if (from?.id !== e.pointerId) return;
            const rise = from.y - e.clientY;
            if (rise > 32 && rise > Math.abs(from.x - e.clientX) * 1.25) setFullScreen(true);
          }}
          onClick={() => setFullScreen(true)}
        >
          <span data-pill-artwork className="size-10 shrink-0">
            <Artwork src={nowPlaying.artworkUrl} displayWidth={40} radius="var(--radius-artwork-small)" eager />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="truncate type-body-emphasized text-primary">{nowPlaying.title}</span>
            {error ? (
              <span className="truncate type-callout text-key" role="status">
                {error}
              </span>
            ) : (
              <span className="truncate type-callout text-secondary">{nowPlaying.artist}</span>
            )}
          </span>
        </button>
        <button className={button} aria-label={error ? 'Retry playback' : loading ? 'Loading' : playing ? 'Pause' : 'Play'} onClick={togglePlay}>
          {error ? <RotateCcw size={21} /> : loading ? <PillLoader size={22} /> : <PlayPauseIcon playing={playing} size={28} />}
        </button>
        <button className={button} disabled={!hasNext} aria-label="Next" onClick={next}>
          <ForwardIcon size={26} pulse={nextPulse} />
        </button>
        <div className="pointer-events-none absolute inset-x-3 bottom-0 h-0.5 overflow-hidden rounded-[1px] bg-quaternary" aria-hidden="true">
          <div ref={bar} className="size-full origin-left [transform:scaleX(0)] bg-secondary" />
        </div>
      </div>
    </div>
  );
}
