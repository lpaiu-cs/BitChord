// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { asEntry } from '@/playback/queue/timeline';
import { usePlayer } from './player';

const radio = vi.hoisted(() => vi.fn());
vi.mock('@/data/music/api', () => ({ fetchRadio: radio }));
vi.mock('@/config', () => ({ config: { ios: true, standalone: true } }));

function song(id: string): Track {
  return {
    videoId: id, title: id, artists: [{ name: 'IU', id: null }], album: null,
    durationSec: 200, explicit: false, thumbnail: null, index: null, plays: null,
  };
}
const album = { title: 'Palette', type: 'album' } as const;
const player = usePlayer.getState;
const remaining = () => player().queue.slice(player().index + 1).map((e) => e.track.videoId);

beforeEach(() => {
  radio.mockReset();
  const queue = ['current', 'album1', 'album2'].map((id) => asEntry(song(id), 'context', album));
  usePlayer.setState({ queue, index: 0, shuffle: false, autoplay: false });
});

it('keeps queued songs across a jump, a single search pick and a shuffle round trip', () => {
  player().addToQueue([song('a'), song('b'), song('c')]);
  player().jumpTo(3);
  expect(remaining()).toEqual(['a', 'b', 'album1', 'album2']);
  player().toggleShuffle();
  player().moveToNext(player().index + 2);
  player().playTrack(song('picked'), { title: 'Search', type: 'search' });
  player().toggleShuffle();
  expect(remaining()).toEqual(['b', 'a', 'album1', 'album2']);
});

it('keeps additions during a station request and does not discard the album if loading fails', async () => {
  player().addToQueue([song('manual')]);
  radio.mockRejectedValueOnce(new Error('offline'));
  await expect(player().startRadio(song('current'))).rejects.toThrow('offline');
  expect(remaining()).toEqual(['manual', 'album1', 'album2']);
  radio.mockResolvedValueOnce({ candidates: [{ track: song('radio'), isVideo: false }], seedIsVideo: false });
  const pending = player().startRadio(song('current'));
  player().addToQueue([song('during')]);
  await pending;
  expect(remaining()).toEqual(['manual', 'during', 'radio']);
});

it('ignores a late station response after a different entry with the same track ID starts', async () => {
  radio.mockResolvedValueOnce({ candidates: [{ track: song('radio'), isVideo: false }], seedIsVideo: false });
  const pending = player().startRadio(song('current'));
  player().playTrack(song('current'), { title: 'Home', type: 'home' });
  await pending;
  expect(remaining()).toEqual(['album1', 'album2']);
});
