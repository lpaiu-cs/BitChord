import { artistCredits, normalizedArtistName } from '@/lib/artistCredits';
import { isSameRecording, normalisedTitle } from '@/playback/queue/builder';
import { isHistoryTrack, type Listening, type Ratings } from './deviceHistory';
import type { Track } from './types';

type Ranked = { track: Track; score: number };
type Artist = { name: string; score: number; songs: number };
const DAY = 86_400_000;
const artistName = (name: string) => name.replace(/\s*-\s*Topic$/i, '').trim();
const artistKey = (name: string) => normalizedArtistName(artistName(name));
const primary = (track: Track) => artistKey(track.artists[0]?.name ?? '');

// Some label channels bill the singer as "Artist (가수) - Song" or
// "가수 'Song'". Require an exact credit before the title, never a mention
// in the middle of a video title or a name inferred from a search alone.
function billedTitle(raw: string, name: string): string | undefined {
  const match = raw.normalize('NFKC').replace(/^\s*\[[^\]]*\]\s*/, '')
    .match(/^(.{1,100}?)(?:\s+[-–—]\s+|\s+(?=["'‘“]))(.+)/u);
  if (!match) return;
  const credit = match[1]!;
  const alias = credit.match(/^(.+?)\s*\(([^()]+)\)$/);
  if ([credit, ...(alias?.slice(1) ?? [])].some((part) => artistKey(part) === artistKey(name))) return match[2];
}

// Use the same recording test as AutoPlay, indexing titles first so a phone
// doesn't compare every search result with every one of the 200 history rows.
function diverse(rows: Ranked[], exclude: Track[], perArtist: number): Track[] {
  const ids = new Set<string>();
  const titles = new Map<string, Track[]>();
  function add(track: Track) {
    if (ids.has(track.videoId)) return false;
    ids.add(track.videoId);
    // The same song can be listed as "Title" by a Topic channel and
    // "[MV] Artist - Title" by a label. Keep the real credits for display.
    const song = track.artists.length ? billedTitle(track.title, track.artists[0]!.name) : undefined;
    const title = normalisedTitle((song ?? track.title).normalize('NFKC').replace(/\((?:full|mp3) audio\)/gi, ''))
      .replace(/\s+(?:mv|m v|뮤직비디오)$/, '');
    const matches = titles.get(title) ?? [];
    const cut = { ...track, title };
    if (matches.some((t) => isSameRecording(t, cut))) return false;
    matches.push(cut);
    titles.set(title, matches);
    return true;
  }
  for (const track of exclude) if (isHistoryTrack(track)) add(track);

  // Discount repeat artists without burying a favorite behind every
  // unrelated one-off in a long listening history.
  const counts = new Map<string, number>();
  const ranked: Ranked[] = [];
  for (const { track, score } of rows.sort((a, b) => b.score - a.score)) {
    const key = primary(track) || track.videoId;
    const turn = counts.get(key) ?? 0;
    if (turn >= perArtist || !add(track)) continue;
    ranked.push({ track, score: score / (1 + turn) });
    counts.set(key, turn + 1);
  }
  return ranked.sort((a, b) => b.score - a.score).slice(0, 16).map((row) => row.track);
}

/** Last-play order is the only signal old builds retained. Count actual
 * starts and longer listens separately, with diminishing returns for loops. */
export function listeningProfile(tracks: Track[], listening: Record<string, Listening> = {}, now = Date.now(), ratings: Ratings = {}, watchMatches: string[] = []) {
  const artists = new Map<string, Artist>();
  const scores = new Map<string, number>();
  const familiar: Ranked[] = [];
  tracks.forEach((track, index) => {
    if (!isHistoryTrack(track) || ratings[track.videoId] === 'DISLIKE') return;
    const stats = listening[track.videoId];
    const age = stats ? Math.max(0, now - stats.lastPlayedAt) / DAY : 0;
    const recency = (0.45 + 0.55 / (1 + index / 24)) * (0.25 + 0.75 * 2 ** (-age / 30));
    const plays = stats?.count ?? 1;
    const liked = ratings[track.videoId] === 'LIKE';
    const score = recency * (1 + 2 * Math.log2(plays) + 1.5 * Math.log2(1 + (stats?.sustained ?? 0)) + (liked ? 4 : 0));
    scores.set(track.videoId, score);
    const credits = new Set<string>();
    for (const artist of artistCredits('', track.artists)) {
      const name = artistName(artist.name);
      const key = artistKey(name);
      if (!key || name.length > 80 || /^(unknown( artist)?|various artists|n\/a|youtube)$/i.test(name) ||
          credits.has(key)) continue;
      credits.add(key);
      const match = artists.get(key) ?? { name, score: 0, songs: 0 };
      // An album's tenth song contributes less than an artist's first.
      match.score += score / (1 + match.songs / 3) / Math.sqrt(credits.size);
      match.songs++;
      artists.set(key, match);
    }
    // Recently Played already shows the four newest rows. Only double up
    // there for an explicit like or an actual repeat.
    if (liked || plays > 1 || index >= 4) familiar.push({ track, score });
  });

  const favorites = [...artists.values()].sort((a, b) => b.score - a.score);
  const affinity = (track: Track) => Math.max(0, ...track.artists.map((a) => artists.get(artistKey(a.name))?.score ?? 0));
  // A matching watch entry is weak evidence of familiarity. Only rerank
  // local replay picks. Never invent a play count or seed a remote search.
  const watched = new Set(watchMatches);
  for (const row of familiar) {
    row.score *= 1 + 0.25 * Math.log2(1 + affinity(row.track));
    if (watched.has(row.track.videoId)) row.score *= 1.25;
  }
  return { tracks, favorites, scores, affinity, ratings, replay: diverse(familiar, [], 4) };
}

type Profile = ReturnType<typeof listeningProfile>;

// Keep the strongest preference. Rotate a second artist among the other
// leading ones, so the same pair needn't occupy Home every day.
export function discoveryArtists(profile: Profile, day = Math.floor(Date.now() / DAY)): string[] {
  const top = profile.favorites.slice(0, 4);
  if (top.length <= 2) return top.map((artist) => artist.name);
  return [top[0]!.name, top[1 + day % (top.length - 1)]!.name];
}

function artistResult(track: Track, name: string) {
  const key = artistKey(name);
  const credited = track.artists.some((a) => artistKey(a.name) === key);
  const billed = billedTitle(track.title, name);
  if (!credited && (!billed || /\b(?:cover|reaction|tutorial)\b|커버|리액션/i.test(track.title))) return;
  // Put the song first on narrow screens. Only strip explicit packaging,
  // preserving live, cover, remix and featured artist/version information.
  const title = (billed ?? track.title)
    .replace(/\s*[(\[](?:official (?:music video|audio|video)|(?:full|mp3) audio|audio)[)\]]/gi, '')
    .replace(/\s+(?:official (?:music video|audio|video)|「audio」)$/i, '')
    .trim().replace(/^["'‘“](.+)["'’”]$/u, '$1') || track.title;
  // Don't learn an uploader as the listener's favorite artist. The
  // uploader's channel ID must not become the singer's profile link.
  return {
    track: { ...track, title, artists: credited ? track.artists : [{ name, id: null }] },
    // Prefer the artist's own credit over one recovered from a label.
    weight: credited ? 2 : 1.8,
  };
}

/** Anonymous artist searches supply new material. Radio results already
 * fetched for a played track bring in artists outside that familiar set. */
export function discoverTracks(
  profile: Profile,
  searches: { artist: string; tracks: Track[] }[],
  related: { seed: string; tracks: Track[] }[] = [],
): Track[] {
  const candidates: Ranked[] = [];
  function consider(track: Track, rank: number, weight: number) {
    if (!isHistoryTrack(track) || profile.ratings[track.videoId] === 'DISLIKE') return;
    if (track.durationSec != null && (track.durationSec < 45 || track.durationSec > 12 * 60)) return;
    const bonus = profile.ratings[track.videoId] === 'LIKE' ? 2 : 0;
    const score = (bonus + weight + 0.4 * Math.log2(1 + profile.affinity(track))) / (1 + rank / 6);
    candidates.push({ track, score });
  }
  for (const { artist, tracks } of searches) {
    tracks.forEach((track, index) => {
      if (!isHistoryTrack(track)) return;
      const song = artistResult(track, artist);
      if (song) consider(song.track, index, song.weight);
    });
  }
  for (const { seed, tracks } of related) {
    const score = profile.scores.get(seed);
    if (!score) continue;
    tracks.forEach((track, index) => consider(track, index, 1.5 + Math.log2(1 + score)));
  }
  return diverse(candidates, profile.tracks, 4);
}
