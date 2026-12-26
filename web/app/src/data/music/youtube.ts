import type { Innertube, YT, YTNodes } from 'youtubei.js/web';
import { isYouTubeAccessDenied } from '@/playback/youtube/access';
import { getDiscoveryClient } from '@/playback/youtube/innertube';
import { confirmedYtIdentity } from '@/extension/useYtAuth';
import { rememberRelated } from './deviceHistory';
import type { Paged, Radio } from './api';
import { greyedAlbumIds, mapAlbum } from './mappers';
import type { AlbumPage, MusicItem, PlaylistPage, Shelf, Track } from './types';
import { cover, youtubePlaylistItem, youtubeTracks } from './youtubeMappers';

// YouTube WEB, for the iOS player. Only a continuation handle escapes with
// each mapped page. Its feed remembers the client that made the request.
interface Feed<T> {
  has_continuation: boolean;
  getContinuation(): Promise<T>;
}

function mapPage<F extends Feed<F>, T>(feed: F, map: (page: F) => T[]): Paged<T[]> {
  return {
    data: map(feed),
    next: feed.has_continuation ? async () => {
      try {
        return mapPage(await feed.getContinuation(), map);
      } catch (error) {
        if (/no continuation|did not have any content|empty continuation response/i.test(String(error))) {
          return { data: [], next: null };
        }
        throw error;
      }
    } : null,
  };
}

export function uniqueById<T extends Track | MusicItem>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const id = 'videoId' in item ? item.videoId : item.id;
    return !seen.has(id) && seen.add(id);
  });
}

// A confirmation prompt can arrive as a successful search with the same
// EMPTY_SEARCH icon as ordinary no-results. Preserve its message and stop.
function searchRows(page: YT.Search) {
  const [only] = page.results;
  if (page.results.length === 1 && only?.type === 'BackgroundPromo') {
    const prompt = only as YTNodes.BackgroundPromo;
    if (prompt.cta_button && prompt.title?.text) {
      throw new Error(['YouTube', prompt.title.text, prompt.body_text?.text].filter(Boolean).join(' · '));
    }
  }
  return page.results;
}

const videoHits = (page: YT.Search) => uniqueById(youtubeTracks(searchRows(page)));
const playlistHits = (page: YT.Search) =>
  uniqueById(searchRows(page).map(youtubePlaylistItem).filter((item): item is MusicItem => !!item));

// Searching on behalf of a Spotify import or a shelf must not add dozens of
// searches to the listener's Google account.
export async function searchYouTubeVideos(query: string) {
  const yt = await getDiscoveryClient('public');
  return mapPage(await yt.search(query, { type: 'video' }), videoHits);
}

export async function searchYouTubePlaylists(query: string) {
  const yt = await getDiscoveryClient('public');
  return mapPage(await yt.search(query, { type: 'playlist' }), playlistHits);
}

export async function youtubeShelves(sections: [string, string][]): Promise<Shelf[]> {
  const results = await Promise.allSettled(sections.map(async ([title, query]): Promise<Shelf> => {
    const { data } = await searchYouTubePlaylists(query);
    // Put YouTube's editorial selections before community playlists.
    const priority = (item: MusicItem) => Number(item.id.startsWith('RDCLAK'));
    const items = data.sort((a, b) => priority(b) - priority(a)).slice(0, 12);
    return { title, items, layout: 'square', strapline: null, seeAll: null };
  }));
  const shelves = results.flatMap((r) => r.status === 'fulfilled' && r.value.items.length ? [r.value] : []);
  if (!shelves.length) throw results.find((r) => r.status === 'rejected')?.reason ?? new Error('No playlists found');
  return shelves;
}

export function youtubeHome() {
  return youtubeShelves([['K-Pop', 'K-pop playlist'], ['Pop', 'pop hits playlist'], ['Indie', '한국 인디 플레이리스트']]);
}

export async function youtubeHistory(owner: string | null): Promise<Paged<Track[]>> {
  const yt = await getDiscoveryClient('signed', owner);
  return mapPage(await yt.getHistory(), (page) => {
    const rows = youtubeTracks(page.sections.flatMap((section) => section.contents));
    return rows.length ? rows : youtubeTracks(page.videos);
  });
}

async function watchNext(yt: Innertube, playlistId?: string, videoId?: string) {
  const response = await yt.actions.execute('/next', { playlistId, videoId, parse: true });
  const page = response.contents?.item() as YTNodes.TwoColumnWatchNextResults | undefined;
  const panel = page?.playlist;
  const related = page?.secondary_results?.flatMap((node) =>
    node.type === 'ItemSection' ? (node as YTNodes.ItemSection).contents : [node]) ?? [];
  return {
    title: panel?.title,
    tracks: youtubeTracks(panel?.contents ?? []),
    related: youtubeTracks(related),
  };
}

/** A video mix is a watch queue, not a browsable VL playlist. A video
 * without a mix can still have a normal watch page with recommendations. */
export async function youtubeRadio(videoId: string): Promise<Radio> {
  const owner = confirmedYtIdentity();
  const yt = await getDiscoveryClient('current');
  const mix = await watchNext(yt, 'RD' + videoId, videoId).catch((error: unknown) => {
    if (isYouTubeAccessDenied(error)) throw error;
    return null;
  });
  let tracks = (mix?.tracks ?? []).filter((t) => t.videoId !== videoId);
  if (!tracks.length) tracks = (mix?.related ?? []).filter((t) => t.videoId !== videoId);
  if (!tracks.length) {
    const watch = await watchNext(yt, undefined, videoId);
    tracks = watch.related.filter((t) => t.videoId !== videoId);
  }
  const unique = uniqueById(tracks);
  if (owner) rememberRelated(owner, videoId, unique);
  return {
    candidates: unique.map((track) => ({ track, isVideo: true })),
    seedIsVideo: true,
  };
}

/** Keep Music's album metadata. Only fill a disabled row when its exact
 * video is also listed on the release's public YouTube playlist. */
export async function youtubeAlbum(id: string): Promise<AlbumPage> {
  const yt = await getDiscoveryClient('current');
  const { YTMusic } = await import('youtubei.js/web');
  const response = await yt.actions.execute('/browse', { browseId: id, client: 'YTMUSIC' });
  const album = new YTMusic.Album(response);
  const page = mapAlbum(id, album);
  if (page.tracks.length === album.contents.length || !page.playlistId?.startsWith('OLAK5uy')) return page;
  const missing = greyedAlbumIds(response.data);
  if (!missing.size) return page;
  const available = new Map<number, Track>();
  try {
    const web = await getDiscoveryClient('public');
    const list = await web.getPlaylist(page.playlistId);
    let chunk = mapPage(list, (p) => youtubeTracks(p.items));
    for (;;) {
      const videos = new Map(chunk.data.map((t) => [t.videoId, t]));
      for (const [index, videoId] of missing) {
        const match = videos.get(videoId);
        if (match) available.set(index, match);
      }
      if (available.size === missing.size || !chunk.next) break;
      chunk = await chunk.next();
    }
  } catch (error) {
    // A partial list remains useful. An entirely failed fetch should offer Retry.
    if (!page.tracks.length && !available.size) throw error;
  }
  return available.size ? mapAlbum(id, album, available) : page;
}

export async function youtubePlaylist(id: string): Promise<{ page: PlaylistPage; more: Paged<Track[]>['next'] }> {
  const yt = await getDiscoveryClient('current');
  const list = id.replace(/^VL/, '');
  if (list.startsWith('RD') && !list.startsWith('RDCLAK')) {
    const seed = /^RD([\w-]{11})$/.exec(list)?.[1];
    const { title, tracks } = await watchNext(yt, list, seed);
    if (!tracks.length) throw new Error('This YouTube mix is unavailable');
    return {
      page: {
        id, title: title || 'YouTube Mix', subtitle: 'Mix', meta: '', description: null, artists: [],
        thumbnail: tracks[0]?.thumbnail ?? null, explicit: false, library: null, tracks,
      },
      more: null,
    };
  }
  const playlist = await yt.getPlaylist(list);
  const { info } = playlist;
  const { data: tracks, next } = mapPage(playlist, (p) => youtubeTracks(p.items));
  const author = info.author?.name;
  return {
    page: {
      id, title: info.title || 'YouTube Playlist', subtitle: 'Playlist', meta: info.total_items || '',
      description: info.description || null, artists: author && author !== 'N/A' ? [{ name: author, id: null }] : [],
      thumbnail: cover(info.thumbnails) ?? tracks[0]?.thumbnail ?? null, explicit: false, library: null, tracks,
    },
    more: next,
  };
}
