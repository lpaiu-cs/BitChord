// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MusicMembershipNotice, isYouTubeAccessDenied } from '@/playback/youtube/access';
import { fetchAccountHome } from './api';

vi.mock('@/config', () => ({ config: { ios: true } }));
const { call } = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock('@/extension/bridge', () => ({ getBridge: () => ({ call }) }));

// Exercise the installed parser and the app's bridge, with no browser
// network or account. Use the same grid + reload form as the iPhone.
const reply = (data: unknown) => ({ status: 200, headers: {}, bodyEncoding: 'text', body: JSON.stringify(data) });
const offer = reply({ contents: { singleColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: {
  selected: true, content: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [
    { messageRenderer: { text: { simpleText: 'Premium' } } },
  ] } }] } },
} }] } } });
const rich = (content: unknown) => ({ richItemRenderer: { content } });
const video = (videoId: string) => rich({ videoRenderer: {
  videoId, title: { simpleText: videoId }, ownerText: { runs: [{ text: 'Artist' }] },
  thumbnail: { thumbnails: [] }, lengthText: { simpleText: '2:36' },
} });
const lockup = (id: string, kind = 'VIDEO', live = false) => rich({ lockupViewModel: {
  contentId: id, contentType: 'LOCKUP_CONTENT_TYPE_' + kind,
  metadata: { lockupMetadataViewModel: { title: { content: id } } },
  contentImage: { thumbnailViewModel: {
    image: { sources: [{ width: 480, height: 360, url: 'picture' }] },
    overlays: live ? [{ thumbnailBottomOverlayViewModel: { badges: [
      { thumbnailBadgeViewModel: { badgeStyle: 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE' } },
    ] } }] : [],
  } },
} });
function home(label: string) {
  const chips = ['All', label].map((text, i) => ({ chipCloudChipRenderer: {
    text: { simpleText: text }, isSelected: !i,
    navigationEndpoint: { browseEndpoint: { browseId: 'FEwhat_to_watch', params: 'filter-' + i } },
  } }));
  return reply({ contents: { richGridRenderer: {
    header: { feedFilterChipBarRenderer: { contents: chips } }, contents: [video('notamusicid')],
  } } });
}
const filtered = (...continuationItems: unknown[]) => reply({ onResponseReceivedActions: [
  { reloadContinuationItemsCommand: { targetId: 'browse-feed', continuationItems } },
] });

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected browser request'); }));
  call.mockReset().mockResolvedValueOnce(offer);
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it.each(['음악', 'Music'])('reads the %s filter only, preserving video and collection order with one owner', async (label) => {
  const next = { continuationItemRenderer: { continuationEndpoint: {
    continuationCommand: { token: 'next-music', request: 'CONTINUATION_REQUEST_TYPE_BROWSE' },
  } } };
  call.mockResolvedValueOnce(home(label)).mockResolvedValueOnce(filtered(
    lockup('aaaaaaaaaaa'), video('bbbbbbbbbbb'), lockup('PLlist', 'PLAYLIST'), lockup('bbbbbbbbbbb'),
    lockup('ccccccccccc', 'SHORT'), lockup('ddddddddddd', 'VIDEO', true), lockup('not-a-video-id'),
    { richSectionRenderer: { content: { richShelfRenderer: {
      title: { simpleText: 'Mixes' }, contents: [lockup('RDmix', 'PLAYLIST')],
    } } } }, next,
  ));
  const page = await fetchAccountHome('viewer');
  expect(page.source).toBe('youtube');
  expect(page.data.map((s) => s.items.map((item) => item.id))).toEqual([
    ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'PLlist'], ['RDmix'],
  ]);
  expect(page.data[0]!.items[2]!.kind).toBe('playlist');
  expect(call).toHaveBeenCalledTimes(3);
  expect(JSON.parse(call.mock.calls[2]![1].body).params).toBe('filter-1');
  call.mockResolvedValueOnce(reply({ onResponseReceivedActions: [
    { appendContinuationItemsAction: { continuationItems: [lockup('eeeeeeeeeee')] } },
  ] }));
  const more = await page.next!();
  expect(more.data[0]!.items[0]!.id).toBe('eeeeeeeeeee');
  expect(more.next).toBeNull();
  expect(call).toHaveBeenCalledTimes(4);
  for (const [method, params] of call.mock.calls) {
    expect(method).toBe('yt.fetch');
    expect(params).toMatchObject({ auth: true, expectedProfileId: 'viewer' });
    expect(new URL(params.url).pathname).toMatch(/\/browse$/);
    expect(params.body).not.toContain('viewer');
  }
});

it('never displays ordinary Home or a similarly named filter when Music is missing', async () => {
  call.mockResolvedValueOnce(home('Music production'));
  await expect(fetchAccountHome('viewer')).rejects.toBeInstanceOf(MusicMembershipNotice);
  expect(call).toHaveBeenCalledTimes(2);
});

it('rejects a replacement home grid that still has All selected', async () => {
  call.mockResolvedValueOnce(home('Music')).mockResolvedValueOnce(home('Music'));
  await expect(fetchAccountHome('viewer')).rejects.toBeInstanceOf(MusicMembershipNotice);
  expect(call).toHaveBeenCalledTimes(3);
});

it.each([401, 403, 429])('stops on HTTP %d without opening regular Home', async (status) => {
  call.mockReset().mockResolvedValueOnce({ ...reply({}), status });
  const error = await fetchAccountHome('viewer').catch((e: unknown) => e);
  expect(isYouTubeAccessDenied(error)).toBe(true);
  expect(call).toHaveBeenCalledOnce();
});

it('stops on a profile change rejected by the native bridge', async () => {
  call.mockReset().mockRejectedValueOnce(Object.assign(new Error('Changed'), { code: 'unauthenticated' }));
  const error = await fetchAccountHome('viewer').catch((e: unknown) => e);
  expect(isYouTubeAccessDenied(error)).toBe(true);
  expect(call).toHaveBeenCalledOnce();
});

it('preserves refusals from the filter instead of reporting a subscription notice', async () => {
  call.mockResolvedValueOnce(home('Music')).mockResolvedValueOnce(reply({ error: { code: 403 } }));
  await expect(fetchAccountHome('viewer')).rejects.toThrow('declined');
  expect(call).toHaveBeenCalledTimes(3);
});

it('never asks for a filter after a timeout or account switch', async () => {
  const attempt = new AbortController();
  call.mockImplementationOnce(async () => { attempt.abort(); return home('Music'); });
  await expect(fetchAccountHome('viewer', attempt.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(call).toHaveBeenCalledTimes(2);
});
