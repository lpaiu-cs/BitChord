// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { fetchTrackAudio } from '../automix/fetchAudio';
import { downloadTrack } from '../download';
import { YouTubeEngine } from './engine';
import { VerificationRequiredError } from './resolver';

const session = vi.hoisted(() => ({
  guest: { actions: { execute: vi.fn() }, session: {} },
  account: { actions: { execute: vi.fn() }, session: {} },
  signedIn: false,
  loadFile: vi.fn(),
  unload: vi.fn(),
}));

vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/extension/useYtAuth', () => ({ ytAuthSnapshot: () => ({ signedIn: session.signedIn }) }));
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
    util: { Error: class extends Error {} },
    polyfill: { installAll() {} },
    Player: class {
      configure() {}
      attach() {}
      getNetworkingEngine() { return null; }
      addEventListener() {}
      unload = session.unload;
      load = session.loadFile;
    },
  },
}));

afterEach(() => {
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
  const fetch = vi.fn(async () => new Response(hls));
  vi.stubGlobal('fetch', fetch);
  return { engine: new YouTubeEngine(audio), audio, fetch, decipher, file };
}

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
  await engine.prepare('denyrequest');
  fetch.mockResolvedValueOnce(new Response('', { status: 403 }));
  await expect(engine.load('denyrequest')).rejects.toThrow('HTTP 403');
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  expect(session.loadFile).not.toHaveBeenCalled();
});
