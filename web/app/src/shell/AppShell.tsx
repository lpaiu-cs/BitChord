import { Suspense, useEffect, useRef } from 'react';
import { resumeSession } from '@/party/listenTogether';
import { startPartySync } from '@/party/partySync';
import { useDiscordPresence } from '@/playback/discordPresence';
import { startHistoryReporting } from '@/playback/historyReporting';
import { startLivePresence } from '@/playback/livePresence';
import { getInnertube } from '@/playback/youtube/innertube';
import { audioBridge } from '@/playback/youtube/nativeAudio';
import { Outlet } from 'react-router';
import { PrefetchLink } from '@/components/PrefetchLink';
import { config } from '@/config';
import { useExtension } from '@/extension/useExtension';
import { metered } from '@/lib/connection';
import { isMobileBrowser } from '@/lib/platform';
import { useUi } from '@/state/ui';
import { startConfigSync } from '@/desktopConfigSync';
import { useDesktopPlaybackSync } from '@/desktopPlaybackSync';
import { useIosPlaybackSync } from '@/iosPlaybackSync';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import { Banner, bannerButtonClass } from './Banner';
import { MobileTopBar } from './MobileTopBar';
import { MobilePlayerBar } from './MobilePlayerBar';
import { PlayerBar } from './PlayerBar';
import { SidePanel } from './SidePanel';
import { Sidebar } from './Sidebar';
import { WindowControls } from './WindowControls';
import { AudioPipelineDialog } from './AudioPipelineDialog';
import { SongInfoDialog } from './SongInfoDialog';
import { Toaster } from '@/components/Toaster';
import { FullScreenPlayer } from './fullScreenLoader';
import { useRouteMemoryAndScroll } from './navigationMemory';
import { EdgeNavigation } from './EdgeNavigation';
import { usePhoneLayout } from './usePhoneLayout';

const mobile = isMobileBrowser();

/**
 * The app frame (report §1): glass sidebar, the scrolling page, the floating
 * player pill, the side panel, and the bottom band when there is one.
 */
/** Separate component so phase changes do not re-render the shell or active page. */
function FullScreenHost() {
  const mounted = useUi((s) => s.fullScreenPhase !== 'closed');
  if (!mounted) return null;
  return (
    <Suspense fallback={null}>
      <FullScreenPlayer />
    </Suspense>
  );
}
export function AppShell() {
  useKeyboardShortcuts();
  useDiscordPresence();
  // Listen Together: pick a party back up after a reload, and keep the player in step with it.
  // Not in the iOS app, which hides it (the party server turns its WebSocket away).
  useEffect(() => {
    if (config.ios) return;
    resumeSession();
    return startPartySync();
  }, []);
  // Plays into the account's YouTube Music history (Settings › Share Listening Activity).
  useEffect(() => startHistoryReporting(), []);
  // Counts this tab in the "listening now" figure beside the phone and PC apps.
  useEffect(() => startLivePresence(), []);
  // Desktop app: mirror settings into the user's Music folder config file.
  useEffect(() => startConfigSync(), []);
  // Desktop app: persist & restore last played track + timestamp (local or YouTube account).
  useDesktopPlaybackSync();
  useIosPlaybackSync();
  useEffect(() => {
    if (!config.ios) return;
    // Swift prepares its own visitor session. Only the legacy player needs
    // YouTube.js and the remote player script before the first selection.
    const warm = () => {
      if (document.hidden) return;
      if (!audioBridge()?.nativeQueue && navigator.onLine && !metered()) void getInnertube().catch(() => {});
      void import('@/playback/youtube/engine').catch(() => {});
    };
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(warm, { timeout: 1_000 });
      return () => cancelIdleCallback(id);
    }
    const timer = setTimeout(warm, 350);
    return () => clearTimeout(timer);
  }, []);
  const extension = useExtension();
  const bannerDismissed = useUi((s) => s.installBannerDismissed);
  const dismissBanner = useUi((s) => s.dismissInstallBanner);
  const phone = usePhoneLayout();

  const scrollRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useRouteMemoryAndScroll(scrollRef, contentRef);

  // Scale and dim the underlying page imperatively while the full-screen player or a modal is open.
  const canvasRef = useRef<HTMLDivElement>(null);
  const depthRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const apply = (phase: string, modalDepth: number) => {
      const canvas = canvasRef.current;
      const depth = depthRef.current;
      if (!canvas || !depth) return;
      const pushedBack = phase === 'open' || modalDepth > 0;
      const depthActive = phase !== 'closed' || modalDepth > 0;
      canvas.classList.toggle('bg-black', depthActive);
      depth.style.transition = pushedBack
        ? 'transform 0.48s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.36s ease-out'
        : 'transform 0.42s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.32s ease-out';
      depth.style.transform = pushedBack ? 'translate3d(0, 0, 0) scale(0.92)' : 'translate3d(0, 0, 0) scale(1)';
      depth.style.opacity = pushedBack ? '0.55' : '1';
      depth.style.borderRadius = depthActive ? '22px' : '0px';
    };
    const init = useUi.getState();
    apply(init.fullScreenPhase, init.modalDepth);
    return useUi.subscribe((s, prev) => {
      if (s.fullScreenPhase !== prev.fullScreenPhase || s.modalDepth !== prev.modalDepth) {
        apply(s.fullScreenPhase, s.modalDepth);
      }
    });
  }, []);

  let banner = null;
  if (mobile && !config.ios) {
    banner = (
      <Banner
        title="BitChord is better in the app."
        detail="Phone browsers can’t run the BitChord extension. The Android app has everything."
        action={
          <a className={bannerButtonClass} href={config.androidAppUrl} target="_blank" rel="noreferrer">
            Get the App
          </a>
        }
      />
    );
  } else if (extension.state === 'missing' && !bannerDismissed) {
    banner = (
      <Banner
        title="Play YouTube Music with the BitChord extension."
        detail="Playback, YouTube Music sign-in, Spotify and Discord need the extension. Addons and lyrics work without it."
        action={
          <PrefetchLink className={bannerButtonClass} to="/extension">
            Get the Extension
          </PrefetchLink>
        }
        onDismiss={dismissBanner}
      />
    );
  }

  return (
    <div className="grid h-full grid-rows-[minmax(0,1fr)_auto]">
      {/* Frameless window drag region for the desktop app. */}
      {config.desktop && (
        <div
          className="fixed inset-x-0 top-0 z-(--z-web-chrome) h-8"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        />
      )}
      <WindowControls />
      <div ref={canvasRef} className="relative min-h-0 overflow-hidden">
        <div
          ref={depthRef}
          className="absolute inset-0 origin-center overflow-hidden bg-page [contain:strict]"
          style={{
            transform: 'translate3d(0, 0, 0) scale(1)',
            opacity: 1,
            borderRadius: '0px',
            willChange: 'transform, opacity',
          }}
        >
          <Sidebar />
          <MobileTopBar />
          <main
            ref={scrollRef}
            id="scrollable-page"
            className="absolute inset-0 overflow-x-hidden overflow-y-auto overscroll-contain pl-(--web-navigation-width) will-change-[scroll-position] [contain:strict] [scrollbar-gutter:stable] data-tint:bg-(--page-tint) data-tint:transition-[background-color] data-tint:duration-300 data-tint:ease-in max-sm:pt-(--mobile-top-bar-height) max-sm:pl-0"
          >
            <div ref={contentRef} className="min-h-full pb-[calc(var(--player-pill-height)+var(--player-bottom-offset)+40px)]">
              <Outlet />
            </div>
          </main>
          {/* Fade page tint out into the app background as it approaches and passes under the sidebar. */}
          <div
            className="pointer-events-none absolute inset-y-0 left-0 z-(--z-default) w-(--web-navigation-width) bg-[linear-gradient(90deg_in_oklab,var(--pageBG)_0%,var(--pageBG)_12%,color-mix(in_oklab,var(--pageBG)_99.0%,transparent)_17.5%,color-mix(in_oklab,var(--pageBG)_96.2%,transparent)_23.0%,color-mix(in_oklab,var(--pageBG)_91.6%,transparent)_28.5%,color-mix(in_oklab,var(--pageBG)_85.4%,transparent)_34.0%,color-mix(in_oklab,var(--pageBG)_77.8%,transparent)_39.5%,color-mix(in_oklab,var(--pageBG)_69.1%,transparent)_45.0%,color-mix(in_oklab,var(--pageBG)_59.8%,transparent)_50.5%,color-mix(in_oklab,var(--pageBG)_50.0%,transparent)_56.0%,color-mix(in_oklab,var(--pageBG)_40.2%,transparent)_61.5%,color-mix(in_oklab,var(--pageBG)_30.9%,transparent)_67.0%,color-mix(in_oklab,var(--pageBG)_22.2%,transparent)_72.5%,color-mix(in_oklab,var(--pageBG)_14.6%,transparent)_78.0%,color-mix(in_oklab,var(--pageBG)_8.4%,transparent)_83.5%,color-mix(in_oklab,var(--pageBG)_3.8%,transparent)_89.0%,color-mix(in_oklab,var(--pageBG)_1.0%,transparent)_94.5%,transparent_100%)] max-sm:hidden"
            aria-hidden="true"
          />
          <SidePanel />
        </div>
        {config.ios && phone ? <MobilePlayerBar /> : <PlayerBar />}
      </div>
      {banner}
      <FullScreenHost />
      {config.ios && <EdgeNavigation />}
      <AudioPipelineDialog />
      <SongInfoDialog />
      <Toaster />
    </div>
  );
}








