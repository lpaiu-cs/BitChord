import type { DiscordNowPlaying, DiscordPresenceOptions } from '@bitchord/shared/bridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPresence, Gateway } from '../../extension/lib/discord';

/** The app's web view, as WebViewController.swift makes it say Safari (iOS 26.1 on an iPhone). */
const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';

class FakeSocket {
  static readonly OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = FakeSocket.OPEN;
  sent: { op: number; d: unknown }[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as { op: number; d: unknown });
  }
  close() {
    this.readyState = 3;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { userAgent: SAFARI, language: 'ko-KR' });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('browser', {
    declarativeNetRequest: { updateSessionRules: async () => {} },
    runtime: { getPlatformInfo: async () => ({ os: 'ios' }) },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Discord's view of the iOS app", () => {
  it('identifies the gateway session as Safari on iOS', () => {
    const gateway = new Gateway('token', () => {}, 'wss://gateway.test');
    gateway.connect();
    FakeSocket.last!.onmessage!({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 41_250 } }) });
    const identify = FakeSocket.last!.sent.find((payload) => payload.op === 2);
    gateway.close();
    expect((identify?.d as { properties: unknown }).properties).toEqual({ os: 'iOS', browser: 'Mobile Safari', device: '' });
  });

  it('describes the same browser, User-Agent and all, to the REST API', async () => {
    let superProperties: string | null = null;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      superProperties = new Headers(init.headers).get('X-Super-Properties');
      return Response.json([{ external_asset_path: 'external/art' }]);
    });
    const track = {
      videoId: 'v',
      title: 'Song',
      artist: 'Artist',
      album: null,
      artworkUrl: 'https://i.ytimg.com/art.jpg',
      positionMs: 0,
      durationMs: 1_000,
      playbackRate: 1,
    } as unknown as DiscordNowPlaying;
    const options = { activityName: '', activityType: 'listening', status: 'online' } as unknown as DiscordPresenceOptions;
    await buildPresence('token', track, options);
    expect(JSON.parse(atob(superProperties!))).toMatchObject({
      os: 'iOS',
      browser: 'Mobile Safari',
      browser_user_agent: SAFARI,
      browser_version: '26.1',
    });
  });
});
