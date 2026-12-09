import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { planFor, proxiedFetch, urlFilterMatches } from './net';

type Rule = Browser.declarativeNetRequest.Rule;

beforeAll(() => {
  (globalThis as { location?: unknown }).location = { origin: 'bitchord://app', href: 'bitchord://app/' };
});

afterEach(() => {
  delete (globalThis as { __bitchordProxyKey?: string }).__bitchordProxyKey;
});

/** The request proxiedFetch hands to the web view, and an answer for it. */
async function sent(request: Request, rules: Rule[], credentials = false) {
  let seen: { url: string; headers: Headers } | null = null;
  const viaFetch = (async (url: string, init: RequestInit) => {
    seen = { url, headers: new Headers(init.headers) };
    return new Response('ok', { headers: { 'X-Bc-Url': 'https://example.com/final' } });
  }) as unknown as typeof fetch;
  const plan = planFor(request.url, rules);
  plan.credentials = credentials;
  const response = await proxiedFetch(request, plan, viaFetch);
  return { ...seen!, response };
}

const rule = (id: number, priority: number, urlFilter: string, header: string, value: string | null): Rule =>
  ({
    id,
    priority,
    condition: { urlFilter },
    action: {
      type: 'modifyHeaders',
      requestHeaders: [value === null ? { header, operation: 'remove' } : { header, operation: 'set', value }],
    },
  }) as Rule;

describe('urlFilterMatches', () => {
  it('anchors || at a domain boundary', () => {
    expect(urlFilterMatches('||googlevideo.com', 'https://rr1---sn.googlevideo.com/videoplayback')).toBe(true);
    expect(urlFilterMatches('||googlevideo.com', 'https://googlevideo.com/x')).toBe(true);
    expect(urlFilterMatches('||googlevideo.com', 'https://notgooglevideo.com/x')).toBe(false);
  });

  it('reads * as anything and ^ as a separator', () => {
    expect(urlFilterMatches('||youtube.com/youtubei/*', 'https://music.youtube.com/youtubei/v1/player')).toBe(true);
    expect(urlFilterMatches('||open.spotify.com/api/token^', 'https://open.spotify.com/api/token?x=1')).toBe(true);
    expect(urlFilterMatches('||open.spotify.com/api/token^', 'https://open.spotify.com/api/tokens')).toBe(false);
  });
});

describe('planFor', () => {
  it('lets the higher priority decide a header both rules touch', () => {
    const plan = planFor('https://rr1.googlevideo.com/videoplayback?c=VISIONOS', [
      rule(6, 1, '||googlevideo.com', 'Origin', 'https://music.youtube.com'),
      rule(7, 2, '||googlevideo.com/*c=VISIONOS', 'Origin', null),
    ]);
    expect(plan.origin).toBeNull();
  });
});

describe('proxiedFetch', () => {
  it('sends a Cookie a rule set as X-Bc-Cookie, which a web view would drop as Cookie', async () => {
    const { headers } = await sent(new Request('https://open.spotify.com/api/token'), [
      rule(303, 1, '||open.spotify.com/api/token', 'Cookie', 'sp_dc=abc'),
    ]);
    expect(headers.get('X-Bc-Cookie')).toBe('sp_dc=abc');
    expect(headers.get('Cookie')).toBeNull();
  });

  it("sends a User-Agent a rule set as X-Bc-UA (Discord's calls, as the web view)", async () => {
    const safari = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
    const { headers } = await sent(new Request('https://discord.com/api/v9/users/@me'), [
      rule(400, 1, '||discord.com/api/', 'Origin', 'https://discord.com'),
      rule(9400, 1, '||discord.com/', 'User-Agent', safari),
    ]);
    expect(headers.get('X-Bc-UA')).toBe(safari);
    expect(headers.get('X-Bc-Origin')).toBe('https://discord.com');
    expect(headers.get('User-Agent')).toBeNull();
  });

  it('carries the proxy key only where the bridge set one', async () => {
    const request = () => new Request('https://music.youtube.com/youtubei/v1/browse', { method: 'POST', body: '{}' });
    expect((await sent(request(), [], true)).headers.get('X-Bc-Key')).toBeNull();
    (globalThis as { __bitchordProxyKey?: string }).__bitchordProxyKey = 'k';
    const { headers } = await sent(request(), [], true);
    expect(headers.get('X-Bc-Key')).toBe('k');
    expect(headers.get('X-Bc-Credentials')).toBe('include');
  });

  it('goes to the app origin and reports the remote URL', async () => {
    const { url, response } = await sent(new Request('https://example.com/start'), []);
    expect(url).toBe(`bitchord://app/__bc/net?u=${encodeURIComponent('https://example.com/start')}`);
    expect(response.url).toBe('https://example.com/final');
  });
});
