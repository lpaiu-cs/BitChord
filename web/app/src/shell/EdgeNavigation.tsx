import { ChevronLeft } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useUi } from '@/state/ui';

export const EDGE = 24;

/** A short flick or a deliberate drag. Let go after reversing to cancel. */
export function commitsSwipe(distance: number, velocity: number, extent: number): boolean {
  return velocity > -0.35 && (distance >= Math.min(96, extent * 0.24) || (distance >= 36 && velocity >= 0.48));
}

function actionAtEdge(back: boolean) {
  const ui = useUi.getState();
  if (ui.modalDepth || ui.audioPipelineOpen || document.querySelector('[role="menu"], [role="dialog"]:not([data-full-screen])')) return null;
  if (ui.drawerOpen) return back ? 'drawer' : null;
  if (ui.fullScreen) {
    if (!back || ui.fullScreenPhase !== 'open') return null;
    return ui.fullScreenPanel ? 'panel' : 'player';
  }
  if (ui.sidePanel) return back ? 'sidePanel' : null;
  const index: number = window.history.state?.idx ?? 0;
  if (!back) return index + 1 < window.history.length ? 'forward' : null;
  if (index > 0) return 'back';
  return location.pathname !== '/home' ? 'fallback' : null;
}

/** One gesture owns one layer. WebKit can cancel pointer events when a
 * scroll view takes over, but still delivers the original touches. */
export function EdgeNavigation() {
  const navigate = useNavigate();
  const { key } = useLocation();
  const hint = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const badge = hint.current!;
    let cancel: (() => void) | undefined;
    const start = (event: TouchEvent) => {
      cancel?.();
      if (event.touches.length !== 1) return;
      const { clientX: x, clientY: y } = event.touches[0]!;
      const width = window.innerWidth;
      const back = x <= EDGE;
      if (!back && x < width - EDGE) return;
      if ((event.target as Element).closest('input,textarea,[role="slider"],[contenteditable="true"]')) return;
      const action = actionAtEdge(back);
      if (!action) return;
      const direction = back ? 1 : -1;
      let active = false;
      let distance = 0;
      let last = event.timeStamp;
      let speed = 0;
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const clear = () => {
        window.removeEventListener('touchmove', move, true);
        window.removeEventListener('touchend', end, true);
        window.removeEventListener('touchcancel', clear, true);
        window.removeEventListener('blur', clear);
        badge.style.opacity = '0';
        cancel = undefined;
      };
      const move = (e: TouchEvent) => {
        if (e.touches.length !== 1) return clear();
        const finger = e.touches[0]!;
        const dx = (finger.clientX - x) * direction;
        const dy = Math.abs(finger.clientY - y);
        if (!active) {
          if (Math.max(Math.abs(dx), dy) < 6) return;
          if (dx < dy * 1.25) return clear();
          active = true;
          badge.style.left = back ? '0' : 'auto';
          badge.style.right = back ? 'auto' : '0';
          badge.style.top = `${Math.max(0, Math.min(y - 22, window.innerHeight - 44))}px`;
        }
        if (e.cancelable) e.preventDefault();
        const dt = Math.max(1, e.timeStamp - last);
        speed = (dx - distance) / dt;
        last = e.timeStamp;
        distance = dx;
        const ready = commitsSwipe(dx, speed, width);
        badge.style.opacity = ready ? '1' : '0.65';
        const offset = reduced ? 8 : Math.max(-44, Math.min(24, dx * 0.6 - 40));
        badge.style.transform = `translate3d(${direction * offset}px,0,0) scaleX(${direction})`;
      };
      const end = (e: TouchEvent) => {
        clear();
        if (!active || e.touches.length) return;
        if (e.cancelable) e.preventDefault();
        const dx = (e.changedTouches[0]!.clientX - x) * direction;
        if (dx < Math.abs(e.changedTouches[0]!.clientY - y) * 1.25) return;
        if (!commitsSwipe(dx, e.timeStamp - last > 90 ? 0 : speed, width) || actionAtEdge(back) !== action) return;
        const ui = useUi.getState();
        switch (action) {
          case 'panel': ui.setFullScreenPanel(null); break;
          case 'player': ui.setFullScreen(false); break;
          case 'drawer': ui.setDrawerOpen(false); break;
          case 'sidePanel': ui.closeSidePanel(); break;
          case 'back': void navigate(-1); break;
          case 'forward': void navigate(1); break;
          case 'fallback': void navigate(location.pathname.startsWith('/settings/') ? '/settings' : '/home', { replace: true }); break;
        }
      };
      cancel = clear;
      window.addEventListener('touchmove', move, { capture: true, passive: false });
      window.addEventListener('touchend', end, { capture: true, passive: false });
      window.addEventListener('touchcancel', clear, true);
      window.addEventListener('blur', clear);
    };
    window.addEventListener('touchstart', start, { capture: true, passive: true });
    return () => {
      window.removeEventListener('touchstart', start, true);
      cancel?.();
    };
  }, [key, navigate]);
  return (
    <div ref={hint} aria-hidden="true" className="pointer-events-none fixed z-(--z-contextual-menus) grid size-11 place-items-center rounded-full bg-thick-material text-primary opacity-0 shadow-lg transition-opacity duration-100 motion-reduce:transition-none">
      <ChevronLeft size={24} />
    </div>
  );
}
