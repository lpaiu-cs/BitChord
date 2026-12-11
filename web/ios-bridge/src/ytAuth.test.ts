import { afterEach, expect, it, vi } from 'vitest';
import { authState } from '../../extension/lib/ytAuth';

afterEach(() => vi.unstubAllGlobals());

async function readProfile(index: string, email: string | null, dataSyncId?: string, pageId?: string) {
  vi.stubGlobal('browser', {
    storage: { local: { get: async () => ({}) } },
    cookies: { get: async () => ({ value: 'test-only' }) },
    declarativeNetRequest: { updateSessionRules: async () => {} },
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/')) return new Response('');
    if (new Headers(init.headers).get('X-Goog-AuthUser') !== index) return new Response('', { status: 403 });
    const accountName = { simpleText: 'Same name' };
    if (url.includes('account_menu')) {
      return Response.json({ activeAccountHeaderRenderer: { accountName, email: { simpleText: email } } });
    }
    return Response.json({ accountItem: { accountName, isSelected: true, tokens: { datasyncIdToken: dataSyncId, pageId } } });
  });
  const state = await authState(true);
  expect(state.signedIn).toBe(true);
  return state;
}

it('separates logins in the same slot and follows one login when its slot changes', async () => {
  const first = await readProfile('0', 'first@example.org');
  const second = await readProfile('0', 'second@example.org');
  const moved = await readProfile('2', 'First@example.org');
  const brand = await readProfile('0', 'first@example.org', undefined, '100012');
  expect(first.active?.id).toBe(second.active?.id);
  expect(first.active?.profileId).toMatch(/^[0-9a-f]{64}$/);
  expect(first.active?.profileId).not.toBe(second.active?.profileId);
  expect(moved.active?.profileId).toBe(first.active?.profileId);
  expect(brand.active?.profileId).not.toBe(first.active?.profileId);
});

it('keeps data-sync identities private and declines persistence when neither identity is available', async () => {
  const first = await readProfile('0', null, '1234567890||');
  const second = await readProfile('0', null, '1122334455||');
  expect(first.active?.profileId).toMatch(/^[0-9a-f]{64}$/);
  expect(first.active?.profileId).not.toBe(second.active?.profileId);
  expect(JSON.stringify(first)).not.toContain('1234567890');
  expect((await readProfile('0', null)).active?.profileId).toBeNull();
});
