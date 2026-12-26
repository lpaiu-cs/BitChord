import {
  infiniteQueryOptions,
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  type InfiniteData,
} from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { DetectedExtension } from '@bitchord/shared/bridge';
import { config } from '@/config';
import { extensionQueryKey, useExtension } from '@/extension/useExtension';
import { accountHomeKey, confirmedYtIdentity, identityOf, useYtAuth, ytAuthSnapshot } from '@/extension/useYtAuth';
import { rememberRating } from './deviceHistory';
import { queryClient } from '@/lib/queryClient';
import {
  addToPlaylist,
  fetchAccountHome,
  fetchAlbum,
  fetchArtist,
  fetchBrowse,
  fetchCategories,
  fetchExplore,
  fetchHome,
  fetchLibrary,
  fetchLibraryPlaylists,
  fetchLikeStatus,
  fetchPlaylist,
  fetchPlaylistOptions,
  fetchCatalogSearch,
  fetchSuggestions,
  setListSaved,
  setTrackLiked,
  setTrackDisliked,
  removeFromPlaylist,
  removeFromHistory,
  type AccountHomePage,
  type LikeStatus,
  type Paged,
} from './api';
import { isLibrarySection, LIKED_MUSIC_PLAYLIST, type LibrarySection } from './library';
import type { AlbumPage, BrowseLink, BrowsePage, HeaderInfo, PlaylistPage, SearchResults, Shelf, Track } from './types';

// TanStack Query for every browse request (prompt §1: caching, dedupe,
// retries). Browser requests wait for the extension. The iOS app can make
// public searches directly with its own network proxy.

const STALE = 10 * 60_000;

export const albumQuery = (id: string) =>
  queryOptions({ queryKey: ['music', 'album', id], queryFn: () => fetchAlbum(id), staleTime: STALE });
export const artistQuery = (id: string) =>
  queryOptions({ queryKey: ['music', 'artist', id], queryFn: () => fetchArtist(id), staleTime: STALE });
export const exploreQuery = () =>
  queryOptions({ queryKey: ['music', 'explore'], queryFn: fetchExplore, staleTime: STALE });
export const categoriesQuery = () =>
  queryOptions({ queryKey: ['music', 'categories'], queryFn: fetchCategories, staleTime: 60 * 60_000 });
// Only these shelves are visible in the iOS Artists & Albums tab.
export const hasCatalogResults = (data?: SearchResults) => !!(data?.artists.length || data?.albums.length);
export const searchQuery = (query: string) =>
  queryOptions({
    queryKey: ['music', 'search', query],
    queryFn: () => fetchCatalogSearch(query),
    staleTime: ({ state }) => config.ios && !hasCatalogResults(state.data) ? 0 : STALE,
    // Catalog errors can include access refusals. Leave retries to the listener.
    ...(config.ios ? { networkMode: 'always', retry: false, refetchOnReconnect: false } as const : {}),
  });
export const browseQuery = (link: BrowseLink) =>
  queryOptions({ queryKey: ['music', 'browse', link.browseId, link.params], queryFn: () => fetchBrowse(link), staleTime: STALE });

type HomePageParam = (() => Promise<Paged<Shelf[]>>) | null;
export const homeQuery = () =>
  infiniteQueryOptions({
    queryKey: ['music', 'home'],
    queryFn: ({ pageParam }: { pageParam: HomePageParam }) => (pageParam ? pageParam() : fetchHome()),
    initialPageParam: null as HomePageParam,
    getNextPageParam: (last) => last.next ?? undefined,
    staleTime: STALE,
    // iOS fallback playlists already use independent, bounded requests.
    // Don't repeat the entire batch on a denial or an empty response.
    ...(config.ios ? { networkMode: 'always', retry: false, refetchOnReconnect: false } as const : {}),
  });

interface PlaylistChunk {
  header: PlaylistPage | null;
  tracks: Track[];
  next: (() => Promise<Paged<Track[]>>) | null;
}
type PlaylistPageParam = Paged<Track[]>['next'];

// Scrolling and playback can request the same continuation, even after the
// playlist screen unmounts. Cache a successful page on its own cursor, never
// on the playlist id (a later visit may see a different order). Allow retry.
function sharedPlaylistPage(next: PlaylistPageParam): PlaylistPageParam {
  if (!next) return null;
  let request: Promise<Paged<Track[]>> | undefined;
  return () => request ??= Promise.resolve().then(next!).then(
    (page) => {
      // Release the full YouTube response captured by a consumed cursor.
      next = null;
      return { data: page.data, next: sharedPlaylistPage(page.next) };
    },
    (error) => {
      request = undefined;
      throw error;
    },
  );
}

export const playlistQuery = (id: string) =>
  infiniteQueryOptions({
    queryKey: ['music', 'playlist', id],
    // Opening a playlist found by iOS search uses the same native network.
    ...(config.ios ? { networkMode: 'always', retry: false } as const : {}),
    queryFn: async ({ pageParam }: { pageParam: PlaylistPageParam }): Promise<PlaylistChunk> => {
      if (pageParam) {
        const page = await pageParam();
        return { header: null, tracks: page.data, next: page.next };
      }
      const { page, more } = await fetchPlaylist(id);
      return { header: page, tracks: page.tracks, next: config.ios ? sharedPlaylistPage(more) : more };
    },
    initialPageParam: null as PlaylistPageParam,
    getNextPageParam: (last) => last.next ?? undefined,
    staleTime: STALE,
  });

/** True once the extension has answered; queries wait on it. */
export function useYouTubeReady(): { ready: boolean; missing: boolean } {
  const extension = useExtension();
  return {
    ready: extension.state === 'present' && extension.extension.info.capabilities.includes('yt'),
    missing: extension.state === 'missing',
  };
}

export function useAlbum(id: string) {
  const { ready } = useYouTubeReady();
  return useQuery({ ...albumQuery(id), enabled: ready });
}
export function useArtist(id: string) {
  const { ready } = useYouTubeReady();
  return useQuery({ ...artistQuery(id), enabled: ready });
}
export function useExplore() {
  const { ready } = useYouTubeReady();
  return useQuery({ ...exploreQuery(), enabled: ready });
}
export function useCategories() {
  const { ready } = useYouTubeReady();
  return useQuery({ ...categoriesQuery(), enabled: ready });
}
export function useSearch(query: string) {
  const { ready } = useYouTubeReady();
  return useQuery({ ...searchQuery(query), enabled: ready && query.trim().length > 0 });
}
export function useBrowse(link: BrowseLink) {
  const { ready } = useYouTubeReady();
  return useQuery({ ...browseQuery(link), enabled: ready });
}
export function useHome(enabled = true) {
  const { ready } = useYouTubeReady();
  return useInfiniteQuery({ ...homeQuery(), enabled: (config.ios || ready) && enabled });
}

// A stalled browse must not keep local listening history behind a spinner.
// Each continuation has its own deadline. A late response cannot replace the
// fallback or a newer attempt.
async function accountPage(channel: string, next: HomePageParam, signal: AbortSignal): Promise<AccountHomePage> {
  const owner = channel.startsWith('session:') ? null : channel;
  const attempt = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    return await Promise.race([
      next ? next() : fetchAccountHome(owner, attempt.signal),
      new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => reject(new Error('Recommendations timed out.')), 6_000);
      }),
    ]);
  } finally {
    // Prevent a late first response from starting another account request.
    attempt.abort();
    if (cancel) signal.removeEventListener('abort', cancel);
    clearTimeout(timer);
  }
}

export function useAccountHome(channel: string, busy: boolean) {
  return useInfiniteQuery({
    // Keep the public playlist query used by Search and signed-out Home separate.
    queryKey: [...accountHomeKey, channel],
    initialPageParam: null as HomePageParam,
    queryFn: ({ pageParam, signal }) => accountPage(channel, pageParam, signal),
    getNextPageParam: (last) => last.data.length ? last.next ?? undefined : undefined,
    staleTime: STALE,
    gcTime: channel.startsWith('session:') ? 0 : STALE,
    networkMode: 'always',
    enabled: (query) => !busy && !query.state.error,
    retry: false,
    retryOnMount: false,
    refetchOnReconnect: false,
  });
}

export function usePlaylist(id: string) {
  const { ready } = useYouTubeReady();
  return useInfiniteQuery({ ...playlistQuery(id), enabled: ready });
}

/** Typeahead: debounced, and anonymous like the app's (Innertube.searchTypeahead). */
export function useSuggestions(input: string) {
  const { ready } = useYouTubeReady();
  const [debounced, setDebounced] = useState(input);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(input.trim()), 150);
    return () => clearTimeout(timer);
  }, [input]);
  // While typing on iOS, no row from the old query should remain tappable.
  const term = config.ios && debounced !== input.trim() ? '' : debounced;
  return useQuery({
    queryKey: ['music', 'suggestions', term],
    queryFn: () => fetchSuggestions(term),
    enabled: (config.ios || ready) && term.length > 0,
    staleTime: STALE,
    // Public completions use the iOS proxy, independent of the account bridge.
    ...(config.ios ? { networkMode: 'always', retry: false } as const : {}),
    placeholderData: (previous) => config.ios ? undefined : previous,
  });
}

/** Warms the first query of a page, for links' hover/focus prefetch (prompt §3). */
export function prefetchPageData(pathname: string): void {
  const detected = queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey);
  if (!detected?.info.capabilities.includes('yt')) return;
  const [, kind, id] = pathname.split('/');
  if (!id) {
    if (kind === 'home' && !config.ios) void queryClient.prefetchInfiniteQuery(homeQuery());
    if (kind === 'new') void queryClient.prefetchQuery(exploreQuery());
    return;
  }
  const decoded = decodeURIComponent(id);
  if (kind === 'album') void queryClient.prefetchQuery(albumQuery(decoded));
  else if (kind === 'artist') void queryClient.prefetchQuery(artistQuery(decoded));
  else if (kind === 'playlist') void queryClient.prefetchInfiniteQuery(playlistQuery(decoded));
  else if (kind === 'library' && isLibrarySection(decoded) && ytAuthSnapshot().signedIn) {
    if (config.ios && (decoded === 'recent' || decoded === 'made-for-you')) return;
    void queryClient.prefetchInfiniteQuery(libraryQuery(decoded));
  }
}

// ---- Signed in (prompt §5.3) ------------------------------------------------------

/** True when YouTube requests are made as the user (the extension reports a chosen channel). */
export function useSignedIn(): boolean {
  const auth = useYtAuth();
  return auth.state === 'ready' && auth.auth.signedIn;
}

type LibraryPageParam = (() => Promise<Paged<BrowsePage>>) | null;
export const libraryQuery = (section: LibrarySection) =>
  infiniteQueryOptions({
    queryKey: ['music', 'library', section],
    queryFn: ({ pageParam }: { pageParam: LibraryPageParam }) => (pageParam ? pageParam() : fetchLibrary(section)),
    initialPageParam: null as LibraryPageParam,
    getNextPageParam: (last) => last.next ?? undefined,
    staleTime: 2 * 60_000,
  });

export function useLibrary(section: LibrarySection) {
  const signedIn = useSignedIn();
  return useInfiniteQuery({ ...libraryQuery(section), enabled: signedIn });
}

/** The sidebar's playlist list. */
export function useLibraryPlaylists() {
  const signedIn = useSignedIn();
  return useQuery({
    queryKey: ['music', 'library', 'sidebar-playlists'],
    queryFn: fetchLibraryPlaylists,
    enabled: signedIn,
    staleTime: 2 * 60_000,
  });
}

const likeKey = (videoId: string) => ['music', 'like', videoId] as const;

export function useLikeStatus(videoId: string | null) {
  const signedIn = useSignedIn();
  return useQuery({
    queryKey: likeKey(videoId ?? ''),
    queryFn: () => fetchLikeStatus(videoId!),
    enabled: signedIn && !!videoId,
    staleTime: 5 * 60_000,
  });
}

/** All controls for one account and song share a serial mutation scope.
 * onMutate runs even for queued changes, so take the optimistic snapshot
 * inside mutationFn, once the preceding success or rollback is settled. */
export function useSetRating(videoId: string | null) {
  const identity = identityOf(ytAuthSnapshot());
  const mutationKey = ['music', 'set-rating', identity, videoId];
  const current = () => identityOf(ytAuthSnapshot()) === identity;
  return useMutation({
    mutationKey,
    scope: { id: JSON.stringify(mutationKey) },
    mutationFn: async (change: { liked: boolean } | { disliked: boolean }) => {
      if (!videoId || !current()) throw new Error('The active account changed.');
      const key = likeKey(videoId);
      await queryClient.cancelQueries({ queryKey: key, exact: true });
      if (!current()) throw new Error('The active account changed.');
      const owner = config.ios ? confirmedYtIdentity() : null;
      const previous = queryClient.getQueryData<LikeStatus>(key);
      const rating: LikeStatus = 'liked' in change
        ? (change.liked ? 'LIKE' : 'INDIFFERENT') : (change.disliked ? 'DISLIKE' : 'INDIFFERENT');
      queryClient.setQueryData(key, rating);
      try {
        if ('liked' in change) await setTrackLiked(videoId, change.liked);
        else await setTrackDisliked(videoId, change.disliked);
      } catch (error) {
        if (current()) queryClient.setQueryData(key, previous ?? 'INDIFFERENT');
        throw error;
      }
      if (!current()) return;
      queryClient.setQueryData(key, rating);
      if (owner) rememberRating(owner, videoId, rating);
    },
    onSettled: () => {
      if (!current()) return;
      void queryClient.invalidateQueries({ queryKey: ['music', 'library', 'songs'] });
      void queryClient.invalidateQueries({ queryKey: ['music', 'playlist', LIKED_MUSIC_PLAYLIST] });
      void queryClient.invalidateQueries({ queryKey: ['music', 'playlist', `VL${LIKED_MUSIC_PLAYLIST}`] });
    },
  });
}

/** "Remove from this playlist": the playlist's pages are fetched again once YouTube has it. */
export function useRemoveFromPlaylist() {
  return useMutation({
    mutationFn: ({ playlistId, videoId, setVideoId }: { playlistId: string; videoId: string; setVideoId: string }) =>
      removeFromPlaylist(playlistId, videoId, setVideoId),
    onSettled: (_data, _error, { playlistId }) => {
      const bare = playlistId.replace(/^VL/, '');
      void queryClient.invalidateQueries({ queryKey: ['music', 'playlist', bare] });
      void queryClient.invalidateQueries({ queryKey: ['music', 'playlist', `VL${bare}`] });
    },
  });
}

/** "Remove from history": History is fetched again once YouTube has it. */
export function useRemoveFromHistory() {
  return useMutation({
    mutationFn: ({ token }: { token: string }) => removeFromHistory(token),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ['music', 'library'] }),
  });
}

/** Writes an album's or playlist's "in library" state into whichever cached page shows it. */
function markSaved(playlistId: string, saved: boolean) {
  const apply = <T extends { library: HeaderInfo['library'] }>(page: T | null | undefined): T | null | undefined =>
    page?.library?.playlistId === playlistId ? { ...page, library: { playlistId, saved } } : page;
  queryClient.setQueriesData<AlbumPage>({ queryKey: ['music', 'album'] }, (page) => apply(page) ?? undefined);
  queryClient.setQueriesData<InfiniteData<PlaylistChunk>>({ queryKey: ['music', 'playlist'] }, (data) =>
    data && { ...data, pages: data.pages.map((chunk) => ({ ...chunk, header: apply(chunk.header) ?? null })) },
  );
}

/** "Add to Library" on an album or playlist header. */
export function useSetListSaved() {
  return useMutation({
    mutationFn: ({ playlistId, saved }: { playlistId: string; saved: boolean }) => setListSaved(playlistId, saved),
    onMutate: ({ playlistId, saved }) => markSaved(playlistId, saved),
    onError: (_error, { playlistId, saved }) => markSaved(playlistId, !saved),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
    },
  });
}

export function usePlaylistOptions(videoId: string, enabled: boolean) {
  const signedIn = useSignedIn();
  return useQuery({
    queryKey: ['music', 'playlist-options', videoId],
    queryFn: () => fetchPlaylistOptions(videoId),
    enabled: signedIn && enabled,
    staleTime: 0,
  });
}

export function useAddToPlaylist() {
  return useMutation({
    mutationFn: ({ playlistId, videoId }: { playlistId: string; videoId: string }) => addToPlaylist(playlistId, videoId),
    onSettled: (_data, _error, { playlistId }) => {
      void queryClient.invalidateQueries({ queryKey: ['music', 'playlist', playlistId] });
      void queryClient.invalidateQueries({ queryKey: ['music', 'playlist', `VL${playlistId.replace(/^VL/, '')}`] });
    },
  });
}
