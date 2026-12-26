import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { YTMusic, YTNodes } from 'youtubei.js';
import { fetchAlbum, fetchBrowse, fetchHome, fetchPlaylist, fetchRadio, fetchSuggestions, searchSongs } from './api';
import { isYouTubeAccessDenied } from '@/playback/youtube/access';
import { mapAlbum } from './mappers';
import { searchYouTubePlaylists, searchYouTubeVideos, youtubeHistory } from './youtube';
import { youtubeTracks } from './youtubeMappers';

const { search, getHistory, execute, getPlaylist, getSearchSuggestions } = vi.hoisted(() => ({
  search: vi.fn(), getHistory: vi.fn(), execute: vi.fn(), getPlaylist: vi.fn(), getSearchSuggestions: vi.fn(),
}));
vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/playback/youtube/innertube', () => ({
  getDiscoveryClient: async (as: string) => {
    if (as === 'public') return { search, getSearchSuggestions, getPlaylist };
    if (as === 'current') return { actions: { execute }, getPlaylist };
    if (as === 'signed') return { getHistory };
    throw new Error('unexpected client');
  },
}));

// The fields used from actual WEB renderers, parsed with the installed library.
const video = new YTNodes.Video({
  videoId: 'abcdefghijk', title: { runs: [{ text: '밤편지' }] },
  ownerText: { runs: [{ text: 'IU - Topic' }] }, lengthText: { simpleText: '4:14' },
  thumbnail: { thumbnails: [{ url: 'small', width: 120 }, { url: 'large', width: 480 }] },
});
const lockup = (kind = 'VIDEO', id = 'bbbbbbbbbbb', badgeStyle = 'THUMBNAIL_OVERLAY_BADGE_STYLE_DEFAULT') => new YTNodes.LockupView({
  contentId: id, contentType: 'LOCKUP_CONTENT_TYPE_' + kind,
  metadata: { lockupMetadataViewModel: {
    title: { content: 'Through the Night' },
    metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: 'IU' } }] }] } },
  } },
  contentImage: { thumbnailViewModel: {
    image: { sources: [{ width: 480, height: 360, url: 'art' }] },
    overlays: [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { text: '1:04:14', badgeStyle } }] } }],
  } },
});
const panel = (id: string) => new YTNodes.PlaylistPanelVideo({
  videoId: id, title: { simpleText: 'Mix track' }, shortBylineText: { simpleText: 'IU' }, lengthText: { simpleText: '3:00' },
});
const watch = (contents: unknown[], related: unknown[] = []) => ({
  contents: { item: () => ({ playlist: { contents }, secondary_results: [{ type: 'ItemSection', contents: related }] }) },
});

beforeEach(() => vi.resetAllMocks());

describe('Korean albums with greyed Music rows', () => {
  const id = 'MPREb_WOciJ8HA7tx';
  const capture = (name = 'browse-album-kr-greyed') => JSON.parse(
    readFileSync(new URL(`../../../../fixtures/innertube/${name}.json`, import.meta.url), 'utf8'),
  );
  const rows = (data: ReturnType<typeof capture>) =>
    data.contents.twoColumnBrowseResultsRenderer.secondaryContents.sectionListRenderer.contents[0].musicShelfRenderer.contents;

  it('recovers the ten Palette tracks by public video id in album order, including older playlist pages', async () => {
    const data = capture();
    expect(mapAlbum(id, new YTMusic.Album({ success: true, status_code: 200, data } as never)).tracks).toEqual([]);
    const videos = rows(data).map((row: { musicResponsiveListItemRenderer: { playlistItemData: { videoId: string } } }) =>
      lockup('VIDEO', row.musicResponsiveListItemRenderer.playlistItemData.videoId));
    execute.mockResolvedValue({ success: true, status_code: 200, data });
    getPlaylist.mockResolvedValue({ items: videos.slice(5), has_continuation: true,
      getContinuation: async () => ({ items: [lockup(), ...videos.slice(0, 5)] }) });
    const album = await fetchAlbum(id);
    expect(getPlaylist).toHaveBeenCalledWith('OLAK5uy_luFMOW_sxoO68xckOcm-uJOIPFquAZpj4');
    expect(album.title).toBe('Palette');
    expect(album.tracks).toHaveLength(10);
    expect(album.tracks[0]).toMatchObject({ videoId: '8ykMyNHAdKk', index: 1, durationSec: 177 });
    expect(album.tracks[7]).toMatchObject({ videoId: '6744glqD6lk', index: 8, durationSec: 254 });
    expect(album.tracks[7]?.title).toContain('밤편지');
    expect(album.tracks.map((t) => t.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('preserves Music tracks and only adds exact publicly available matches, keeping original numbering', async () => {
    const data = capture();
    rows(data)[0] = rows(capture('browse-album'))[0];
    execute.mockResolvedValue({ success: true, status_code: 200, data });
    getPlaylist.mockResolvedValue({ items: [lockup(), lockup('VIDEO', '6744glqD6lk'),
      { type: 'PlaylistVideo', id: '2C1Jg04INb4', is_playable: false }] });
    const album = await fetchAlbum(id);
    expect(album.tracks.map((t) => t.index)).toEqual([1, 8]);
    getPlaylist.mockRejectedValue(new Error('offline'));
    expect((await fetchAlbum(id)).tracks).toEqual(album.tracks.slice(0, 1));
  });

  it('does no extra request for a complete album and allows retry on a failed empty one', async () => {
    execute.mockResolvedValueOnce({ data: capture('browse-album') }).mockResolvedValueOnce({ data: capture() });
    expect((await fetchAlbum(id)).tracks.length).toBeGreaterThan(0);
    expect(getPlaylist).not.toHaveBeenCalled();
    getPlaylist.mockRejectedValue(new Error('offline'));
    await expect(fetchAlbum(id)).rejects.toThrow('offline');
  });
});

describe('YouTube WEB on iOS', () => {
  it('maps classic and lockup rows, excluding unplayable items, Shorts and other cards', () => {
    const rows = [video, lockup(), lockup('SHORT'), lockup('PLAYLIST'),
      lockup('VIDEO', 'live', 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE'),
      { type: 'PlaylistVideo', is_playable: false, id: 'private', title: { text: 'Private' } },
      { type: 'Video', is_live: true, video_id: 'live', title: { text: 'Live' } }, { type: 'AdSlot' }];
    const tracks = youtubeTracks(rows);
    expect(tracks).toMatchObject([
      { videoId: 'abcdefghijk', title: '밤편지', artists: [{ name: 'IU' }], durationSec: 254, thumbnail: 'large' },
      { videoId: 'bbbbbbbbbbb', title: 'Through the Night', artists: [{ name: 'IU' }], durationSec: 3854, thumbnail: 'art' },
    ]);
  });

  it('uses the video filter for song search and import, with distinct ids and a continuation', async () => {
    search.mockResolvedValue({ results: [video, video], has_continuation: true, getContinuation: async () => ({ results: [lockup()] }) });
    const page = await searchYouTubeVideos('밤편지');
    expect(page.data).toHaveLength(1);
    expect((await page.next!()).data[0]?.videoId).toBe('bbbbbbbbbbb');
    expect((await searchSongs('밤편지'))[0]?.title).toBe('밤편지');
    expect(search).toHaveBeenLastCalledWith('밤편지', { type: 'video' });
  });

  it('distinguishes a YouTube confirmation prompt from a genuinely empty search', async () => {
    const prompt = new YTNodes.BackgroundPromo({
      title: { runs: [{ text: 'Confirm your age' }] },
      bodyText: { runs: [{ text: 'These results may be inappropriate for some users.' }] },
      icon: { iconType: 'EMPTY_SEARCH' },
      ctaButton: { buttonRenderer: { text: { runs: [{ text: 'Sign in' }] } } },
    });
    const empty = new YTNodes.BackgroundPromo({
      title: { runs: [{ text: 'No results found' }] }, icon: { iconType: 'EMPTY_SEARCH' },
    });
    search.mockResolvedValueOnce({ results: [prompt] }).mockResolvedValueOnce({ results: [empty] });
    const result = searchYouTubeVideos('test');
    await expect(result).rejects.toThrow('Confirm your age');
    expect(await result.catch(isYouTubeAccessDenied)).toBe(false);
    expect(search).toHaveBeenCalledTimes(1);
    expect((await searchYouTubeVideos('none')).data).toEqual([]);
  });

  it('keeps Korean suggestions intact and never offers broken or duplicate completions', async () => {
    getSearchSuggestions.mockResolvedValue(['아이유 밤편지', '아이유 밤편지', '아이유 �']);
    expect((await fetchSuggestions('아이유')).queries).toEqual([{ text: '아이유 밤편지', typed: '아이유', rest: ' 밤편지' }]);
  });

  it('prioritizes curated playlists and keeps rendering when one shelf fails', async () => {
    search.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ results: [lockup('PLAYLIST', 'PLdemo'), lockup('PLAYLIST', 'RDCLAKdemo')] });
    const home = await fetchHome();
    expect(home.data).toHaveLength(2);
    expect(home.data[0]?.items[0]?.id).toBe('RDCLAKdemo');
    const page = await searchYouTubePlaylists('indie');
    expect(page.data[0]?.kind).toBe('playlist');
    expect(search).toHaveBeenLastCalledWith('indie', { type: 'playlist' });
  });

  it('reads full editorial lists with continuations, and watch-only dynamic mixes via next', async () => {
    getPlaylist.mockResolvedValue({ info: { title: 'My playlist' }, items: [video], has_continuation: true,
      getContinuation: async () => ({ items: [lockup()] }) });
    const { page, more } = await fetchPlaylist('VLRDCLAKdemo');
    expect(getPlaylist).toHaveBeenCalledWith('RDCLAKdemo');
    expect(page.tracks[0]?.title).toBe('밤편지');
    expect((await more!()).data[0]?.title).toBe('Through the Night');
    execute.mockResolvedValue(watch([panel('ccccccccccc')]));
    expect((await fetchPlaylist('RDEMdemo')).page.tracks[0]?.artists[0]?.name).toBe('IU');
    expect(execute).toHaveBeenCalledWith('/next', expect.objectContaining({ playlistId: 'RDEMdemo' }));
  });

  it('keeps mix order, skips the seed, and uses watch recommendations if no mix exists', async () => {
    execute.mockResolvedValueOnce(watch([panel(video.video_id), panel('ccccccccccc'), panel('ccccccccccc')], [lockup()]));
    const radio = await fetchRadio(video.video_id);
    expect(execute).toHaveBeenCalledWith('/next', { videoId: video.video_id, playlistId: 'RD' + video.video_id, parse: true });
    expect(radio.candidates[0]?.track.videoId).toBe('ccccccccccc');
    expect(radio.candidates.every((c) => c.track.videoId !== video.video_id)).toBe(true);
    execute.mockRejectedValueOnce(new Error('no mix')).mockResolvedValueOnce(watch([], [video, lockup()]));
    const page = await fetchBrowse({ browseId: 'related', params: video.video_id });
    expect(page.tracks.map((t) => t.videoId)).toEqual(['bbbbbbbbbbb']);
  });

  it.each([401, 403, 429])('does not replace a denied mix with a second watch request (HTTP %i)', async (code) => {
    execute.mockRejectedValueOnce(new Error('Request failed with status code ' + code));
    await expect(fetchRadio(video.video_id)).rejects.toThrow(String(code));
    expect(execute).toHaveBeenCalledOnce();
  });

  it('reads the account history in date-section order with older pages', async () => {
    getHistory.mockResolvedValue({ sections: [{ contents: [video] }, { contents: [lockup()] }], has_continuation: true,
      getContinuation: async () => ({ sections: [{ contents: [video] }] }) });
    const history = await youtubeHistory('listener');
    expect(history.data.map((track) => track.title)).toEqual(['밤편지', 'Through the Night']);
    expect((await history.next!()).data[0]?.title).toBe('밤편지');
  });
});
