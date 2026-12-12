// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { hlsAudioUrl, iosAudioPlaylist, MediaAccessError, requestPlaybackSession, watchIosBuffering } from './iosAudio';

const master = 'https://manifest.googlevideo.com/api/master.m3u8';
const tags = (url = 'audio.m3u8') => [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="low",DEFAULT=YES,URI="low.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="normal",URI="dub.m3u8",DEFAULT=NO',
  '#EXT-X-MEDIA:URI="' + url + '",TYPE=AUDIO,GROUP-ID="normal",NAME="Original, stereo",DEFAULT=YES',
  '#EXT-X-STREAM-INF:BANDWIDTH=330000,CODECS="avc1.123,mp4a.40.5",AUDIO="low"',
  'video.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=440000,CODECS="avc1.123,mp4a.40.2",AUDIO="normal"',
  'video-hd.m3u8',
].join('\r\n');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('sets WebKit to playback without resetting an active music session on each song', () => {
  const audioSession = { type: 'auto' };
  const change = vi.fn();
  let type = 'auto';
  Object.defineProperty(audioSession, 'type', {
    get: () => type, set: (value: string) => { type = value; change(value); },
  });
  vi.stubGlobal('navigator', { audioSession });
  requestPlaybackSession();
  requestPlaybackSession();
  expect(change).toHaveBeenCalledExactlyOnceWith('playback');
});

it('can play on a WebKit version with no writable audio session', () => {
  vi.stubGlobal('navigator', {});
  expect(requestPlaybackSession).not.toThrow();
  vi.stubGlobal('navigator', { audioSession: Object.freeze({ type: 'auto' }) });
  expect(requestPlaybackSession).not.toThrow();
});

it('selects the default AAC-LC audio by its group and keeps the server-provided URL', () => {
  const url = 'https://manifest.googlevideo.com/live/audio.m3u8?test=one%2Ctwo';
  expect(hlsAudioUrl(tags(url), master)).toBe(url);
  expect(hlsAudioUrl(tags(), master)).toBe('https://manifest.googlevideo.com/api/audio.m3u8');
});

it.each(['http://manifest.googlevideo.com/audio', 'https://googlevideo.com.example.org/a', 'https://127.0.0.1/a', 'file:///audio'])(
  'rejects %s and can use the default HE-AAC group instead', (url) => {
    expect(hlsAudioUrl(tags(url), master)).toBe('https://manifest.googlevideo.com/api/low.m3u8');
  },
);

it('never chooses a video variant, alternate language or unlisted codec', () => {
  expect(hlsAudioUrl(tags().replaceAll('DEFAULT=YES', 'DEFAULT=NO'), master)).toBeNull();
  expect(hlsAudioUrl(tags().replaceAll('mp4a.40.', 'unknown.'), master)).toBeNull();
  expect(hlsAudioUrl('<html>unavailable</html>', master)).toBeNull();
});

it.each([401, 403, 429])('stops on HTTP %d without asking for another stream', async (status) => {
  const fetch = vi.fn().mockResolvedValue(new Response('', { status }));
  vi.stubGlobal('fetch', fetch);
  await expect(iosAudioPlaylist(master, new AbortController())).rejects.toBeInstanceOf(MediaAccessError);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('bounds a stalled playlist fetch and does not request non-media URLs', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  vi.stubGlobal('fetch', fetch);
  await expect(iosAudioPlaylist('https://example.org/a', new AbortController())).resolves.toBeNull();
  const loading = iosAudioPlaylist(master, new AbortController());
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(loading).resolves.toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

function pendingBuffer() {
  vi.useFakeTimers();
  vi.stubGlobal('HTMLMediaElement', { HAVE_FUTURE_DATA: 3 });
  const audio = Object.assign(new EventTarget(), { currentTime: 7_300, readyState: 2, paused: false });
  const recover = vi.fn();
  const stop = watchIosBuffering(audio as unknown as HTMLAudioElement, recover);
  const emit = (name: string) => audio.dispatchEvent(new Event(name));
  emit('waiting');
  return { audio, recover, emit, stop };
}

it('recovers once after continuous buffering, even if WebKit keeps emitting waiting', () => {
  const { emit, recover } = pendingBuffer();
  vi.advanceTimersByTime(10_000);
  emit('waiting');
  expect(recover).not.toHaveBeenCalled();
  vi.advanceTimersByTime(2_000);
  expect(recover).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(60_000);
  expect(recover).toHaveBeenCalledOnce();
});

it('leaves a stalled download alone when the audio is still advancing', () => {
  const { audio, emit, recover } = pendingBuffer();
  emit('playing');
  audio.readyState = 4;
  emit('stalled');
  audio.currentTime += 10;
  vi.advanceTimersByTime(60_000);
  expect(recover).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['pause', 'playing', 'ended', 'emptied', 'error', 'stop'])('cancels the pending recovery on %s', (event) => {
  const { emit, stop, recover } = pendingBuffer();
  if (event === 'stop') {
    stop();
    emit('waiting');
  } else emit(event);
  vi.advanceTimersByTime(15_000);
  expect(recover).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
