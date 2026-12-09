import type { DiscordNowPlaying, DiscordPresenceOptions } from '@bitchord/shared/bridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The app's web view, as WebViewController.swift makes it say Safari (iOS 26.1 on an iPhone). */
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
/** The same web view on an iPad in its desktop mode, where WebKit says Mac. */
const IPAD_DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
/** The extension in desktop Chrome: unchanged. */
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';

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
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('browser', {
    declarativeNetRequest: { updateSessionRules: async () => {} },
    runtime: { getPlatformInfo: async () => ({ os: 'ios' }) },
  });
  // discord.ts builds its X-Super-Properties once per load: a fresh module per browser.
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** What the gateway's IDENTIFY and the REST calls' X-Super-Properties say, from [userAgent]. */
async function describedAs(userAgent: string) {
  vi.stubGlobal('navigator', { userAgent, language: 'ko-KR' });
  const { buildPresence, Gateway } = await import('../../extension/lib/discord');

  const gateway = new Gateway('token', () => {}, 'wss://gateway.test');
  gateway.connect();
  FakeSocket.last!.onmessage!({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 41_250 } }) });
  const identify = FakeSocket.last!.sent.find((payload) => payload.op === 2);
  gateway.close();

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

  return {
    identify: (identify?.d as { properties: Record<string, string> }).properties,
    rest: JSON.parse(atob(superProperties!)) as Record<string, string>,
  };
}

describe("Discord's view of the client", () => {
  it('is Safari on iOS from an iPhone, on the socket and the REST API alike', async () => {
    const { identify, rest } = await describedAs(IPHONE);
    expect(identify).toEqual({ os: 'iOS', browser: 'Mobile Safari', device: '' });
    expect(rest).toMatchObject({ os: 'iOS', browser: 'Mobile Safari', browser_user_agent: IPHONE, browser_version: '26.1' });
  });

  it("is Safari on a Mac from an iPad in desktop mode, not Chrome with Safari's version", async () => {
    const { identify, rest } = await describedAs(IPAD_DESKTOP);
    expect(identify).toEqual({ os: 'Mac OS X', browser: 'Safari', device: '' });
    expect(rest).toMatchObject({ os: 'Mac OS X', browser: 'Safari', browser_user_agent: IPAD_DESKTOP, browser_version: '26.1' });
  });

  it('stays Chrome for the extension in Chrome', async () => {
    const { identify, rest } = await describedAs(CHROME);
    expect(identify).toEqual({ os: 'Mac OS X', browser: 'Chrome', device: '' });
    expect(rest).toMatchObject({ os: 'Mac OS X', browser: 'Chrome', browser_version: '142.0.0.0' });
  });
});
