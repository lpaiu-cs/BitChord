// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';

const pings: string[] = [];
const owners: Array<string | undefined> = [];
const recordShareState = vi.fn();
let owner: string | null = null;
const config = { ios: false };
vi.mock('@/config', () => ({ config }));
vi.mock('@/data/music/deviceHistory', () => ({ recordShareState }));
const ended = new Set<() => void>();
const audio = { currentTime: 0, loading: false };
const player = create<{ nowPlaying: { videoId: string } | null; status: string }>()(() => ({ nowPlaying: null, status: 'idle' }));
const playbackTracking = {
  videostatsPlaybackUrl: { baseUrl: 'https://s.youtube.com/api/stats/playback' },
  videostatsWatchtimeUrl: { baseUrl: 'https://s.youtube.com/api/stats/watchtime' },
};
const execute = vi.fn(async (): Promise<{ data: Record<string, unknown> }> => ({ data: { playbackTracking } }));
const pingStatus = vi.fn(async () => 204);
const pingBody = vi.fn(() => '');

vi.mock('@/state/player', () => ({
  usePlayer: player,
  currentPlayId: () => 'play-receipt',
  getAudio: () => audio,
  getShownPlayhead: () => audio.loading ? null : ({ sec: audio.currentTime, paused: player.getState().status !== 'playing' }),
  onTrackEnded: (listener: () => void) => {
    ended.add(listener);
    return () => ended.delete(listener);
  },
}));
vi.mock('@/extension/bridge', () => ({
  getBridge: () => ({
    call: async (_: string, { url, expectedProfileId }: { url: string; expectedProfileId?: string }) => {
      pings.push(url);
      owners.push(expectedProfileId);
      return { status: await pingStatus(), body: pingBody(), bodyEncoding: 'text' };
    },
  }),
}));
vi.mock('@/extension/useExtension', () => ({ extensionQueryKey: ['extension'] }));
vi.mock('@/extension/useYtAuth', () => ({ ensureYtAuth: async () => ({ signedIn: true }), confirmedYtIdentity: () => owner }));
vi.mock('@/lib/queryClient', () => ({
  queryClient: { getQueryData: () => ({ info: { capabilities: ['yt.stats'] } }), invalidateQueries: async () => {} },
}));
vi.mock('youtubei.js/web', () => ({ Constants: { CLIENTS: { YTMUSIC: { VERSION: '1.0' } } } }));
vi.mock('./youtube/innertube', () => ({
  getSignedInnertube: async () => ({
    session: { player: { signature_timestamp: 1 }, context: { client: { hl: 'en', gl: 'US', visitorData: 'v' } } },
    actions: { execute },
  }),
}));

const { startHistoryReporting, useHistorySettings } = await import('./historyReporting');
const playbacks = () => pings.filter((u) => u.includes('/playback')).length;

describe('history reporting', () => {
  let stop: (() => void) | null = null;
  beforeEach(() => {
    vi.useFakeTimers();
    player.setState({ nowPlaying: null, status: 'idle' });
    pings.length = owners.length = 0;
    owner = null;
    config.ios = false;
    useHistorySettings.getState().setShare(true);
    recordShareState.mockClear();
    audio.currentTime = 0;
    audio.loading = false;
    execute.mockReset();
    pingStatus.mockReset();
    pingBody.mockReset();
    stop = startHistoryReporting();
  });
  afterEach(async () => {
    stop?.();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
  });

  it('closes a play that ran to its end, so a repeat-one loop is a new play', async () => {
    player.setState({ nowPlaying: { videoId: 'abcdefghijk' }, status: 'playing' });
    await vi.advanceTimersByTimeAsync(0);
    expect(playbacks()).toBe(1);

    audio.currentTime = 212;
    ended.forEach((listener) => listener());
    await vi.advanceTimersByTimeAsync(0);
    expect(pings.some((u) => u.includes('/watchtime') && u.includes('final=1') && u.includes('et=212'))).toBe(true);

    // Repeat one: the same video starts over.
    audio.currentTime = 0;
    player.setState({ status: 'buffering' });
    player.setState({ status: 'playing' });
    await vi.advanceTimersByTimeAsync(0);
    expect(playbacks()).toBe(2);
  });

  describe('iOS account history', () => {
    const start = (videoId = 'abcdefghijk') => player.setState({ nowPlaying: { videoId }, status: 'playing' });
    const tick = async (sec: number) => {
      audio.currentTime = sec;
      await vi.advanceTimersByTimeAsync(5_000);
    };
    beforeEach(() => {
      config.ios = true;
      owner = 'listener';
    });

    it('requires actual progress, uses one profile, and only reports continuous ranges', async () => {
      audio.currentTime = 100;
      start();
      await tick(100);
      await tick(175); // seek past the first 75s
      expect(execute).not.toHaveBeenCalled();
      await tick(180);
      expect(playbacks()).toBe(1);
      expect(recordShareState).toHaveBeenCalledWith('listener', 'abcdefghijk', 'sent', 'play-receipt');
      for (const t of [185, 190, 195, 200, 205]) await tick(t);
      const first = new URL(pings[1]!).searchParams;
      expect([first.get('st'), first.get('et')]).toEqual(['175', '205']);
      await tick(8);
      await tick(13);
      player.setState({ status: 'paused' });
      await vi.advanceTimersByTimeAsync(0);
      const second = new URL(pings[2]!).searchParams;
      expect([second.get('st'), second.get('et'), second.get('state')]).toEqual(['8', '13', 'paused']);
      ended.forEach((listener) => listener());
      await vi.advanceTimersByTimeAsync(0);
      expect(owners).toEqual(['listener', 'listener', 'listener']);
    });

    it('does not adopt another account while waiting for the native clock', async () => {
      audio.loading = true;
      start();
      await tick(0);
      owner = 'other';
      audio.loading = false;
      await tick(10);
      await tick(15);
      expect(execute).not.toHaveBeenCalled();
      expect(pings).toEqual([]);
    });

    it('never submits guest playback retroactively when the listener signs in', async () => {
      owner = 'anonymous';
      start();
      await tick(5);
      owner = 'listener';
      await tick(10);
      expect(execute).not.toHaveBeenCalled();
    });

    it.each(['profile switch', 'share disabled'])('drops a late response on %s', async (change) => {
      let finish!: (v: { data: Record<string, unknown> }) => void;
      execute.mockImplementationOnce(() => new Promise((ok) => { finish = ok; }));
      start();
      await tick(5);
      if (change === 'profile switch') owner = 'other';
      else useHistorySettings.getState().setShare(false);
      finish({ data: { playbackTracking } });
      await tick(10);
      expect(pings).toEqual([]);
      expect(recordShareState).not.toHaveBeenCalled();
    });

    it('honors an unavailable track without attempting a report or another client', async () => {
      execute.mockResolvedValueOnce({ data: { playabilityStatus: { status: 'UNPLAYABLE', reason: 'Premium' }, playbackTracking } });
      start();
      await tick(5);
      await tick(10);
      expect(execute).toHaveBeenCalledOnce();
      expect(recordShareState).toHaveBeenCalledWith('listener', 'abcdefghijk', 'unavailable', 'play-receipt');
      expect(pings).toEqual([]);
    });

    it('keeps a failed request to a single attempt even on resume', async () => {
      pingStatus.mockResolvedValueOnce(503);
      start();
      await tick(5);
      player.setState({ status: 'paused' });
      player.setState({ status: 'playing' });
      await tick(10);
      expect(recordShareState).toHaveBeenCalledWith('listener', 'abcdefghijk', 'failed', 'play-receipt');
      expect(pings).toHaveLength(1);
    });

    it('records late success without restarting a closed reporting session', async () => {
      let finish!: (status: number) => void;
      pingStatus.mockReturnValueOnce(new Promise((ok) => { finish = ok; }));
      start();
      await tick(5);
      player.setState({ status: 'paused' });
      ended.forEach((listener) => listener());
      finish(204);
      await tick(10);
      expect(recordShareState).toHaveBeenCalledWith('listener', 'abcdefghijk', 'sent', 'play-receipt');
      expect(pings).toHaveLength(1);
    });

    it('blocks an owner even when the first denial arrives on a later track', async () => {
      owner = 'late-refusal';
      let finish!: (status: number) => void;
      pingStatus.mockReturnValueOnce(new Promise((ok) => { finish = ok; }));
      start();
      await tick(5);
      start('lmnopqrstuv');
      finish(403);
      await tick(10);
      await tick(15);
      expect(pings).toHaveLength(1);
      expect(execute).toHaveBeenCalledOnce();
      expect(recordShareState).toHaveBeenCalledWith('late-refusal', 'abcdefghijk', 'declined', 'play-receipt');
    });

    it('retains the completed play receipt when the final report fails after close', async () => {
      pingStatus.mockResolvedValueOnce(204).mockResolvedValueOnce(503);
      start();
      await tick(5);
      ended.forEach((listener) => listener());
      await vi.advanceTimersByTimeAsync(0);
      expect(recordShareState).toHaveBeenLastCalledWith('listener', 'abcdefghijk', 'partial', 'play-receipt');
    });

    it('stops automatic reporting after a refusal including subsequent queue items for that owner', async () => {
      owner = 'refused-profile';
      pingStatus.mockResolvedValueOnce(429);
      start();
      await tick(5);
      start('lmnopqrstuv');
      await tick(10);
      expect(execute).toHaveBeenCalledOnce();
      expect(pings).toHaveLength(1);
      expect(recordShareState).toHaveBeenCalledWith('refused-profile', 'abcdefghijk', 'declined', 'play-receipt');
      owner = 'other-profile';
      start('abcdefghijk');
      await tick(15);
      expect(owners).toEqual(['refused-profile', 'other-profile']);
    });
  });

  describe('access refusals', () => {
    const start = (videoId = 'abcdefghijk') => player.setState({ nowPlaying: { videoId }, status: 'playing' });

    it.each([401, 403, 429])('does not retry an HTTP %i player refusal on the next sample or resume', async (status) => {
      execute.mockRejectedValueOnce(new Error(`Request to /player failed with status code ${status}`));
      start();
      await vi.advanceTimersByTimeAsync(15_000);
      player.setState({ status: 'paused' });
      player.setState({ status: 'playing' });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(pings).toEqual([]);
      start('lmnopqrstuv');
      await vi.advanceTimersByTimeAsync(0);
      expect(playbacks()).toBe(1);
    });

    it.each([
      { reason: 'bot check', data: { playabilityStatus: { status: 'UNPLAYABLE', reason: 'Sign in to confirm you’re not a bot' }, playbackTracking } },
      { reason: 'login requirement', data: { playabilityStatus: { status: 'LOGIN_REQUIRED' }, playbackTracking } },
      { reason: 'API error', data: { error: { code: 403 }, playbackTracking } },
      { reason: 'missing tracking URLs', data: { playabilityStatus: { status: 'OK' } } },
    ])('stops after a $reason even if the request succeeded', async ({ data }) => {
      execute.mockResolvedValueOnce({ data });
      start();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(pings).toEqual([]);
    });

    it('honors a structured refusal even when the stats request returns HTTP 200', async () => {
      pingStatus.mockResolvedValueOnce(200);
      pingBody.mockReturnValueOnce(JSON.stringify({ error: { status: 'PERMISSION_DENIED' } }));
      start();
      audio.currentTime = 40;
      await vi.advanceTimersByTimeAsync(15_000);
      ended.forEach((listener) => listener());
      await vi.advanceTimersByTimeAsync(0);
      expect(pings).toHaveLength(1);
      expect(execute).toHaveBeenCalledOnce();
    });

    it('stops after a refused playback ping and treats the next loop as a new play', async () => {
      pingStatus.mockResolvedValueOnce(429);
      start();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(pings).toHaveLength(1);
      ended.forEach((listener) => listener());
      player.setState({ status: 'buffering' });
      start();
      await vi.advanceTimersByTimeAsync(0);
      expect(playbacks()).toBe(2);
    });

    it('does not let a late refusal stop the next play of the same video', async () => {
      let refuse!: (status: number) => void;
      pingStatus.mockReturnValueOnce(new Promise((resolve) => { refuse = resolve; }));
      start();
      await vi.advanceTimersByTimeAsync(0);
      ended.forEach((listener) => listener());
      player.setState({ status: 'buffering' });
      start();
      await vi.advanceTimersByTimeAsync(0);
      expect(playbacks()).toBe(2);
      refuse(403);
      audio.currentTime = 35;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pings.at(-1)).toContain('/watchtime?');
    });

    it.each(['watchtime', 'atr'])('stops ongoing and final pings after a refused %s ping', async (endpoint) => {
      if (endpoint === 'atr') {
        execute.mockResolvedValueOnce({ data: { playbackTracking: {
          ...playbackTracking, atrUrl: { baseUrl: 'https://s.youtube.com/api/stats/atr' },
        } } });
      }
      pingStatus.mockResolvedValueOnce(204).mockResolvedValueOnce(403);
      start();
      await vi.advanceTimersByTimeAsync(0);
      audio.currentTime = endpoint === 'atr' ? 6 : 31;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(pings[1]).toContain('/' + endpoint + '?');
      audio.currentTime = 70;
      await vi.advanceTimersByTimeAsync(10_000);
      player.setState({ status: 'paused' });
      ended.forEach((listener) => listener());
      await vi.advanceTimersByTimeAsync(0);
      expect(pings).toHaveLength(2);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it('still retries a transient failure after the normal delay', async () => {
      pingStatus.mockResolvedValueOnce(503);
      start();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(playbacks()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(playbacks()).toBe(2);
    });
  });
});
