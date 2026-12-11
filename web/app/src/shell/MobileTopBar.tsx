import { Menu, Search } from 'lucide-react';
import { config } from '@/config';
import { useLocation } from 'react-router';
import { BackButton } from '@/components/BackButton';
import { PrefetchLink } from '@/components/PrefetchLink';
import { LogoMark } from '@/components/icons/LogoMark';
import { useUi } from '@/state/ui';
import { getLastSearchHref, scrollPageToTop } from './navigationMemory';

/** Below 484px the sidebar folds into this bar and a drawer (report §11). */
export function MobileTopBar() {
  const setDrawerOpen = useUi((s) => s.setDrawerOpen);
  const location = useLocation();
  const searching = location.pathname === '/search';
  return (
    <header className="hidden max-sm:absolute max-sm:inset-x-0 max-sm:top-0 max-sm:z-[calc(var(--z-web-chrome)-2)] max-sm:grid max-sm:h-(--mobile-top-bar-height) max-sm:grid-cols-[1fr_auto_1fr] max-sm:items-center max-sm:px-3.5 max-sm:glass-material">
      <div className="flex">
        {config.ios && location.pathname !== '/home' && (
          <BackButton variant="bar" fallback={location.pathname.startsWith('/settings/') ? '/settings' : '/home'} />
        )}
        <button className="grid size-11 shrink-0 place-items-center rounded-full" aria-label="Open menu" onClick={() => setDrawerOpen(true)}>
          <Menu size={22} strokeWidth={2} className="transition-colors duration-200 [color:var(--artist-icon,currentColor)]" />
        </button>
      </div>
      <PrefetchLink
        to="/home"
        state={{ restoreScroll: true }}
        className="inline-flex min-h-11 items-center gap-1.5 justify-self-center type-[700_16px/20px]"
        aria-label="BitChord, Home"
        onClick={(e) => {
          if (location.pathname === '/home') {
            e.preventDefault();
            scrollPageToTop();
          }
        }}
      >
        <LogoMark size={20} className="transition-colors duration-200 [color:var(--artist-icon,var(--systemPrimary))]" />
        <span>BitChord</span>
      </PrefetchLink>
      {config.ios ? (
        <PrefetchLink to={getLastSearchHref()} state={{ restoreScroll: true }}
          aria-label={searching ? 'Edit search' : 'Search'} className="grid size-11 place-items-center justify-self-end rounded-full"
          onClick={(e) => {
            if (!searching) return;
            e.preventDefault();
            const field = document.querySelector<HTMLInputElement>('main input[type="search"]');
            field?.focus();
            field?.select();
          }}>
          <Search size={21} />
        </PrefetchLink>
      ) : <span className="w-11" />}
    </header>
  );
}
