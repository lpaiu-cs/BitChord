import { describe, expect, it } from 'vitest';
import { discoveryArtists, discoverTracks, listeningProfile } from './recommendations';
import type { Track } from './types';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const id = (n: number) => String(n).padStart(11, '0');
const song = (n: number, artist = '바다', title = '곡 ' + n): Track => ({
  videoId: id(n), title, artists: artist ? [{ name: artist, id: null }] : [], album: null,
  thumbnail: null, durationSec: 180, explicit: false, index: null, plays: null,
});
const stats = (count: number, sustained = 0, days = 0) =>
  ({ count, sustained, lastPlayedAt: NOW - days * 86_400_000 });

describe('Home based on local listening', () => {
  it('uses account matches only to reorder familiar songs without changing local counts or artist searches', () => {
    const tracks = [song(1, 'First'), song(2, 'Second')];
    const plays = { [id(1)]: stats(2), [id(2)]: stats(2) };
    const local = listeningProfile(tracks, plays, NOW);
    const linked = listeningProfile(tracks, plays, NOW, {}, [id(2), id(999)]);
    expect(local.replay.map((t) => t.videoId)).toEqual([id(1), id(2)]);
    expect(linked.replay.map((t) => t.videoId)).toEqual([id(2), id(1)]);
    expect(discoveryArtists(linked)).toEqual(discoveryArtists(local));
    expect(linked.scores).toEqual(local.scores);
    expect(plays[id(2)]).toEqual(stats(2));
  });

  it('boosts an explicit like and excludes dislikes from seeds, replays and both candidate sources', () => {
    const profile = listeningProfile([song(1, 'Skipped'), song(2, 'New'), song(3, 'Favorite')],
      { [id(1)]: stats(100, 98) }, NOW, {
        [id(1)]: 'DISLIKE', [id(3)]: 'LIKE', [id(4)]: 'DISLIKE', [id(5)]: 'DISLIKE',
      });
    expect(discoveryArtists(profile)).toEqual(['Favorite', 'New']);
    expect(profile.replay.map((t) => t.videoId)).toEqual([id(3)]);
    const fresh = discoverTracks(profile, [{ artist: 'New', tracks: [song(4, 'New'), song(6, 'New')] }],
      [{ seed: id(1), tracks: [song(7)] }, { seed: id(3), tracks: [song(5)] }]);
    expect(fresh.map((t) => t.videoId)).toEqual([id(6)]);
  });

  it('keeps a second heavily played favorite near the top even with many different one-offs', () => {
    const tracks = [...Array.from({ length: 35 }, (_, i) => song(i, 'Artist ' + i)), song(90), song(91)];
    const profile = listeningProfile(tracks, { [id(90)]: stats(20, 19), [id(91)]: stats(12, 11) }, NOW);
    expect(profile.replay.slice(0, 2).map((t) => t.videoId)).toEqual([id(90), id(91)]);
  });

  it('gets a profile from legacy rows without mistaking the latest tap for a favorite', () => {
    const tracks = [song(1, 'Latest'), song(2), song(3, '바다 - Topic'), song(4, 'Other'), song(5), song(6, 'Other')];
    const profile = listeningProfile(tracks);
    expect(profile.favorites[0]).toMatchObject({ name: '바다', songs: 3 });
    expect(profile.replay.map((t) => t.videoId)).toEqual([id(5), id(6)]);
    expect(tracks.map((t) => t.videoId)).toEqual([1, 2, 3, 4, 5, 6].map(id));
    expect(discoveryArtists(profile, 0)).toEqual(['바다', 'Other']);
    expect(discoveryArtists(profile, 1)).toEqual(['바다', 'Latest']);
  });

  it('puts repeated listening and real progress above one-off starts, without making old favorites permanent', () => {
    const tracks = [song(1, 'Latest'), song(2, 'Skipped'), song(3, 'Listened'), song(4, 'Old')];
    const profile = listeningProfile(tracks, {
      [id(1)]: stats(1), [id(2)]: stats(3), [id(3)]: stats(3, 3), [id(4)]: stats(6, 5, 180),
    }, NOW);
    expect(profile.replay.map((t) => t.videoId)).toEqual([id(3), id(2), id(4)]);
    expect(discoveryArtists(profile, 0)).toEqual(['Listened', 'Skipped']);
  });

  it('keeps a fresh set distinct from both listening history and duplicate cuts', () => {
    const profile = listeningProfile([song(0, '노을', '파도'), song(1, '바다')]);
    const first = song(11, '바다', '내일');
    const fresh = discoverTracks(profile, [
      { artist: '바다', tracks: [
        song(0), first, song(12, '바다 - Topic', '내일 (Official Audio)'),
        song(13, 'Unrelated'), { ...song(14), durationSec: 3600 }, { ...song(15), durationSec: 15 },
        { ...song(16), unavailable: 'missing' }, { ...song(17), videoId: 'bad' },
      ] },
      { artist: '노을', tracks: [song(20, '노을', '파도 [MV]'), song(21, 'Label', '노을 - 함께'),
        song(22, 'Label', '[MV] 노을 - 파도'), song(23, '노을 - Topic', '함께 (Official Audio)')] },
    ]);
    expect(fresh.map((t) => t.videoId)).toEqual([id(11), id(21)]);
  });

  it('recognizes a bilingual artist credit without learning a label, cover channel or unrelated mention', () => {
    const profile = listeningProfile([song(1, '바다', '어제')]);
    const label = { name: 'Record Label', id: 'UC-channel' };
    const pick = { ...song(2, 'Record Label', "SEA (바다) '내일' Official Audio"), artists: [label] };
    const fresh = discoverTracks(profile, [{ artist: '바다', tracks: [
      pick, song(3, '바다', '내일'), song(4, 'Record Label', '[MV] 바다(SEA) - 어제 (Full Audio)'),
      song(5, 'Other', 'My favorite 바다 songs'), song(6, 'Other', '바다 - 어제 (cover)'),
    ] }]);
    expect(fresh).toEqual([{ ...pick, title: '내일', artists: [{ name: '바다', id: null }] }]);
    expect(pick.artists).toEqual([label]);
  });

  it('keeps version information while removing repeated artist names and video labels', () => {
    const profile = listeningProfile([song(1)]);
    const songs = [song(2, '바다', '바다 - 파도 (Official Audio)'), song(3, '바다', '바다 - 파도 (Live)'),
      song(4, '바다', '바다 - 파도 (Remix) [Official Video]')];
    expect(discoverTracks(profile, [{ artist: '바다', tracks: songs }]).map((t) => t.title))
      .toEqual(['파도', '파도 (Live)', '파도 (Remix)']);
    expect(songs[0]?.title).toBe('바다 - 파도 (Official Audio)');
  });

  it('mixes in related artists from heard seeds and ignores forgotten seeds', () => {
    const profile = listeningProfile([song(1)]);
    const related = [{ seed: id(1), tracks: [song(1), song(20, 'Another')] }, { seed: id(100), tracks: [song(21, 'Other')] }];
    const fresh = discoverTracks(profile, [{ artist: '바다', tracks: Array.from({ length: 9 }, (_, i) => song(2 + i)) }], related);
    expect(fresh).toHaveLength(5);
    expect(fresh.slice(0, 2).map((t) => t.videoId)).toContain(id(20));
    expect(fresh.map((t) => t.videoId)).not.toContain(id(21));
    expect(discoverTracks(listeningProfile([]), [], related)).toEqual([]);
  });

  it('ignores invalid credits, placeholders and unavailable tracks without inventing a seed', () => {
    const empty = listeningProfile([song(1, ''), { ...song(2), artists: [null!] }, song(3, 'N/A'),
      { ...song(4), unavailable: 'missing' }]);
    expect(discoveryArtists(empty)).toEqual([]);
    expect(empty.replay).toEqual([]);
  });
});
