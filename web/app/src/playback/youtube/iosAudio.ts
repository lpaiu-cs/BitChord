import { isYouTubeAccessDenied, YouTubeAccessError } from './access';

/** AVFoundation can seek an audio-only HLS rendition without opening a whole DASH file. */
export const HLS_MIME = 'application/vnd.apple.mpegurl';

/** Match the host's AVAudioSession on the WebKit side before starting audio. */
export function requestPlaybackSession(): void {
  try {
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (session && session.type !== 'playback') session.type = 'playback';
  } catch {
    // The native app still sets .playback on systems that don't allow this API.
  }
}

function mediaUrl(value: string, base?: string): string | null {
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !url.hostname.endsWith('.googlevideo.com')) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** A quoted attribute can itself contain commas, especially CODECS and NAME. */
function attributes(line: string) {
  const attrs = new Map<string, string>();
  for (const [, key, quoted, plain] of line.slice(line.indexOf(':') + 1).matchAll(/(?:^|,)([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/g)) {
    attrs.set(key!, quoted ?? plain!);
  }
  return attrs;
}

/**
 * Only the server's own default audio rendition, never the video variants
 * that follow EXT-X-STREAM-INF. Prefer AAC-LC to the lower-rate HE-AAC.
 */
export function hlsAudioUrl(master: string, base: string): string | null {
  if (!master.startsWith('#EXTM3U')) return null;
  const audio = new Map<string, string>();
  const codecs = new Map<string, string>();
  for (const line of master.split(/\r?\n/)) {
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = attributes(line);
      const group = attrs.get('GROUP-ID');
      const uri = attrs.get('URI');
      if (attrs.get('TYPE') !== 'AUDIO' || attrs.get('DEFAULT') !== 'YES' || !group || !uri) continue;
      const url = mediaUrl(uri, base);
      if (url) audio.set(group, url);
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = attributes(line);
      const group = attrs.get('AUDIO');
      if (group) codecs.set(group, attrs.get('CODECS') ?? '');
    }
  }
  for (const codec of ['mp4a.40.2', 'mp4a.40.5']) {
    for (const [group, url] of audio) {
      if (codecs.get(group)?.split(',').some((item) => item.trim() === codec)) return url;
    }
  }
  return null;
}

export class MediaAccessError extends YouTubeAccessError {}

/** Fetch just the multivariant playlist. WebKit streams the media itself. */
export async function iosAudioPlaylist(master: string, controller: AbortController): Promise<string | null> {
  const url = mediaUrl(master);
  if (!url) return null;
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(url, { signal: controller.signal, credentials: 'omit' });
    if ([401, 403, 429].includes(response.status)) {
      throw new MediaAccessError(`YouTube declined the audio request (HTTP ${response.status}). Try again later.`);
    }
    if (!response.ok) return null;
    return hlsAudioUrl(await response.text(), response.url || url);
  } catch (error) {
    if (isYouTubeAccessDenied(error)) throw error;
    // A missing or temporarily unavailable playlist can still have an AAC file.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * WebKit can stop advancing without an error. A stalled download alone is
 * normal when HLS has buffered ahead, so check the clock before recovering.
 * No timer or polling during uninterrupted playback.
 */
export function watchIosBuffering(audio: HTMLAudioElement, recover: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const watch = () => {
    if (timer !== undefined || audio.paused || audio.ended || audio.error) return;
    const at = audio.currentTime;
    timer = setTimeout(() => {
      timer = undefined;
      if (audio.paused || audio.ended || audio.error) return;
      if (audio.currentTime === at) recover();
      else if (audio.seeking || audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) watch();
    }, 12_000);
  };
  const waiting = ['waiting', 'stalled', 'seeking'];
  const settled = ['playing', 'pause', 'ended', 'emptied', 'error'];
  for (const name of waiting) audio.addEventListener(name, watch);
  for (const name of settled) audio.addEventListener(name, clear);
  return () => {
    clear();
    for (const name of waiting) audio.removeEventListener(name, watch);
    for (const name of settled) audio.removeEventListener(name, clear);
  };
}
