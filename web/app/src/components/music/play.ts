import type { Paged } from '@/data/music/api';
import type { ArtistRef, MusicItem, Track } from '@/data/music/types';
import type { QueueSource } from '@/playback/queue/timeline';
import { usePlayer } from '@/state/player';

/** A shelf or search item as a queue track. */
export function toTrack(item: Track | MusicItem, fallbackArtwork?: string | null): Track {
  if ('videoId' in item) return item.thumbnail || !fallbackArtwork ? item : { ...item, thumbnail: fallbackArtwork };
  return {
    videoId: item.id,
    title: item.title,
    artists: item.artists,
    album: item.album,
    durationSec: item.durationSec,
    explicit: item.explicit,
    thumbnail: item.thumbnail ?? fallbackArtwork ?? null,
    index: null,
    plays: null,
  };
}

/** Play a single song from Search, Home or a shelf without starting a new album. */
export function playTrack(item: Track | MusicItem, fallbackArtwork?: string | null, source?: QueueSource) {
  const track = toTrack(item, fallbackArtwork);
  usePlayer.getState().playTrack(track, source ?? { title: track.title, type: 'other' });
}

export interface ListContext {
  source: QueueSource;
  /** Continuation after the last page already in the list. */
  more?: Paged<Track[]>['next'];
  /** Album artwork, for tracks that have none of their own. */
  fallbackArtwork?: string | null | undefined;
  /** The album's artists, for tracks credited to nobody. */
  fallbackArtists?: ArtistRef[] | undefined;
}

function prepared(tracks: Track[], { fallbackArtwork, fallbackArtists }: ListContext): Track[] {
  return tracks.map((t) => {
    const withArt = toTrack(t, fallbackArtwork);
    return withArt.artists.length || !fallbackArtists ? withArt : { ...withArt, artists: fallbackArtists };
  });
}

function preparedPage(next: ListContext['more'], context: ListContext): Paged<Track[]>['next'] {
  if (!next) return null;
  return async () => {
    const page = await next();
    return { data: prepared(page.data.filter((t) => !t.unavailable), context), next: preparedPage(page.next, context) };
  };
}

/** An album, playlist or list of songs, from [startIndex]: the list becomes the queue's context. */
export function playList(tracks: Track[], startIndex: number, { more, ...context }: ListContext) {
  usePlayer.getState().playTracks(prepared(tracks, context), startIndex, context.source, preparedPage(more, context));
}

/** The header's Shuffle: shuffle on, and the list from a random track. */
export function shuffleList(tracks: Track[], context: ListContext) {
  if (!tracks.length) return;
  const player = usePlayer.getState();
  if (!player.shuffle) player.toggleShuffle();
  playList(tracks, Math.floor(Math.random() * tracks.length), context);
}
