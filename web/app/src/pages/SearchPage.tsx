import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { History } from 'lucide-react';
import { useEffect } from 'react';
import { useSearchParams } from 'react-router';
import { searchAddons } from '@/addons/resolve';
import { addonName, ensureAddonsLoaded, useAddons } from '@/addons/store';
import { TrackList } from '@/components/music/TrackList';
import { SearchConnectionError } from '@/playback/youtube/innertube';
import { config } from '@/config';
import type { Track } from '@/data/music/types';
import { PrefetchLink } from '@/components/PrefetchLink';
import { Artwork } from '@/components/music/Artwork';
import { CategoryTiles } from '@/components/music/CategoryTiles';
import { SquareLockup } from '@/components/music/Lockups';
import { hrefFor } from '@/components/music/links';
import { playTrack, toTrack } from '@/components/music/play';
import { SearchField } from '@/components/music/SearchField';
import { Shelves } from '@/components/music/ShelfView';
import { TrackMenu } from '@/components/music/TrackMenu';
import { EmptyState, LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import type { Paged } from '@/data/music/api';
import { clearDeviceHistory, recordSearch, useDeviceHistory } from '@/data/music/deviceHistory';
import { hasCatalogResults, searchQuery, useCategories, useHome, useSearch, useYouTubeReady } from '@/data/music/queries';
import { searchYouTubePlaylists, searchYouTubeVideos, uniqueById } from '@/data/music/youtube';
import type { MusicItem, SearchResults, Shelf } from '@/data/music/types';
import { isMusicItemCurrent, isTrackRowCurrent } from '@/components/music/nowPlayingMatch';
import { PlayingIndicator } from '@/components/music/PlayingIndicator';
import { SkeletonBlock, SkeletonLine } from '@/components/Skeleton';
import { ShelfSkeleton } from '@/skeletons/ShelfSkeleton';
import { usePlayer } from '@/state/player';

const KIND_LABEL: Record<MusicItem['kind'], string> = {
  song: 'Song',
  video: 'Video',
  album: 'Album',
  playlist: 'Playlist',
  'spotify-playlist': 'Spotify Playlist',
  artist: 'Artist',
  episode: 'Episode',
  podcast: 'Podcast',
  unknown: '',
};

/** Apple's result shelves, in its order, from results grouped by kind. */
function shelvesFor(results: SearchResults): Shelf[] {
  const shelf = (title: string, items: MusicItem[], layout: Shelf['layout']): Shelf | null =>
    items.length ? { title, strapline: null, layout, items, seeAll: null } : null;
  return [
    shelf('Artists', results.artists, 'circle'),
    shelf('Albums', results.albums, 'square'),
    shelf('Songs', results.songs, 'tracks'),
    shelf('Playlists', results.playlists, 'square'),
    shelf('Videos', results.videos, 'video'),
  ].filter((s): s is Shelf => !!s);
}

const sectionTitle = 'mx-(--body-gutter) mt-3 type-title-2-emphasized';
// Top Results: 3 columns, gap 20px; 118px cards with 90px artwork.
const topGrid =
  'mx-(--body-gutter) mt-3 mb-8 grid grid-cols-3 gap-5 max-lg:grid-cols-2 max-[607px]:grid-cols-[minmax(0,1fr)] max-[607px]:gap-1';
// The card is a relative box and the play/link layer fills it: a playable
// item's track menu is a sibling over the card's bottom-right corner, because a
// button can't be nested inside the card's own link or button.
const topCard = 'group/top relative rounded-[8px] bg-quinary hover:bg-quaternary';
const top =
  'grid min-h-[118px] w-full grid-cols-[90px_minmax(0,1fr)] items-center gap-x-3.5 px-3 py-3.5 text-left';
const topMenu =
  'absolute right-2 bottom-2 z-3 grid size-7 place-items-center rounded-full text-key opacity-0 transition-opacity duration-100 ease-in group-hover/top:opacity-100 focus-visible:opacity-100 hover:bg-quinary data-open:opacity-100 pointer-coarse:opacity-100';
const topText = 'flex min-w-0 flex-col gap-0.5';

function TopResult({ item }: { item: MusicItem }) {
  const href = hrefFor(item);
  const playable = item.kind === 'song' || item.kind === 'video';
  const current = usePlayer((s) => {
    const activeSource = s.nowPlaying ? (s.queue[s.index]?.source ?? null) : null;
    if (isMusicItemCurrent(s.nowPlaying?.videoId, activeSource, item, s.nowPlaying?.aliasVideoIds)) return true;
    return playable
      ? isTrackRowCurrent(s.nowPlaying, activeSource, {
          videoId: item.id,
          title: item.title,
          artists: item.artists,
          durationSec: item.durationSec,
        })
      : false;
  });
  const playing = usePlayer((s) => current && (s.status === 'playing' || s.status === 'buffering'));
  const body = (
    <>
      <div className="relative w-[90px]">
        <Artwork src={item.thumbnail} displayWidth={90} radius={item.kind === 'artist' ? '50%' : 'var(--radius-artwork-small)'} />
        {current && (
          <PlayingIndicator
            playing={playing}
            className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2"
          />
        )}
      </div>
      <div className={playable ? `${topText} pr-9` : topText}>
        <span className="line-clamp-2 type-title-3">{item.title}</span>
        <span className="truncate type-callout text-secondary">
          {[KIND_LABEL[item.kind], item.kind === 'artist' ? null : item.artists.map((a) => a.name).join(', ')].filter(Boolean).join(' · ')}
        </span>
      </div>
    </>
  );
  return (
    <div className={topCard}>
      {href ? (
        <PrefetchLink to={href} className={top}>
          {body}
        </PrefetchLink>
      ) : (
        <button className={top} onClick={() => playTrack(item)}>
          {body}
        </button>
      )}
      {playable && <TrackMenu track={toTrack(item)} className={topMenu} />}
    </div>
  );
}

function ResultsSkeleton() {
  return (
    <div aria-busy="true">
      <div className={sectionTitle}>
        <SkeletonLine lineHeight={22} fontSize={17} width={130} />
      </div>
      <div className={topGrid} aria-hidden="true">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className={`${topCard} ${top}`}>
            <SkeletonBlock width={90} height={90} radius="var(--radius-artwork-small)" />
            <div className={topText}>
              <SkeletonLine lineHeight={20} fontSize={15} width="70%" />
              <SkeletonLine lineHeight={15} fontSize={12} width="40%" />
            </div>
          </div>
        ))}
      </div>
      <ShelfSkeleton kind="circle" />
      <ShelfSkeleton kind="square" />
    </div>
  );
}

function Results({ query }: { query: string }) {
  const search = useSearch(query);
  if (config.ios && search.isFetching && !hasCatalogResults(search.data)) return <ResultsSkeleton />;
  if (search.isError) return <LoadError error={search.error} onRetry={() => void search.refetch()} />;
  if (!search.data) return <ResultsSkeleton />;
  const results = config.ios
    ? { ...search.data, top: [], songs: [], playlists: [], videos: [] }
    : search.data;
  const shelves = shelvesFor(results);
  if (!results.top.length && !shelves.length) {
    return <EmptyState title="No Results" detail={`Try a new search for something other than “${query}”.`}
      onRetry={config.ios ? () => void search.refetch() : undefined} />;
  }
  return (
    <>
      {results.top.length > 0 && (
        <section aria-label="Top Results">
          <h2 className={sectionTitle}>Top Results</h2>
          <div className={topGrid}>
            {results.top.map((item) => (
              <TopResult key={item.id} item={item} />
            ))}
          </div>
        </section>
      )}
      <Shelves shelves={shelves} />
    </>
  );
}

function Landing() {
  const categories = useCategories();
  if (categories.isError) return <LoadError error={categories.error} onRetry={() => void categories.refetch()} />;
  if (!categories.data) {
    return (
      <div className="mx-(--body-gutter) mt-[46px] mb-8 grid grid-cols-4 gap-5" aria-busy="true">
        {Array.from({ length: 12 }, (_, i) => (
          <SkeletonBlock key={i} aspectRatio="16 / 9" radius="var(--radius-artwork-large)" />
        ))}
      </div>
    );
  }
  return <CategoryTiles groups={categories.data.map((g) => ({ ...g, title: g.title || 'Browse Categories' }))} />;
}

/**
 * The enabled addons' rows for [query], played as they are (the phone's Addons
 * search). Each addon's rows in its own order, addons in theirs.
 */
function AddonResults({ query }: { query: string }) {
  const results = useQuery({
    queryKey: ['addons', 'search', query],
    queryFn: () => searchAddons(query),
    staleTime: 5 * 60_000,
  });
  if (results.isError) return <LoadError error={results.error} onRetry={() => void results.refetch()} />;
  if (!results.data) return <ResultsSkeleton />;
  if (!results.data.length) {
    return <EmptyState title="No Results" detail={`None of your addons has anything for “${query}”.`} />;
  }
  const tracks: Track[] = results.data.map(({ key, row, source }) => ({
    videoId: key,
    title: row.title,
    artists: row.artist ? [{ name: row.artist, id: null }] : [{ name: addonName(source), id: null }],
    album: row.album ? { name: row.album, id: null } : null,
    durationSec: row.durationSec,
    explicit: false,
    thumbnail: row.artwork,
    index: null,
    plays: [addonName(source), row.isHiRes ? 'Hi-Res' : row.audioQuality].filter(Boolean).join(' · ') || null,
  }));
  return (
    <section aria-label="Addon results" className="mt-3">
      <TrackList tracks={tracks} variant="playlist" source={{ title: `Addons: ${query}`, type: 'search' }} />
    </section>
  );
}

const scopeButton =
  'rounded-[7px] px-3 py-[3px] type-callout-emphasized text-secondary aria-pressed:bg-segmented-selected aria-pressed:text-primary aria-pressed:shadow-[0_1px_3px_rgb(0_0_0/0.12)]';

function YouTubeLanding({ onSearch }: { onSearch: (text: string) => void }) {
  const { searches } = useDeviceHistory();
  const home = useHome();
  return (
    <>
      {!!searches.length && (
        <section className="mx-(--body-gutter) my-3" aria-label="Recent searches">
          <div className="flex items-center justify-between">
            <h2 className="type-title-2-emphasized">Recent searches</h2>
            <button className="min-h-11 min-w-11 type-callout-emphasized text-key" aria-label="Clear recent searches"
              onClick={() => { if (window.confirm('Clear recent searches on this device?')) clearDeviceHistory('searches'); }}>Clear</button>
          </div>
          {searches.map((text) => (
            <button key={text} className="flex min-h-11 w-full items-center gap-3 border-b border-divider text-left type-body"
              onClick={() => onSearch(text)}>
              <History size={16} className="shrink-0 text-secondary" /><span className="truncate">{text}</span>
            </button>
          ))}
        </section>
      )}
      {home.data ? <Shelves shelves={home.data.pages.flatMap((p) => p.data)} />
        : home.isError ? <LoadError error={home.error} onRetry={() => void home.refetch()} /> : <ShelfSkeleton kind="square" />}
    </>
  );
}

const filters = { video: 'Songs', playlist: 'Playlists', catalog: 'Artists & Albums' };
type SearchFilter = keyof typeof filters;
type ResultPage = Paged<(Track | MusicItem)[]>;
type ResultQuery = { state: { data: InfiniteData<ResultPage> | undefined; error: unknown } };
const hasResults = (data?: InfiniteData<ResultPage>) => data?.pages.some((page) => page.data.length > 0);
const recoverSearch = ({ state }: ResultQuery) =>
  !hasResults(state.data) && state.error instanceof SearchConnectionError;
const youtubeKey = (filter: 'video' | 'playlist', query: string) => ['music', 'youtube-search', filter, query];

function YouTubeResults({ query, filter, onRetry }: {
  query: string; filter: 'video' | 'playlist'; onRetry: () => void;
}) {
  const search = useInfiniteQuery({
    queryKey: youtubeKey(filter, query),
    // These public searches use URLSession even if the page missed the
    // online event or the account bridge is still waking up.
    networkMode: 'always',
    retry: false,
    refetchOnWindowFocus: recoverSearch,
    refetchOnReconnect: recoverSearch,
    initialPageParam: null as ResultPage['next'],
    queryFn: async ({ pageParam }): Promise<ResultPage> => {
      if (pageParam) return pageParam();
      const first = await (filter === 'video' ? searchYouTubeVideos(query) : searchYouTubePlaylists(query));
      // A page of live or unsupported items can map to zero rows. Look ahead
      // once, then leave any further requests to Show more.
      return !first.data.length && first.next ? first.next() : first;
    },
    getNextPageParam: (last) => last.next,
    staleTime: ({ state }: ResultQuery) => hasResults(state.data) ? 10 * 60_000 : 0,
  });
  const items = uniqueById(search.data?.pages.flatMap((page) => page.data) ?? []);
  if (!items.length) {
    if (search.isFetching) return <ShelfSkeleton kind={filter === 'video' ? 'tracks' : 'square'} />;
    if (search.isError) return <LoadError error={search.error}
      onRetry={search.isFetchNextPageError ? () => void search.fetchNextPage() : onRetry} />;
    if (!search.hasNextPage) return <EmptyState title="No results" detail={`Try another search for “${query}”.`} onRetry={onRetry} />;
  }
  return (
    <section className="mt-3" aria-label={filters[filter]}>
      {!items.length ? (
        <p role="status" className="mx-(--body-gutter) mt-6 text-center type-body text-secondary [overflow-wrap:anywhere]">
          No {filters[filter].toLowerCase()} on this page. Check the next page for “{query}”.
        </p>
      ) : filter === 'video' ? (
          // One tap plays that upload, followed by its radio, not every version of the song.
          <TrackList tracks={items.filter((item) => 'videoId' in item)} variant="playlist" />
        ) : (
          <ul className="mx-(--body-gutter) grid grid-cols-2 gap-4 md:grid-cols-4">
            {items.filter((item) => 'id' in item).map((item) => <li key={item.id}><SquareLockup item={item} /></li>)}
          </ul>
        )}
      {search.isFetchNextPageError ? (
        <>
          <p role="alert" className="mx-(--body-gutter) mt-6 text-center type-body text-secondary [overflow-wrap:anywhere]">
            {search.error instanceof Error ? search.error.message : String(search.error)}
          </p>
          <LoadMoreError onRetry={() => void search.fetchNextPage()} />
        </>
      ) : search.hasNextPage && (
        <button className="min-h-11 w-full text-key" disabled={search.isFetchingNextPage} onClick={() => void search.fetchNextPage()}>
          {search.isFetchingNextPage ? 'Loading…' : 'Show more'}
        </button>
      )}
    </section>
  );
}

/** YouTube Music or your addons, under the field (the phone's search source chips). Desktop, with an addon on. */
function ScopePicker({ scope, onChange }: { scope: 'music' | 'addons'; onChange: (scope: 'music' | 'addons') => void }) {
  const anyAddon = useAddons((s) => s.sources.some((x) => x.enabled));
  useEffect(() => void ensureAddonsLoaded(), []);
  if (!config.desktop || !anyAddon) return null;
  return (
    <div className="mx-(--body-gutter) mt-1 flex">
      <div className="inline-flex gap-0.5 rounded-[9px] bg-segmented p-0.5" role="group" aria-label="Search in">
        <button className={scopeButton} aria-pressed={scope === 'music'} onClick={() => onChange('music')}>
          YouTube Music
        </button>
        <button className={scopeButton} aria-pressed={scope === 'addons'} onClick={() => onChange('addons')}>
          Addons
        </button>
      </div>
    </div>
  );
}

/** Search (report §6): a sticky bar with the field, then categories or grouped results. */
export default function SearchPage() {
  const { missing } = useYouTubeReady();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const query = params.get('q')?.trim() ?? '';
  const type = params.get('type');
  const filter: SearchFilter = type === 'playlist' || type === 'catalog' ? type : 'video';
  const scope = config.desktop && params.get('in') === 'addons' ? 'addons' : 'music';
  const setSearch = (q: string, nextScope = scope) =>
    setParams({ ...(q ? { q } : {}), ...(nextScope === 'addons' ? { in: 'addons' } : {}) });
  const retryEmpty = () => {
    const queryKey = filter === 'catalog' ? searchQuery(query).queryKey : youtubeKey(filter, query);
    const visible = filter === 'catalog'
      ? hasCatalogResults(client.getQueryData<SearchResults>(queryKey))
      : hasResults(client.getQueryData<InfiniteData<ResultPage>>(queryKey));
    // Refetching an infinite query would replay every previous Show more request.
    if (!visible) void client.resetQueries({ queryKey, exact: true, type: 'active', fetchStatus: 'idle' });
  };
  const submit = (q: string) => {
    if (config.ios) {
      recordSearch(q);
      // Replacing the same URL doesn't rerun a failed or cached empty search.
      if (q && q === query) retryEmpty();
      setParams(q ? { q, type: filter } : {}, { replace: q === query });
    } else setSearch(q);
  };

  return (
    <>
      {/*
        The sticky scope bar holding the field (report §6: 62px, padding 12px 0). Its glass sits on
        a layer behind it, not on the bar: an element with a backdrop-filter is a backdrop root, so
        the suggestions inside it could only blur the bar itself and showed the page underneath unblurred.
      */}
      <div className="sticky top-0 z-[calc(var(--z-default)+5)] flex justify-center px-(--body-gutter) py-3 before:absolute before:inset-0 before:-z-1 before:bg-header-material before:[backdrop-filter:saturate(180%)_blur(20px)]">
        <SearchField initial={query} onSearch={submit} />
      </div>
      {config.ios && query && (
        <div className="mx-(--body-gutter) flex rounded-[9px] bg-segmented p-0.5" role="group" aria-label="Search in">
          {(Object.keys(filters) as SearchFilter[]).map((key) => (
            <button key={key} className={`${scopeButton} min-h-11 grow`} aria-pressed={filter === key}
              onClick={() => setParams({ q: query, type: key }, { replace: true })}>
              {filters[key]}
            </button>
          ))}
        </div>
      )}
      {config.desktop && <ScopePicker scope={scope} onChange={(next) => setSearch(query, next)} />}
      {config.ios && !query ? <YouTubeLanding onSearch={submit} /> : config.ios && filter !== 'catalog' ? (
        <YouTubeResults query={query} filter={filter} onRetry={retryEmpty} />
      ) : scope === 'addons' ? (
        query ? (
          <AddonResults query={query} />
        ) : (
          <EmptyState title="Search Your Addons" detail="Songs straight from your addons, in the quality they offer." />
        )
      ) : missing ? (
        <NeedsExtension what="and search YouTube Music" />
      ) : query ? (
        <Results query={query} />
      ) : (
        <Landing />
      )}
    </>
  );
}
