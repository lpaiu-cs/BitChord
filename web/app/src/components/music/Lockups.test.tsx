// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { MusicItem } from '@/data/music/types';
import { restoreLastPlayback, usePlayer } from '@/state/player';
import { TrackLockup } from './Lockups';
import { toTrack } from './play';

vi.mock('@/config', () => ({ config: { ios: true, standalone: true } }));
vi.mock('./TrackMenu', () => ({ TrackMenu: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('uses transport controls for both the title and cover of a current song on iOS', () => {
  const item: MusicItem = {
    id: 'current', title: '밤편지', subtitle: '아이유', artists: [{ name: '아이유', id: null }],
    kind: 'song', album: null, thumbnail: null, durationSec: 200, explicit: false, wide: false,
  };
  restoreLastPlayback({ track: toTrack(item), positionSec: 64 });
  const togglePlay = vi.spyOn(usePlayer.getState(), 'togglePlay').mockImplementation(() => {});
  const playShelf = vi.fn();
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(<TrackLockup item={item} onPlay={playShelf} />));
    const [cover, title] = host.querySelectorAll('button');
    cover!.click();
    title!.click();
    expect(togglePlay).toHaveBeenCalledTimes(2);
    expect(playShelf).not.toHaveBeenCalled();
    act(() => root.render(<TrackLockup item={{ ...item, id: 'different', title: '다른 곡' }} onPlay={playShelf} />));
    host.querySelectorAll('button')[1]!.click();
    expect(playShelf).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    togglePlay.mockRestore();
  }
});
