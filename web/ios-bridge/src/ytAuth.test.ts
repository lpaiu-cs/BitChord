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

it('separates accounts that reuse both the login slot and email, even after a channel or email change', async () => {
  const first = await readProfile('0', 'first@example.org', '1111111111||');
  const second = await readProfile('0', 'first@example.org', '2222222222||');
  const moved = await readProfile('2', 'renamed@example.org', '1111111111');
  const noEmail = await readProfile('0', null, '1111111111||');
  const brand = await readProfile('0', 'first@example.org', '1111111111||', '100012');
  const delegated = await readProfile('0', 'first@example.org', '1111111111||3333333333');
  expect(first.active?.id).toBe(second.active?.id);
  expect(first.active?.profileId).toMatch(/^[0-9a-f]{64}$/);
  expect(first.active?.profileId).not.toBe(second.active?.profileId);
  expect(moved.active?.profileId).toBe(first.active?.profileId);
  expect(noEmail.active?.profileId).toBe(first.active?.profileId);
  expect(delegated.active?.profileId).not.toBe(first.active?.profileId);
  expect(brand.active?.profileId).not.toBe(first.active?.profileId);
});

it('keeps data-sync identities private and never falls back to an email or a missing account', async () => {
  const first = await readProfile('0', null, '1234567890||');
  const second = await readProfile('0', null, '1122334455||');
  expect(first.active?.profileId).toMatch(/^[0-9a-f]{64}$/);
  expect(first.active?.profileId).not.toBe(second.active?.profileId);
  expect(JSON.stringify(first)).not.toContain('1234567890');
  expect((await readProfile('0', null)).active?.profileId).toBeNull();
  expect((await readProfile('0', 'first@example.org')).active?.profileId).toBeNull();
  expect((await readProfile('0', 'first@example.org', '||2222')).active?.profileId).toBeNull();
});
