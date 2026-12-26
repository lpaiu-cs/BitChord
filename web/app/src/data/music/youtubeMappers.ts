import type { Helpers, Misc, YTNodes } from 'youtubei.js/web';
import { isPlaylistBrowseId } from './library';
import type { ArtistRef, MusicItem, Suggestions, Track } from './types';

// WEB sends both classic renderers and lockup view models, even for the
// same query in different sessions. Keep the YouTube.js nodes off the UI.
type Node = Pick<Helpers.YTNode, 'type'>;

export function cover(images?: Misc.Thumbnail[]): string | null {
  return images?.reduce<Misc.Thumbnail | undefined>((best, image) =>
    !best || image.width > best.width ? image : best, undefined)?.url ?? null;
}

function credit(name?: string, id?: string): ArtistRef[] {
  const clean = name?.replace(/\s*-\s*Topic$/i, '').trim();
  return clean && clean !== 'N/A' ? [{ name: clean, id: id?.startsWith('UC') ? id : null }] : [];
}

function lockupFields(item: YTNodes.LockupView) {
  const byline = item.metadata?.metadata?.metadata_rows?.[0]?.metadata_parts?.[0]?.text;
  const image = item.content_image;
  const thumbnail = image && 'primary_thumbnail' in image ? image.primary_thumbnail : image;
  const badges = thumbnail?.overlays?.flatMap((o) => 'badges' in o ? o.badges : []) ?? [];
  const clock = badges.find((b) => /^\d+(?::\d{2}){1,2}$/.test(b.text))?.text;
  return {
    title: item.metadata?.title?.text?.trim() ?? '',
    artists: credit(byline?.text, byline?.endpoint?.payload?.browseId),
    thumbnail: cover(thumbnail?.image),
    durationSec: clock?.split(':').reduce((s, v) => 60 * s + Number(v), 0) ?? null,
    live: badges.some((b) => /(?:^|_)(?:LIVE|UPCOMING)(?:_|$)/.test(b.badge_style)),
  };
}

export function youtubeTrack(node: Node): Track | null {
  let videoId: string;
  let title: string | undefined;
  let artists: ArtistRef[];
  let thumbnail: string | null;
  let durationSec: number | null;
  switch (node.type) {
    case 'Video':
    case 'CompactVideo':
    case 'PlaylistVideo': {
      const v = node as YTNodes.Video | YTNodes.CompactVideo | YTNodes.PlaylistVideo;
      if (v.is_live || ('is_upcoming' in v && v.is_upcoming) || ('is_playable' in v && v.is_playable === false)) return null;
      videoId = 'video_id' in v ? v.video_id : v.id;
      title = v.title?.text;
      artists = credit(v.author?.name, v.author?.id);
      thumbnail = cover(v.thumbnails);
      durationSec = v.duration?.seconds;
      break;
    }
    case 'PlaylistPanelVideo': {
      const v = node as YTNodes.PlaylistPanelVideo;
      videoId = v.video_id;
      title = v.title?.text;
      artists = v.artists?.length ? v.artists.flatMap((a) => credit(a.name, a.channel_id)) : credit(v.author);
      thumbnail = cover(v.thumbnail);
      durationSec = v.duration?.seconds;
      break;
    }
    case 'LockupView': {
      const v = node as YTNodes.LockupView;
      if (v.content_type !== 'VIDEO') return null;
      const fields = lockupFields(v);
      if (fields.live) return null;
      videoId = v.content_id;
      ({ title, artists, thumbnail, durationSec } = fields);
      break;
    }
    default:
      return null;
  }
  if (!videoId || isPlaylistBrowseId(videoId) || !title?.trim()) return null;
  return {
    videoId, title: title.trim(), artists, thumbnail, album: null,
    durationSec: durationSec && durationSec > 0 && Number.isFinite(durationSec) ? durationSec : null,
    explicit: false, index: null, plays: null,
  };
}

export function youtubeTracks(nodes: readonly Node[]): Track[] {
  return nodes.map(youtubeTrack).filter((v): v is Track => v !== null);
}

export function youtubePlaylistItem(node: Node): MusicItem | null {
  let id: string;
  let title: string | undefined;
  let thumbnail: string | null;
  let artists: ArtistRef[];
  if (node.type === 'LockupView') {
    const item = node as YTNodes.LockupView;
    if (item.content_type !== 'PLAYLIST' && item.content_type !== 'ALBUM') return null;
    id = item.content_id;
    ({ title, thumbnail, artists } = lockupFields(item));
  } else if (node.type === 'Playlist' || node.type === 'Mix' || node.type === 'CompactMix') {
    const item = node as YTNodes.Playlist;
    id = item.id;
    title = item.title?.text;
    thumbnail = cover(item.thumbnails);
    artists = item.author && 'name' in item.author ? credit(item.author.name, item.author.id) : credit(item.author?.text);
  } else {
    return null;
  }
  if (!id || !title) return null;
  return {
    kind: 'playlist', id, title, thumbnail, artists, subtitle: artists[0]?.name ?? 'YouTube',
    wide: false, durationSec: null, explicit: false, album: null,
  };
}

export function youtubeSuggestions(input: string, completions: string[]): Suggestions {
  const queries = [...new Set(completions)].filter((s) => s.trim() && !s.includes('\uFFFD')).map((text) => {
    const cut = text.toLowerCase().startsWith(input.toLowerCase()) ? input.length : 0;
    return { text, typed: text.slice(0, cut), rest: text.slice(cut) };
  });
  return { queries, items: [] };
}
