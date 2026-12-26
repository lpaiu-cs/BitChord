import { useQueries } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { TrackLockup } from '@/components/music/Lockups';
import { Shelves, ShelfTitle, TrackShelf } from '@/components/music/ShelfView';
import { LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { useAccountHome, useHome, useLibrary, useYouTubeReady } from '@/data/music/queries';
import { config } from '@/config';
import { useRefreshYtAuth, useYtAuth } from '@/extension/useYtAuth';
import { isYouTubeAccessDenied, MusicMembershipNotice } from '@/playback/youtube/access';
import { useDeviceHistory } from '@/data/music/deviceHistory';
import { discoveryArtists, discoverTracks, listeningProfile } from '@/data/music/recommendations';
import { searchYouTubeVideos } from '@/data/music/youtube';
import { SearchConnectionError } from '@/playback/youtube/innertube';
import { usePlayer } from '@/state/player';
import type { Shelf, Track } from '@/data/music/types';
import { HomeSkeleton } from '@/skeletons/PageSkeletons';
import { ShelfSkeleton } from '@/skeletons/ShelfSkeleton';

const RECENT_TITLE = 'Recently Played';
const RECENT_LIMIT = 20;
const RECENT_SOURCE = { title: RECENT_TITLE, type: 'home' as const };

/**
 * The account's listening history, newest first, one row per song
 * (YtMusicRepository.recentlyPlayed): the first 20, signed in only. The same
 * query as Library's Recently Played, so either page warms the other.
 */
function useRecentlyPlayed(): Track[] {
  const history = useLibrary('recent');
  const first = history.data?.pages[0]?.data.tracks ?? [];
  const seen = new Set<string>();
  return first.filter((t) => !seen.has(t.videoId) && seen.add(t.videoId)).slice(0, RECENT_LIMIT);
}

/** YouTube Music's home feed, as Apple's Home: shelf after shelf, more as you scroll. */
export default function HomePage() {
  return config.ios ? <IOSHome /> : <MusicHome />;
}

function IOSHome() {
  const auth = useYtAuth();
  const refresh = useRefreshYtAuth();
  // A temporarily unconfirmed channel is not a guest. Don't start public
  // searches or reveal a previous profile during a focus recheck.
  if (auth.state === 'checking' || (auth.state === 'ready' && auth.refreshing)) return <HomeSkeleton />;
  if (auth.state === 'ready' && auth.signedSession !== null) {
    const channel = auth.confirmedIdentity ?? 'session:' + auth.signedSession;
    return <AccountHome key={channel} channel={channel} />;
  }
  if (auth.state === 'ready' && (auth.failed || auth.auth.problem || auth.auth.signedIn)) {
    return <DeviceHome localOnly retry={() => refresh.mutate()} checkingMusic={refresh.isPending}
      message="Check your YouTube sign-in to load recommendations." />;
  }
  return <DeviceHome />;
}

function AccountHome({ channel }: { channel: string }) {
  const busy = usePlayer((s) => s.status === 'loading' || s.status === 'buffering');
  const home = useAccountHome(channel, busy);
  // React Query clears the error as a retry starts. Keep the existing
  // shelves and the reason visible while the new request is in flight.
  const [retryFrom, setRetryFrom] = useState<Error | null>(null);
  if (home.data) {
    const youtube = home.data.pages[0]?.source === 'youtube';
    return (
      <>
        <PageHeader title="Home" />
        <p className="mx-(--body-gutter) mt-2 type-callout text-secondary">
          {youtube ? 'YouTube · Music feed' : 'YouTube Music'}
        </p>
        <FeedShelves home={home} busy={busy} youtubeFeed={youtube} />
      </>
    );
  }
  const error = home.error ?? retryFrom;
  if (!error) return <HomeSkeleton />;
  const offer = error instanceof MusicMembershipNotice;
  const denied = isYouTubeAccessDenied(error);
  const reason = offer ? 'YouTube Music returned a Premium offer. No YouTube music feed was available.'
    : denied ? 'YouTube declined the request. Check your account before trying again.'
    : /timed out/i.test(error.message) ? 'Recommendations took too long to load.'
    : 'Couldn’t load recommendations from YouTube Music or YouTube.';
  const message = home.errorUpdateCount > 1 ? `Retry ${home.errorUpdateCount - 1} · ${reason}` : reason;
  return <DeviceHome localOnly={denied} checkingMusic={home.isFetching} message={message} offer={offer}
    retry={() => {
      if (home.isFetching) return;
      setRetryFrom(error);
      void home.refetch({ cancelRefetch: false });
    }} />;
}

function DeviceHome({ localOnly = false, retry, checkingMusic, message, offer }: {
  localOnly?: boolean; retry?: () => void; checkingMusic?: boolean; message?: string; offer?: boolean;
}) {
  const { tracks, enabled, checking, listening, related, ratings, watchMatches } = useDeviceHistory();
  const profile = useMemo(() => listeningProfile(enabled ? tracks : [], listening, Date.now(), ratings, watchMatches),
    [enabled, tracks, listening, ratings, watchMatches]);
  // Give the local bridge a moment to identify the profile before starting
  // public playlist requests. A slow account check must not block browsing.
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (!checking) {
      setWaited(false);
      return;
    }
    const timer = setTimeout(() => setWaited(true), 600);
    return () => clearTimeout(timer);
  }, [checking]);
  if (checking && !waited) return <HomeSkeleton />;
  const personal = enabled && (profile.favorites.length > 0 || profile.replay.length > 0 || !!related?.length);
  return (
    <HomeFeed recent={tracks.slice(0, RECENT_LIMIT)} personal={personal} localOnly={localOnly}>
      {retry && (
        <div className="mx-(--body-gutter) mt-3 type-callout text-secondary">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-primary">{personal ? 'On-device picks' : 'Music unavailable'}</span>
            <button className="min-h-11 type-callout-emphasized text-key disabled:opacity-60"
              disabled={checkingMusic} onClick={retry}>{checkingMusic ? 'Checking…' : 'Retry YouTube Music'}</button>
          </div>
          <p role="status" aria-live="polite">
            {checkingMusic ? 'Checking YouTube Music…' : message}
            {offer && !checkingMusic && (
              <> <a className="font-semibold text-key" href="https://music.youtube.com/" target="_blank" rel="noreferrer">Open YouTube Music</a></>
            )}
          </p>
        </div>
      )}
      {personal && <DevicePicks profile={profile} related={related} localOnly={localOnly} />}
    </HomeFeed>
  );
}

function DevicePicks({ profile, related, localOnly }: {
  localOnly: boolean;
  profile: ReturnType<typeof listeningProfile>;
  related: ReturnType<typeof useDeviceHistory>['related'];
}) {
  const artists = localOnly ? [] : discoveryArtists(profile);
  const busy = usePlayer((s) => s.status === 'loading' || s.status === 'buffering');
  // Public artist names only. No signed search, track IDs, counters or
  // account history. A slow or failed artist never holds back another one.
  const searches = useQueries({
    queries: artists.map((artist) => ({
      // The account cache resets on channel switches. These results are
      // public and should never re-run an old profile's query on sign-out.
      queryKey: ['public', 'home-artist', artist],
      queryFn: async () => (await searchYouTubeVideos(artist + ' official audio')).data,
      // Loading a song toggles busy. Never turn the next play or a remount
      // into an implicit retry of a refused request.
      enabled: (q: { state: { error: unknown } }) => q.state.error ? q.state.error instanceof SearchConnectionError : !busy,
      staleTime: 30 * 60_000,
      gcTime: 30 * 60_000,
      networkMode: 'always' as const,
      retry: false,
      retryOnMount: false,
      refetchOnReconnect: (q: { state: { error: unknown } }) => !busy && q.state.error instanceof SearchConnectionError,
    })),
  });
  const discoveries = discoverTracks(profile, searches.map(({ data }, i) => ({ artist: artists[i]!, tracks: data ?? [] })), related);
  const inspiration = artists.filter((_, i) => searches[i]?.data?.some((song) => discoveries.some((t) => t.videoId === song.videoId)));
  const failed = searches.filter((q) => q.isError);
  const loading = searches.some((q) => q.isFetching);
  return (
    <>
      {discoveries.length > 0 ? (
        <TrackShelf title="For You" tracks={discoveries} source={{ type: 'home', title: 'For You' }}
          detail={inspiration.length ? 'Inspired by ' + inspiration.join(' and ') : 'From your recent listening'} />
      ) : loading ? <ShelfSkeleton kind="tracks" /> : failed.length > 0 ? (
        <div className="mx-(--body-gutter) mt-5 flex items-center justify-between gap-3 type-callout text-secondary">
          <span>Couldn’t load new picks.</span>
          <button className="min-h-11 type-callout-emphasized text-key" onClick={() => failed.forEach((q) => void q.refetch())}>
            Try Again
          </button>
        </div>
      ) : null}
      {profile.replay.length > 0 && (
        <TrackShelf title="Listen Again" tracks={profile.replay} source={{ type: 'home', title: 'Listen Again' }} />
      )}
    </>
  );
}

function MusicHome() {
  return <HomeFeed recent={useRecentlyPlayed()} />;
}

function HomeFeed({ recent, personal = false, localOnly = false, children }: {
  recent: Track[]; personal?: boolean; localOnly?: boolean; children?: ReactNode;
}) {
  const { missing } = useYouTubeReady();
  const [expanded, setExpanded] = useState(false);
  const browse = (!personal || expanded) && !localOnly;
  const home = useHome(browse);
  if (missing && !config.ios) {
    return (
      <>
        <PageHeader title="Home" />
        <NeedsExtension />
      </>
    );
  }
  if (browse && !home.data && !home.isError && !recent.length && !children) return <HomeSkeleton />;

  return (
    <>
      <PageHeader title="Home" />
      {children}
      {recent.length > 0 && <TrackShelf title={RECENT_TITLE} to="/library/recent" tracks={recent} source={RECENT_SOURCE} />}
      {localOnly ? null : !browse ? (
        <button className="mx-(--body-gutter) mt-6 min-h-11 type-body-emphasized text-key" onClick={() => setExpanded(true)}>
          Browse playlists
        </button>
      ) : home.isError && !home.data ? (
        <LoadError error={home.error} onRetry={() => void home.refetch()} />
      ) : home.data ? <FeedShelves home={home} hideRecent={recent.length > 0} /> : <ShelfSkeleton kind="square" />}
    </>
  );
}

// The regular YouTube music feed is usually a single long grid. Keep it
// scrollable vertically, joining adjacent pages without a second heading.
function YouTubeRows({ shelves }: { shelves: Shelf[] }) {
  const rows: Shelf[] = [];
  const seen = new Set<string>();
  for (const shelf of shelves) {
    const items = shelf.items.filter((item) => !seen.has(item.id) && seen.add(item.id));
    if (!items.length) continue;
    const before = rows.at(-1);
    if (before?.title === shelf.title) before.items.push(...items);
    else rows.push({ ...shelf, items });
  }
  return rows.map((row, i) => (
    <section className="pt-5" key={i} aria-label={row.title}>
      <ShelfTitle title={row.title} />
      <ul className="ml-(--body-gutter) mr-1">
        {row.items.map((item) => <li key={item.id}><TrackLockup item={item} /></li>)}
      </ul>
    </section>
  ));
}

// Account Home displays the returned shelves in order, including YouTube's
// own recent shelf. Only the desktop layout prepends a separate history row.
function FeedShelves({ home, hideRecent = false, busy = false, youtubeFeed = false }: {
  home: ReturnType<typeof useHome>; hideRecent?: boolean; busy?: boolean; youtubeFeed?: boolean;
}) {
  const sentinel = useRef<HTMLDivElement>(null);

  // Loads the next shelves before the bottom comes into view; after a failed
  // page it waits for Try Again rather than retrying on every scroll.
  useEffect(() => {
    const el = sentinel.current;
    if (youtubeFeed || busy || !el || !home.hasNextPage || home.isFetching || home.isError) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) void home.fetchNextPage({ cancelRefetch: false });
      },
      { root: document.getElementById('scrollable-page'), rootMargin: '600px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [youtubeFeed, busy, home.hasNextPage, home.isFetching, home.isError, home.fetchNextPage]);

  const shelves = (home.data?.pages ?? []).flatMap((page) => page.data)
    .filter((shelf) => !hideRecent || shelf.title.trim().toLowerCase() !== RECENT_TITLE.toLowerCase());
  return (
    <>
      {home.isRefetchError && (
        <div className="mx-(--body-gutter) mt-3 flex items-center justify-between gap-3 type-callout text-secondary">
          <span>Couldn’t refresh Home.</span>
          <button className="min-h-11 type-callout-emphasized text-key" onClick={() => void home.refetch()}>Retry refresh</button>
        </div>
      )}
      {youtubeFeed ? <YouTubeRows shelves={shelves} /> : <Shelves shelves={shelves} />}
      <div ref={sentinel} />
      {youtubeFeed && home.hasNextPage && !home.isError && (
        <button className="min-h-11 w-full text-key" disabled={busy || home.isFetching}
          onClick={() => void home.fetchNextPage({ cancelRefetch: false })}>
          {home.isFetchingNextPage ? 'Loading…' : 'Show more'}
        </button>
      )}
      {!youtubeFeed && home.isFetchingNextPage && <ShelfSkeleton kind="square" />}
      {home.isFetchNextPageError && <LoadMoreError onRetry={() => void home.fetchNextPage()} />}
    </>
  );
}
