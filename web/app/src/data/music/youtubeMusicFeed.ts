import type { Helpers, Innertube, YT, YTNodes } from 'youtubei.js/web';
import type { Paged } from './api';
import type { MusicItem, Shelf } from './types';
import { youtubePlaylistItem, youtubeTrack } from './youtubeMappers';

const isMusic = (label: string) => /^(music|음악)$/i.test(label.trim());

// YouTube's normal Home is a mixed grid. Visit only the selected Music
// feed, in display order. The global video memo would also include nested
// suggestions, trailers and ads and sorts different card types separately.
function musicCard(node: Helpers.YTNode): MusicItem | null {
  const track = youtubeTrack(node);
  if (track && /^[\w-]{11}$/.test(track.videoId)) {
    const { videoId, title, artists, durationSec, explicit, album, thumbnail } = track;
    return {
      kind: 'video', id: videoId, title, artists, durationSec, explicit, album, thumbnail, wide: true,
      subtitle: artists.map((artist) => artist.name).join(', '),
    };
  }
  const list = youtubePlaylistItem(node);
  return list && /^[\w-]+$/.test(list.id) ? list : null;
}

function musicShelves(nodes: readonly Helpers.YTNode[]): Shelf[] {
  const shelves: Shelf[] = [];
  const seen = new Set<string>();
  let row: Shelf | undefined;
  function visit(items: readonly Helpers.YTNode[], title: string) {
    for (const wrapper of items) {
      const node = wrapper.type === 'RichItem' || wrapper.type === 'RichSection'
        ? (wrapper as YTNodes.RichItem | YTNodes.RichSection).content : wrapper;
      if (!node) continue;
      if (node.type === 'RichShelf') {
        const shelf = node as YTNodes.RichShelf;
        if (shelf.icon_type === 'YOUTUBE_SHORTS_BRAND_24' || !shelf.contents) continue;
        visit(shelf.contents, shelf.title?.text?.trim() || title);
        continue;
      }
      if (node.type === 'ItemSection') {
        visit((node as YTNodes.ItemSection).contents ?? [], title);
        continue;
      }
      const card = musicCard(node);
      if (!card || seen.has(card.id)) continue;
      seen.add(card.id);
      if (!row || row.title !== title) {
        row = { title, layout: 'tracks', strapline: null, seeAll: null, items: [] };
        shelves.push(row);
      }
      row.items.push(card);
    }
  }
  visit(nodes, 'Recommended for you');
  return shelves;
}

function musicPage(feed: YT.HomeFeed): Paged<Shelf[]> {
  // A full home grid can come back with a different filter selected.
  // Never present the default page as a personalized music feed.
  const selected = feed.filter_nodes.primary_filters?.findIndex((chip) =>
    'selected' in chip ? chip.selected : chip.is_selected);
  if (selected !== undefined && selected >= 0 && !isMusic(feed.filters[selected] ?? '')) return { data: [], next: null };
  const content = feed.contents ?? feed.page_contents;
  const nodes = content && 'contents' in content ? content.contents : null;
  const data = musicShelves(nodes ?? []);
  return {
    data,
    next: data.length && feed.has_continuation ? async () => musicPage(await feed.getContinuation()) : null,
  };
}

/** The user's YouTube Music chip is optional. Never return the unfiltered
 * Home grid and never make a search request on behalf of a missing chip. */
export async function youtubeMusicFeed(yt: Innertube, signal?: AbortSignal): Promise<Paged<Shelf[]> | null> {
  signal?.throwIfAborted();
  const home = await yt.getHomeFeed();
  signal?.throwIfAborted();
  const music = home.filters.find(isMusic);
  if (!music) return null;
  const filtered = await home.applyFilter(music);
  signal?.throwIfAborted();
  const page = musicPage(filtered);
  return page.data.length ? page : null;
}
