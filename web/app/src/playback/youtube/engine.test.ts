// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { fetchTrackAudio } from '../automix/fetchAudio';
import { downloadTrack } from '../download';
import { useTrackLog } from '../trackLog';
import { YouTubeEngine } from './engine';
import { forgetAhead, onSessionChanged, VerificationRequiredError } from './resolver';

const session = vi.hoisted(() => ({
  guest: { actions: { execute: vi.fn() }, session: {} },
  account: { actions: { execute: vi.fn() }, session: {} },
  signedIn: false,
  configure: vi.fn(),
  addEventListener: vi.fn(),
  loadFile: vi.fn(),
  unload: vi.fn(),
}));

vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/extension/useYtAuth', () => ({ confirmedYtIdentity: () => null, ytAuthSnapshot: () => ({ signedIn: session.signedIn }) }));
vi.mock('./innertube', () => ({
  getInnertube: async () => session.guest,
  getSignedInnertube: async () => session.account,
}));
vi.mock('./botguard', () => ({ botguard: {} }));
vi.mock('youtubei.js/web', () => ({
  Utils: { generateRandomString: () => 'test' },
  YT: { VideoInfo: class { constructor([response]: object[]) { Object.assign(this, response); } } },
}));
vi.mock('shaka-player/dist/shaka-player.compiled', () => ({
  default: {
    util: { Error: class extends Error { static Code = { BAD_HTTP_STATUS: 1001 }; } },
    polyfill: { installAll() {} },
    Player: class {
      configure = session.configure;
      attach() {}
      getNetworkingEngine() { return null; }
      addEventListener = session.addEventListener;
      unload = session.unload;
      load = session.loadFile;
    },
  },
}));

afterEach(() => {
  onSessionChanged();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.resetAllMocks();
  session.signedIn = false;
  const check = { playability_status: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } };
  session.guest.actions.execute.mockResolvedValue(check);
  session.account.actions.execute.mockResolvedValue(check);
});

it('waits for an explicit retry to use the signed-in session and stops if the check is still required', async () => {
  const engine = new YouTubeEngine(document.createElement('audio'));
  const id = 'abcdefghijk';
  await expect(engine.load(id)).rejects.toBeInstanceOf(VerificationRequiredError);
  session.signedIn = true;
  await engine.prepare(id);
  expect(session.account.actions.execute).not.toHaveBeenCalled();
  await expect(engine.load(id, { manualRetry: true })).rejects.toBeInstanceOf(VerificationRequiredError);
  expect(session.account.actions.execute).toHaveBeenCalledOnce();
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
});

it('keeps the signed-in retry after a successful player response followed by a file error', async () => {
  const engine = new YouTubeEngine(document.createElement('audio'));
  const id = 'babcdefghij';
  await expect(engine.load(id)).rejects.toBeInstanceOf(VerificationRequiredError);
  session.signedIn = true;
  const url = 'https://example.invalid/test.m4a';
  const format = { has_audio: true, mime_type: 'audio/mp4', url, decipher: async () => url };
  session.account.actions.execute.mockResolvedValueOnce({
    playability_status: { status: 'OK' }, streaming_data: { adaptive_formats: [format] },
  });
  session.loadFile.mockRejectedValueOnce(new Error('HTTP 403'));
  await expect(engine.load(id, { manualRetry: true })).rejects.toThrow('Couldn’t load the audio');
  expect(session.loadFile).toHaveBeenCalledOnce();
  await expect(engine.load(id, { manualRetry: true })).rejects.toBeInstanceOf(VerificationRequiredError);
  expect(session.account.actions.execute).toHaveBeenCalledTimes(2);
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
});

it('uses the signed-in session for an iOS download retry, but not for background analysis', async () => {
  const track: Track = {
    videoId: 'cabcdefghij', title: '밤편지', artists: [], album: null, durationSec: 253,
    explicit: false, thumbnail: null, index: null, plays: null,
  };
  await downloadTrack(track);
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  session.signedIn = true;
  await expect(fetchTrackAudio(track.videoId)).rejects.toBeInstanceOf(VerificationRequiredError);
  expect(session.account.actions.execute).not.toHaveBeenCalled();
  await downloadTrack(track);
  expect(session.account.actions.execute).toHaveBeenCalledOnce();
  expect(session.guest.actions.execute).toHaveBeenCalledTimes(2);
});

const master = 'https://manifest.googlevideo.com/master.m3u8';
const playlist = 'https://manifest.googlevideo.com/audio.m3u8';
const hls = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,DEFAULT=YES,GROUP-ID="234",URI="' + playlist + '"',
  '#EXT-X-STREAM-INF:CODECS="avc1.123,mp4a.40.2",AUDIO="234"',
  'video.m3u8',
].join('\n');

function nativeAudio() {
  const audio = document.createElement('audio');
  // happy-dom does not expose the media readiness constants.
  vi.stubGlobal('HTMLMediaElement', { HAVE_FUTURE_DATA: 3, HAVE_METADATA: 1 });
  vi.spyOn(audio, 'canPlayType').mockReturnValue('probably');
  vi.spyOn(audio, 'play').mockResolvedValue(undefined);
  Object.defineProperty(audio, 'readyState', { value: HTMLMediaElement.HAVE_FUTURE_DATA });
  const file = 'https://example.invalid/test.m4a';
  const decipher = vi.fn(async () => file);
  session.guest.actions.execute.mockResolvedValue({
    playability_status: { status: 'OK' }, basic_info: { duration: 45798 },
    streaming_data: {
      hls_manifest_url: master,
      adaptive_formats: [{ itag: 140, has_audio: true, mime_type: 'audio/mp4', url: file, decipher }],
    },
  });
  session.loadFile.mockResolvedValue(undefined);
  session.unload.mockResolvedValue(undefined);
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response(hls));
  vi.stubGlobal('fetch', fetch);
  return { engine: new YouTubeEngine(audio), audio, fetch, decipher, file };
}

it.each([401, 403, 429])('stops an iOS download on HTTP %d without refreshing the URL', async (status) => {
  const { fetch } = nativeAudio();
  fetch.mockResolvedValue(new Response('', { status }));
  await expect(fetchTrackAudio('declinedaud')).rejects.toThrow(`HTTP ${status}`);
  expect(fetch).toHaveBeenCalledOnce();
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  expect(session.account.actions.execute).not.toHaveBeenCalled();
});

it('does not replace a prefetched player response after a media load refusal', async () => {
  const { engine, fetch } = nativeAudio();
  session.loadFile.mockRejectedValueOnce(new Error('HTTP 403'));
  await engine.prepare('blockedfile');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  await expect(engine.load('blockedfile')).rejects.toThrow('Couldn’t load the audio');
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  expect(session.loadFile).toHaveBeenCalledOnce();
});

it('ends network recovery when the player endpoint returns a refusal', async () => {
  const { engine, audio } = nativeAudio();
  vi.useFakeTimers();
  const fatal = vi.fn();
  engine.onFatal = fatal;
  await engine.load('refuserecov');
  session.guest.actions.execute.mockRejectedValueOnce(new Error('HTTP 429'));
  Object.defineProperties(audio, { currentTime: { value: 24, writable: true }, paused: { value: false } });
  audio.dispatchEvent(new Event('waiting'));
  await vi.advanceTimersByTimeAsync(45_000);
  expect(fatal).toHaveBeenCalledExactlyOnceWith('refuserecov', expect.stringContaining('429'), false, 24);
  expect(session.guest.actions.execute).toHaveBeenCalledTimes(2);
});

it('stops the web media player instead of switching clients on a midstream HTTP 429', async () => {
  const { engine, audio } = nativeAudio();
  engine.onFatal = vi.fn();
  await engine.load('ratelimited');
  Object.defineProperty(audio, 'currentTime', { value: 24 });
  const onError = session.addEventListener.mock.calls.find(([event]) => event === 'error')![1];
  onError({ detail: { code: 1001, data: [playlist, 429] } });
  expect(engine.onFatal).toHaveBeenCalledExactlyOnceWith('ratelimited', expect.stringContaining('declined'), false, 24);
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
});

it('lets native iOS audio resume after a buffer gap without a JavaScript rate change', async () => {
  const { engine } = nativeAudio();
  await engine.load('longmixtest');
  expect(session.configure).toHaveBeenCalledWith(expect.objectContaining({
    streaming: expect.objectContaining({ preferNativeHls: true, rebufferingGoal: 0 }),
  }));
  await engine.stop();
});

it('starts a long mix on native audio-only HLS at the saved position', async () => {
  const { engine, fetch, decipher } = nativeAudio();
  const result = await engine.load('longmixtest', { startSec: 40_000 });
  expect(result.format).toBe('HLS AAC direct');
  expect(result.durationSec).toBe(45798);
  expect(fetch).toHaveBeenCalledOnce();
  expect(session.loadFile).toHaveBeenCalledWith(playlist, 40_000, 'application/vnd.apple.mpegurl');
  expect(decipher).not.toHaveBeenCalled();
  await engine.stop();
});

it('starts WebKit on the selected HLS source before Shaka finishes, without a second play on completion', async () => {
  const { engine, audio } = nativeAudio();
  let finish!: () => void;
  const loading = new Promise<void>((resolve) => { finish = resolve; });
  session.loadFile.mockImplementationOnce((url: string) => {
    audio.src = 'https://manifest.googlevideo.com/previous.m3u8';
    audio.dispatchEvent(new Event('loadstart'));
    expect(audio.play).not.toHaveBeenCalled();
    audio.src = url;
    audio.dispatchEvent(new Event('loadstart'));
    audio.dispatchEvent(new Event('loadstart'));
    return loading;
  });
  const started = engine.load('startsooner');
  await vi.waitFor(() => expect(audio.play).toHaveBeenCalledOnce());
  expect(engine.isLoading).toBe(true);
  finish();
  await started;
  audio.dispatchEvent(new Event('loadstart'));
  expect(audio.play).toHaveBeenCalledOnce();
  expect(session.unload).toHaveBeenCalledWith(false);
  await engine.stop();
});

it('measures first audio at playing even while the native caption wait is still running', async () => {
  const { engine, audio } = nativeAudio();
  vi.useFakeTimers();
  session.loadFile.mockImplementationOnce(async (url: string) => {
    audio.src = url;
    audio.dispatchEvent(new Event('loadstart'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    audio.dispatchEvent(new Event('playing'));
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  const started = engine.load('firstsample');
  await vi.advanceTimersByTimeAsync(750);
  await started;
  expect(useTrackLog.getState().lines.at(-1)?.message).toContain('first audio after 200ms');
  await engine.stop();
});

it.each([{ startSec: 1_840, autoplay: true }, { startSec: 0, autoplay: false }])(
  'does not play from zero during a seek or a paused load (%o)', async (options) => {
    const { engine, audio } = nativeAudio();
    session.loadFile.mockImplementationOnce(async (url: string) => {
      audio.src = url;
      audio.dispatchEvent(new Event('loadstart'));
      expect(audio.play).not.toHaveBeenCalled();
    });
    await engine.load('holdtheplay', options);
    expect(audio.play).toHaveBeenCalledTimes(options.autoplay ? 1 : 0);
    await engine.stop();
  },
);

it('never starts an abandoned HLS load, even if its loadstart arrives late', async () => {
  const { engine, audio } = nativeAudio();
  let finish!: () => void;
  session.loadFile.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const previous = expect(engine.load('abandoned01')).rejects.toMatchObject({ name: 'SupersededError' });
  await vi.waitFor(() => expect(session.loadFile).toHaveBeenCalledOnce());
  await engine.stop();
  audio.src = playlist;
  audio.dispatchEvent(new Event('loadstart'));
  finish();
  await previous;
  expect(audio.play).not.toHaveBeenCalled();
});

it.each(['NotAllowedError', 'AbortError'])('keeps a blocked or paused early play ready for a tap (%s)', async (name) => {
  const { engine, audio } = nativeAudio();
  vi.mocked(audio.play).mockRejectedValueOnce(new DOMException('Tap to play', name));
  session.loadFile.mockImplementationOnce(async (url: string) => {
    audio.src = url;
    audio.dispatchEvent(new Event('loadstart'));
  });
  await expect(engine.load('taprequired')).resolves.toMatchObject({ format: 'HLS AAC direct' });
  expect(audio.play).toHaveBeenCalledOnce();
  expect(useTrackLog.getState().lines.at(-1)?.message).toContain('loaded paused');
  await engine.stop();
});

it('keeps a rapid pause and resume during HLS loading even if the first play rejects late', async () => {
  const { engine, audio } = nativeAudio();
  let cancel!: (reason: unknown) => void;
  let paused = true;
  Object.defineProperty(audio, 'paused', { get: () => paused });
  vi.mocked(audio.play).mockImplementationOnce(() => {
    paused = false;
    return new Promise<void>((_, reject) => { cancel = reject; });
  }).mockImplementationOnce(async () => {
    paused = false;
    audio.dispatchEvent(new Event('play'));
    audio.dispatchEvent(new Event('playing'));
  });
  session.loadFile.mockImplementationOnce(async (url: string) => {
    audio.src = url;
    audio.dispatchEvent(new Event('loadstart'));
    paused = true;
    audio.dispatchEvent(new Event('pause'));
    await audio.play();
    cancel(new DOMException('Interrupted by pause', 'AbortError'));
  });
  await expect(engine.load('rapidresume')).resolves.toMatchObject({ format: 'HLS AAC direct' });
  expect(audio.paused).toBe(false);
  expect(audio.play).toHaveBeenCalledTimes(2);
  expect(session.unload).toHaveBeenCalledOnce();
  await engine.stop();
});

it('still reports a real media error when WebKit aborts early playback', async () => {
  const { engine, audio } = nativeAudio();
  vi.mocked(audio.play).mockRejectedValueOnce(new DOMException('Source failed', 'AbortError'));
  session.loadFile.mockImplementationOnce(async (url: string) => {
    audio.src = url;
    audio.dispatchEvent(new Event('loadstart'));
    Object.defineProperty(audio, 'error', { value: { code: 2 } });
  });
  await expect(engine.load('mediafailed')).rejects.toThrow('Couldn’t load the audio');
  expect(audio.play).toHaveBeenCalledOnce();
  expect(session.unload).toHaveBeenCalledTimes(2);
});

it('uses the plain AAC file if HLS offers no standalone audio', async () => {
  const { engine, fetch, file } = nativeAudio();
  fetch.mockResolvedValueOnce(new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4321\nvideo.m3u8'));
  await engine.load('fileonlymix', { startSec: 123 });
  expect(session.loadFile).toHaveBeenCalledWith(file, 123, 'audio/mp4');
  await engine.stop();
});

it('does not fall through to another stream when the playlist request was denied', async () => {
  const { engine, fetch, decipher } = nativeAudio();
  fetch.mockResolvedValueOnce(new Response('', { status: 403 }));
  await expect(engine.load('accesscheck')).rejects.toThrow('HTTP 403');
  expect(fetch).toHaveBeenCalledOnce();
  expect(decipher).not.toHaveBeenCalled();
  expect(session.loadFile).not.toHaveBeenCalled();
});

it('clears a stuck play request and lets a later explicit retry start', async () => {
  const { engine, audio } = nativeAudio();
  vi.spyOn(audio, 'play').mockImplementationOnce(() => new Promise(() => {}));
  vi.useFakeTimers();
  const failed = expect(engine.load('timeouttest')).rejects.toThrow('Timed out waiting for audio playback');
  await vi.advanceTimersByTimeAsync(16_000);
  await failed;
  expect(engine.isLoading).toBe(false);
  expect(session.unload).toHaveBeenCalledTimes(2);
  await expect(engine.load('timeouttest', { manualRetry: true })).resolves.toMatchObject({ format: 'HLS AAC direct' });
  await engine.stop();
});

it('drops a late audio playlist when the listener selects another track', async () => {
  const { engine, fetch } = nativeAudio();
  let resolve!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise<Response>((r) => { resolve = r; }));
  const previous = expect(engine.load('oldplaylist')).rejects.toMatchObject({ name: 'SupersededError' });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  await engine.load('newplaylist');
  resolve(new Response(hls));
  await previous;
  expect(session.loadFile).toHaveBeenCalledOnce();
  expect(session.unload).toHaveBeenCalledTimes(2);
  await engine.stop();
});

it('refreshes a prefetched response once after a metadata timeout', async () => {
  const { engine } = nativeAudio();
  session.loadFile.mockImplementationOnce(() => new Promise(() => {}));
  vi.useFakeTimers();
  await engine.prepare('prefetched1');
  const result = engine.load('prefetched1').catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(await result).toMatchObject({ videoId: 'prefetched1' });
  expect(session.guest.actions.execute).toHaveBeenCalledTimes(2);
  expect(session.loadFile).toHaveBeenCalledTimes(2);
  await engine.stop();
});

it('prepares only the next audio URL once and shares the pending playlist with Play', async () => {
  const { engine, fetch, audio } = nativeAudio();
  let finish!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
  await engine.prepare('nextinqueue');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  await engine.prepare('nextinqueue');
  expect(fetch).toHaveBeenCalledWith(master, expect.objectContaining({ credentials: 'omit' }));
  expect(session.loadFile).not.toHaveBeenCalled();
  expect(audio.play).not.toHaveBeenCalled();
  const started = engine.load('nextinqueue');
  await vi.waitFor(() => expect(session.unload).toHaveBeenCalledOnce());
  finish(new Response(hls));
  await started;
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
  expect(session.loadFile).toHaveBeenCalledWith(playlist, 0, 'application/vnd.apple.mpegurl');
  await engine.stop();
});

it('drops a queued audio URL when the network or account changes', async () => {
  const { engine, fetch } = nativeAudio();
  await engine.prepare('oldnetwork1');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const options = fetch.mock.calls[0]![1];
  forgetAhead();
  expect(options.signal?.aborted).toBe(true);
  await engine.load('oldnetwork1');
  expect(session.guest.actions.execute).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(2);
  await engine.stop();
});

it('rechecks a temporarily unavailable master at play time instead of sending a long mix to the file path', async () => {
  const { engine, fetch, decipher } = nativeAudio();
  fetch.mockRejectedValueOnce(new TypeError('offline'));
  await engine.prepare('networkback');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  await expect(engine.load('networkback')).resolves.toMatchObject({ format: 'HLS AAC direct' });
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(decipher).not.toHaveBeenCalled();
  await engine.stop();
});

it('rechecks once with a fresh signal when the in-flight playlist taken by Play times out', async () => {
  const { engine, fetch, decipher } = nativeAudio();
  vi.useFakeTimers();
  fetch.mockImplementationOnce((_url, { signal }) => new Promise<Response>((_, reject) => {
    signal!.addEventListener('abort', () => reject(new DOMException('Timeout', 'AbortError')));
  }));
  await engine.prepare('pendingnext');
  await vi.advanceTimersByTimeAsync(4_800);
  expect(fetch).toHaveBeenCalledOnce();
  const playing = engine.load('pendingnext');
  await vi.advanceTimersByTimeAsync(100);
  expect(session.unload).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(200);
  await expect(playing).resolves.toMatchObject({ format: 'HLS AAC direct' });
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[0]![1].signal?.aborted).toBe(true);
  expect(fetch.mock.calls[1]![1].signal?.aborted).toBe(false);
  expect(decipher).not.toHaveBeenCalled();
  await engine.stop();
});

it.each([401, 403, 429])('does not retry an in-flight playlist denied with HTTP %d after Play', async (status) => {
  const { engine, fetch, decipher } = nativeAudio();
  let finish!: (response: Response) => void;
  fetch.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await engine.prepare('deniedlater');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const failed = expect(engine.load('deniedlater')).rejects.toThrow(`HTTP ${status}`);
  await vi.waitFor(() => expect(session.unload).toHaveBeenCalledOnce());
  finish(new Response('', { status }));
  await failed;
  expect(fetch).toHaveBeenCalledOnce();
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  expect(decipher).not.toHaveBeenCalled();
  expect(session.loadFile).not.toHaveBeenCalled();
});

it('cancels a pending next playlist when stopped without making a foreground retry', async () => {
  const { engine, fetch } = nativeAudio();
  fetch.mockImplementationOnce((_url, { signal }) => new Promise<Response>((_, reject) => {
    signal!.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')));
  }));
  await engine.prepare('cancelqueue');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const stopped = expect(engine.load('cancelqueue')).rejects.toMatchObject({ name: 'SupersededError' });
  await vi.waitFor(() => expect(session.unload).toHaveBeenCalledOnce());
  await engine.stop();
  await stopped;
  expect(fetch).toHaveBeenCalledOnce();
  expect(session.loadFile).not.toHaveBeenCalled();
});

it.each([{ saveData: true }, { type: 'cellular' }])('waits for Play to fetch a playlist on a metered link (%o)', async (connection) => {
  const { engine, fetch } = nativeAudio();
  vi.stubGlobal('navigator', { connection, onLine: true });
  await engine.prepare('lowdatamode');
  await vi.waitFor(() => expect(session.guest.actions.execute).toHaveBeenCalledOnce());
  expect(fetch).not.toHaveBeenCalled();
  await engine.load('lowdatamode');
  expect(fetch).toHaveBeenCalledOnce();
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  await engine.stop();
});

it('does not request a playlist for an obsolete queue entry when its player response comes in late', async () => {
  const { engine, fetch } = nativeAudio();
  let finish!: (result: unknown) => void;
  session.guest.actions.execute.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await engine.prepare('removedsong');
  await vi.waitFor(() => expect(session.guest.actions.execute).toHaveBeenCalledOnce());
  await engine.prepare('replacement');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  finish({ playability_status: { status: 'OK' }, streaming_data: { hls_manifest_url: master } });
  await engine.load('replacement');
  expect(fetch).toHaveBeenCalledOnce();
  expect(session.guest.actions.execute).toHaveBeenCalledTimes(2);
  await engine.stop();
});

it('keeps the recovery budget and position when the first reload times out', async () => {
  const { engine, audio } = nativeAudio();
  vi.useFakeTimers();
  const recovered = vi.fn();
  const fatal = vi.fn();
  engine.onRecovered = recovered;
  engine.onFatal = fatal;
  await engine.load('handofftest');
  Object.defineProperties(audio, { currentTime: { value: 7_300, writable: true }, paused: { value: false } });
  session.loadFile.mockImplementationOnce(() => new Promise(() => {}));
  audio.dispatchEvent(new Event('waiting'));
  await vi.advanceTimersByTimeAsync(12_000 + 15_000 + 1_500 + 100);
  expect(fatal).not.toHaveBeenCalled();
  expect(recovered).toHaveBeenCalledOnce();
  expect(session.loadFile.mock.calls.map((call) => call[1])).toEqual([0, 7300, 7300]);
  await engine.stop();
});

it('stops after four timed-out recovery attempts and reports where to retry', async () => {
  const { engine, audio } = nativeAudio();
  vi.useFakeTimers();
  const fatal = vi.fn();
  engine.onFatal = fatal;
  await engine.load('fourretries');
  Object.defineProperties(audio, { currentTime: { value: 7_300, writable: true }, paused: { value: false } });
  session.loadFile.mockImplementation(() => new Promise(() => {}));
  audio.dispatchEvent(new Event('waiting'));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fatal).toHaveBeenCalledExactlyOnceWith('fourretries', expect.stringContaining('Timed out'), false, 7300);
  expect(session.loadFile).toHaveBeenCalledTimes(5);
});

it('respects an explicit denial even for a prefetched response', async () => {
  const { engine, fetch } = nativeAudio();
  fetch.mockResolvedValueOnce(new Response('', { status: 403 }));
  await engine.prepare('denyrequest');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  await engine.prepare('denyrequest');
  await expect(engine.load('denyrequest')).rejects.toThrow('HTTP 403');
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  expect(session.loadFile).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
  await engine.load('denyrequest', { manualRetry: true });
  expect(fetch).toHaveBeenCalledTimes(2);
  await engine.stop();
});

/** The iOS app ships this bridge. No WKWebView player or timer drives this clock. */
function avPlayer(audioRouteRevision = vi.fn(async () => 7), nativeQueue = false) {
  const { fetch } = nativeAudio();
  const listeners = new Set<(e: object) => void>();
  const send = vi.fn(async (_params: Record<string, unknown>) => {});
  vi.stubGlobal('bitchordIOS', {
    audio: send,
    nativeQueue,
    audioRouteRevision,
    onAudio(listener: (e: object) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const audio = document.createElement('audio');
  const engine = new YouTubeEngine(audio);
  const lastLoad = () => send.mock.calls.map(([params]) => params).filter((p) => p.action === 'load').at(-1);
  const notify = (event: string, details = {}) => {
    for (const listener of listeners) listener({ id: lastLoad()?.id, event, duration: 45798, position: 0, paused: false, ...details });
  };
  return { engine, audio, send, fetch, lastLoad, notify, listeners };
}

it('applies only the last seek while resolving a long playlist video and resets the outgoing clock', async () => {
  const { engine, audio, lastLoad, notify, send } = avPlayer();
  const first = engine.load('longseekto1');
  await vi.waitFor(() => expect(lastLoad()).toBeDefined());
  notify('playing', { position: 138, duration: 200 });
  await first;
  const next = engine.load('longseekto2', { startSec: 8 });
  expect(audio.currentTime).toBe(8);
  expect(audio.duration).toBe(0);
  audio.currentTime = 550;
  audio.currentTime = 1242;
  expect(audio.currentTime).toBe(1242);
  expect(send.mock.calls.some(([params]) => params.action === 'seek')).toBe(false);
  await vi.waitFor(() => expect(lastLoad()).toMatchObject({ videoId: 'longseekto2', position: 1242 }));
  notify('playing', { position: 1242, duration: 2484 });
  await next;
  await engine.stop();
});

it('discards pending seeks on a different selection', async () => {
  const { engine, audio, lastLoad, notify } = avPlayer();
  engine.native!.select(true);
  audio.currentTime = 1242;
  const selected = engine.load('skipseekto2');
  await vi.waitFor(() => expect(lastLoad()).toMatchObject({ videoId: 'skipseekto2', position: 0 }));
  notify('playing');
  await selected;
  await engine.stop();
});

it('uses AVPlayer for the entire song and syncs its clock after a long web suspension', async () => {
  const { engine, audio, send, lastLoad, notify, listeners } = avPlayer();
  const started = engine.load('withavplay1', { routeRevision: Promise.resolve(7) });
  await vi.waitFor(() => expect(lastLoad()).toMatchObject({ url: playlist, position: 0, autoplay: true, routeRevision: 7 }));
  expect(session.configure).not.toHaveBeenCalled();
  expect(session.loadFile).not.toHaveBeenCalled();
  notify('ready');
  notify('playing');
  await started;
  expect(audio.src).toBe('');
  const previous = vi.fn(() => audio.currentTime);
  audio.addEventListener('previous', previous);
  notify('previous', { position: 95 });
  expect(previous.mock.results[0]?.value).toBeCloseTo(95, 1);
  notify('playing', { position: 128 });
  expect(audio.currentTime).toBeCloseTo(128, 1);
  expect(send).toHaveBeenCalledOnce();
  const ended = vi.fn();
  audio.addEventListener('ended', ended);
  notify('ended', { position: 45798, paused: true });
  notify('ended', { position: 45798, paused: true });
  expect(ended).toHaveBeenCalledOnce();
  await engine.stop();
  expect(listeners).toHaveLength(0);
});

it('ignores the old AVPlayer clock, pause and errors after a replacement and honors a paused restore', async () => {
  const { engine, audio, send, lastLoad, notify } = avPlayer();
  const first = engine.load('withavplay2');
  await vi.waitFor(() => expect(lastLoad()).toBeDefined());
  const old = lastLoad()!.id;
  notify('playing');
  await first;
  const second = engine.load('withavplay3', { autoplay: false, startSec: 1800 });
  await vi.waitFor(() => expect(lastLoad()).toMatchObject({ autoplay: false, position: 1800 }));
  expect(send).toHaveBeenCalledWith({ action: 'stop', id: old });
  notify('error', { id: old, status: 403 });
  notify('ready', { position: 1800, paused: true });
  await second;
  notify('playing', { id: old, position: 132 });
  expect(audio.paused).toBe(true);
  expect(audio.currentTime).toBe(1800);
  audio.currentTime = 93;
  notify('time', { position: 1801 });
  expect(audio.currentTime).toBe(93);
  notify('seeked', { position: 93, paused: true });
  await audio.play();
  notify('playing', { position: 93 });
  audio.pause();
  await audio.play();
  notify('pause', { position: 93, paused: true, revision: 2 });
  expect(audio.paused).toBe(false);
  notify('playing', { position: 93 });
  audio.pause();
  notify('pause', { position: 94, paused: true });
  expect(audio.currentTime).toBe(94);
  expect(audio.paused).toBe(true);
  await engine.stop();
});

it('retains the native playhead on an access refusal and never automatically requests another URL', async () => {
  const { engine, fetch, lastLoad, notify } = avPlayer();
  engine.onFatal = vi.fn();
  const started = engine.load('withavplay4');
  await vi.waitFor(() => expect(lastLoad()).toBeDefined());
  notify('playing');
  await started;
  notify('error', { status: 403, position: 68.5 });
  expect(engine.onFatal).toHaveBeenCalledWith('withavplay4', expect.stringContaining('HTTP 403'), false, 68.5);
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(['button', 'route', 'remote resume'])('honors %s while obtaining a fresh AVPlayer URL', async (source) => {
  const { engine, audio, lastLoad, notify } = avPlayer();
  const started = engine.load('withavplay5');
  await vi.waitFor(() => expect(lastLoad()).toBeDefined());
  const id = lastLoad()!.id;
  notify('playing');
  await started;
  const response = await session.guest.actions.execute.mock.results[0]!.value;
  let finish!: () => void;
  session.guest.actions.execute.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(response); }));
  engine.onRecovered = vi.fn();
  notify('error', { position: 72 });
  await vi.waitFor(() => expect(finish).toBeDefined());
  if (source === 'button') audio.pause();
  else notify('pause', { position: 72, paused: true });
  const resume = source === 'remote resume';
  if (resume) {
    const next = vi.fn();
    const previous = vi.fn();
    audio.addEventListener('next', next);
    audio.addEventListener('previous', previous);
    notify('next', { position: 72 });
    notify('previous', { position: 72 });
    expect(next).toHaveBeenCalledOnce();
    expect(previous).toHaveBeenCalledOnce();
    notify('resume', { position: 72 });
    expect(audio.paused).toBe(false);
  }
  finish();
  await vi.waitFor(() => expect(lastLoad()?.id).not.toBe(id));
  expect(lastLoad()).toMatchObject({ position: 72, autoplay: resume });
  notify(resume ? 'playing' : 'ready', { position: 72, paused: !resume });
  await vi.waitFor(() => expect(engine.onRecovered).toHaveBeenCalledOnce());
  expect(audio.paused).toBe(!resume);
  await engine.stop();
});

it('detaches the old AVPlayer immediately when selecting a song whose lookup is still pending', async () => {
  const { engine, audio, lastLoad, notify } = avPlayer();
  const started = engine.load('withavplay6');
  await vi.waitFor(() => expect(lastLoad()).toBeDefined());
  const id = lastLoad()!.id;
  notify('playing');
  await started;
  const ended = vi.fn();
  audio.addEventListener('ended', ended);
  const next = engine.load('withavplay7');
  notify('ended', { id, paused: true });
  expect(ended).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(lastLoad()?.id).not.toBe(id));
  notify('playing');
  await next;
  await engine.stop();
});

it('attaches a restarted page to the same AVPlayer and preserves control ordering', async () => {
  const { engine, audio, send, notify } = avPlayer();
  const source = { id: 'still-here', videoId: 'withavplay1', revision: 3 };
  engine.attachNative({ ...source, client: 'VISIONOS', signed: false, duration: 210, position: 63, paused: false });
  expect(send).toHaveBeenCalledWith({ action: 'attach', id: source.id });
  notify('playing', { ...source, position: 68 });
  expect(audio.currentTime).toBeCloseTo(68, 1);
  audio.pause();
  expect(send).toHaveBeenCalledWith({ action: 'pause', id: source.id, revision: 4 });
  notify('playing', source);
  expect(audio.paused).toBe(true);
  await audio.play();
  notify('pause', { ...source, revision: 5, paused: true });
  expect(audio.paused).toBe(true);
  await engine.stop();
});

it('keeps the same output route across automatic retries even when no player exists between them', async () => {
  let route = 7;
  const { engine, audio, notify, lastLoad } = avPlayer(vi.fn(async () => route));
  const paused = vi.fn();
  audio.addEventListener('pause', paused);
  const started = engine.load('routeloss01');
  await vi.waitFor(() => expect(lastLoad()).toBeDefined());
  notify('playing');
  await started;
  vi.useFakeTimers();
  engine.onRecovered = vi.fn();
  notify('error', { position: 62 });
  await vi.advanceTimersByTimeAsync(50);
  const firstRetry = lastLoad();
  expect(firstRetry).toMatchObject({ position: 62, routeRevision: 7 });
  notify('error', { position: 62 });
  await vi.advanceTimersByTimeAsync(50);
  route = 8; // Headphones are removed during backoff, without an active item to pause.
  await vi.advanceTimersByTimeAsync(1600);
  expect(lastLoad()?.id).not.toBe(firstRetry?.id);
  expect(lastLoad()).toMatchObject({ position: 62, routeRevision: 7 });
  expect(paused).not.toHaveBeenCalled();
  notify('ready', { position: 62, paused: true });
  expect(paused).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(engine.onRecovered).toHaveBeenCalledOnce();
  expect(audio.paused).toBe(true);
  await engine.stop();
});

it.each([true, false])('uses the bundled decoder only for unsupported formats and preserves paused=%s', async (paused) => {
  const { engine, lastLoad, notify, send } = avPlayer(undefined, true);
  const queue = () => ({
    entryId: 'entry', autoplay: false, allowRadio: false, hasContinuation: false, musicOnly: false, repeat: 'off' as const,
    entries: [{ entryId: 'entry', videoId: 'longmixtest', duration: 45798, tier: 'context' as const }],
  });
  const started = engine.load('longmixtest', { startSec: 123, queue });
  await vi.waitFor(() => expect(lastLoad()).toMatchObject({ position: 123, autoplay: true }));
  expect(lastLoad()).not.toHaveProperty('url');
  expect(session.guest.actions.execute).not.toHaveBeenCalled();
  notify('error', { terminal: true, unsupportedFormat: true, position: 123, paused });
  await vi.waitFor(() => expect(lastLoad()).toMatchObject({ url: playlist, position: 123, autoplay: !paused }));
  expect(send.mock.calls.filter(([p]) => p.action === 'queue')).toHaveLength(2);
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  notify(paused ? 'ready' : 'playing', { position: 123, paused });
  await expect(started).resolves.toMatchObject({ format: 'HLS AAC direct' });
  await engine.stop();
});

it('decodes an unsupported native successor just once and keeps its original route and queue', async () => {
  const { engine, notify, lastLoad, send } = avPlayer(undefined, true);
  let index = 0;
  const entries = ['longmixtest', 'nextmixtest'].map((videoId) => ({
    entryId: videoId, videoId, duration: 45798, tier: 'context' as const,
  }));
  const queue = () => ({
    entryId: entries[index]!.entryId, entries, repeat: 'off' as const, autoplay: false,
    allowRadio: false, hasContinuation: false, musicOnly: false,
  });
  const started = engine.load('longmixtest', { queue });
  await vi.waitFor(() => expect(lastLoad()).toBeDefined());
  notify('playing', { sequence: 0, revision: 0 });
  await started;
  const next = { ...entries[1]!, sequence: 1, revision: 0 };
  index = 1;
  notify('transition', next);
  notify('error', { ...next, terminal: true, unsupportedFormat: true, position: 88, routeRevision: 6 });
  await vi.waitFor(() => expect(lastLoad()).toMatchObject({
    entryId: next.entryId, videoId: next.videoId, position: 88, routeRevision: 6, autoplay: true, url: playlist,
  }));
  expect(send.mock.calls.filter(([p]) => p.action === 'load')).toHaveLength(2);
  expect(send.mock.calls.filter(([p]) => p.action === 'queue').at(-1)?.[0]).toMatchObject({ entryId: next.entryId });
  engine.onRecovered = vi.fn();
  engine.onFatal = vi.fn();
  notify('playing', { position: 88 });
  await vi.waitFor(() => expect(engine.onRecovered).toHaveBeenCalledOnce());
  notify('error', { terminal: true, unsupportedFormat: true });
  expect(engine.onFatal).toHaveBeenCalledOnce();
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  await engine.stop();
});
