import { afterEach, expect, it, vi } from 'vitest';
import { authState, invalidateAccounts, setPlaybackSession } from '../../extension/lib/ytAuth';

afterEach(() => {
  vi.unstubAllGlobals();
  setPlaybackSession(undefined);
});

function stubProfile(index: string, email: string | null, dataSyncId?: string, pageId?: string, selectedChannelId?: string) {
  vi.stubGlobal('browser', {
    storage: { local: { get: async () => ({ 'yt.prefs': { selectedChannelId } }) } },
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
}

async function readProfile(index: string, email: string | null, dataSyncId?: string, pageId?: string) {
  stubProfile(index, email, dataSyncId, pageId);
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

it('attests only a verified profile and keeps the native nonce private even on cache hits', async () => {
  const confirm = vi.fn(async () => true);
  setPlaybackSession({ session: async () => 'private-nonce', confirm });
  const first = await readProfile('0', null, '1111111111');
  const cached = await authState();
  expect(cached).toEqual(first);
  expect(JSON.stringify(cached)).not.toContain('private-nonce');
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(confirm).toHaveBeenLastCalledWith({
    session: 'private-nonce', channelId: '0:own', profileId: first.active?.profileId,
  });
  await readProfile('0', null);
  expect(confirm).toHaveBeenLastCalledWith({ session: 'private-nonce', channelId: null, profileId: null });
});

it('discards a cached owner when the native session changes before confirmation', async () => {
  let session = 'first';
  const confirm = vi.fn(async () => true);
  setPlaybackSession({ session: async () => session, confirm });
  const first = await readProfile('0', null, '1111111111');
  stubProfile('0', null, '2222222222');
  confirm.mockImplementationOnce(async () => {
    session = 'second';
    return false;
  });
  const second = await authState();
  expect(second.active?.id).toBe(first.active?.id);
  expect(second.active?.profileId).not.toBe(first.active?.profileId);
  expect(confirm).toHaveBeenLastCalledWith({ session: 'second', channelId: '0:own', profileId: second.active?.profileId });
});

it.each([true, false])('rejects an older enumeration even when cookie notifications are delayed (notified=%s)', async (notify) => {
  let session = 'first';
  const confirm = vi.fn(async () => true);
  setPlaybackSession({ session: async () => session, confirm });
  stubProfile('0', null, '1111111111');
  const fetchAccount = fetch;
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await fetchAccount(url, init);
    if (url.includes('accounts_list')) {
      started();
      await gate;
    }
    return response;
  });
  const old = authState();
  await waiting;
  session = 'second';
  if (notify) invalidateAccounts();
  const current = await readProfile('0', null, '2222222222');
  release();
  expect(await old).toEqual(current);
  expect(await authState()).toEqual(current);
  expect(confirm).toHaveBeenCalledTimes(3);
  for (const args of confirm.mock.calls) {
    expect(args).toEqual([{ session: 'second', channelId: '0:own', profileId: current.active?.profileId }]);
  }
});

it('keeps the account chooser available without binding a missing brand channel', async () => {
  const confirm = vi.fn(async () => true);
  setPlaybackSession({ session: async () => 'current', confirm });
  stubProfile('0', null, '1111111111', undefined, '0:removed');
  const account = await authState(true);
  expect(account.accounts).toHaveLength(1);
  expect(account.active?.id).toBe('0:own');
  expect(confirm).toHaveBeenCalledWith({ session: 'current', channelId: null, profileId: null });
});
