import { expect, it, vi } from 'vitest';
import { matchToYouTube } from './api';
import { searchSongs } from '@/data/music/api';

vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/data/music/api', () => ({ searchSongs: vi.fn() }));

const song = { id: 'a', title: '밤편지', artist: '아이유', durationMs: 254000, album: 'Palette', imageUrl: 'art' };
const upload = (title: string, artist: string) => ({
  title, videoId: title, artists: [{ name: artist, id: null }], thumbnail: null, durationSec: 254,
  index: null, plays: null, album: null, explicit: false,
});

it('matches a Korean artist credit in a video title and skips alternate takes', async () => {
  vi.mocked(searchSongs).mockResolvedValue([
    upload('밤편지 (Live)', '아이유'), upload('아이유(IU) - 밤편지 [가사/Lyrics]', 'Lyrics channel'),
  ]);
  expect(await matchToYouTube(song)).toMatchObject({ title: '아이유(IU) - 밤편지 [가사/Lyrics]', thumbnail: 'art' });
  expect(searchSongs).toHaveBeenCalledWith('밤편지 아이유');
});

it('leaves a Spotify row unmatched when only unrelated uploads turn up', async () => {
  vi.mocked(searchSongs).mockResolvedValue([upload('밤편지', 'Another singer'), upload('밤편지 (Cover)', '아이유')]);
  expect(await matchToYouTube({ ...song, id: 'b' })).toBeNull();
});

it('requires a matching channel or an explicit artist credit even for the exact title and runtime', async () => {
  const uncredited = { ...upload('밤편지', ''), artists: [] };
  vi.mocked(searchSongs).mockResolvedValue([uncredited]);
  expect(await matchToYouTube({ ...song, id: 'e' })).toBeNull();
  vi.mocked(searchSongs).mockResolvedValue([uncredited, { ...uncredited, title: '아이유 - 밤편지' }]);
  expect(await matchToYouTube({ ...song, id: 'f' })).toMatchObject({ title: '아이유 - 밤편지' });
});

it('prefers an artist upload with the right runtime to a concert or a lyrics reupload', async () => {
  vi.mocked(searchSongs).mockResolvedValue([
    upload('아이유 IU - 밤편지 Through the Night @ 아이유 콘서트', 'MusicLive'),
    upload('IU - Through the Night [Lyrics]', 'Another channel'),
    upload('Through the Night (밤편지)', '이지금 [IU Official]'),
  ]);
  const result = await matchToYouTube({ ...song, id: 'c', title: 'Through the Night', artist: 'IU' });
  expect(result?.title).toBe('Through the Night (밤편지)');
});

it('does not give a stage recording priority simply because the artist posted it', async () => {
  vi.mocked(searchSongs).mockResolvedValue([
    upload("NewJeans (뉴진스) 'Ditto' Stage Cam @ Music Festival", 'NewJeans'),
    upload('NewJeans (뉴진스) - Ditto [가사/Lyrics]', 'Lyrics channel'),
  ]);
  const result = await matchToYouTube({ ...song, id: 'd', title: 'Ditto', artist: 'NewJeans' });
  expect(result?.title).toBe('NewJeans (뉴진스) - Ditto [가사/Lyrics]');
});
