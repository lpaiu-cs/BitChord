import { afterEach, expect, it, vi } from 'vitest';
import { activeIdentity, authState, invalidateAccounts, selectChannel, setPlaybackSession } from '../../extension/lib/ytAuth';

afterEach(() => {
  vi.unstubAllGlobals();
  setPlaybackSession(undefined);
});

function stubProfile(index: string, email: string | null, dataSyncId?: string, pageId?: string, selectedChannelId?: string) {
  const prefs = { 'yt.prefs': { selectedChannelId } };
  const account = { dataSyncId };
  vi.stubGlobal('browser', {
    storage: { local: {
      get: async () => prefs,
      set: async (update: typeof prefs) => { Object.assign(prefs, update); },
    } },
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
    return Response.json({ accountItem: { accountName, isSelected: true, tokens: { datasyncIdToken: account.dataSyncId, pageId } } });
  });
  return { prefs, account };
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

function delayAccountList() {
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
  return { waiting, release };
}

it.each([true, false])('rejects an older enumeration even when cookie notifications are delayed (notified=%s)', async (notify) => {
  let session = 'first';
  const confirm = vi.fn(async () => true);
  setPlaybackSession({ session: async () => session, confirm });
  stubProfile('0', null, '1111111111');
  const { waiting, release } = delayAccountList();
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

it('requires an explicit choice when a saved iOS brand channel disappears, even with one channel left', async () => {
  const confirm = vi.fn(async () => true);
  setPlaybackSession({ session: async () => 'current', confirm });
  stubProfile('0', null, '1111111111', undefined, '0:removed');
  const account = await authState(true);
  expect(account.accounts).toHaveLength(1);
  expect(account.accounts[0]?.channels.map((c) => c.id)).toEqual(['0:own']);
  expect(account).toMatchObject({ needsChannelSelection: true, signedIn: false, active: null });
  expect(await activeIdentity()).toBeNull();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledWith({ session: 'current', channelId: null, profileId: null });

  const selected = await selectChannel('0:own');
  expect(selected.needsChannelSelection).toBeFalsy();
  expect(selected.signedIn).toBe(true);
  expect(selected.active?.id).toBe('0:own');
  expect(selected.active?.profileId).toMatch(/^[0-9a-f]{64}$/);
  expect(confirm).toHaveBeenLastCalledWith({
    session: 'current', channelId: '0:own', profileId: selected.active?.profileId,
  });
  expect(await activeIdentity()).toEqual({ authUser: '0', pageId: null });
  expect(await authState(true)).toEqual(selected);
});

it('keeps the browser default when no iOS playback bridge is installed', async () => {
  stubProfile('0', null, '1111111111', undefined, '0:removed');
  const account = await authState(true);
  expect(account.needsChannelSelection).toBeFalsy();
  expect(account.active?.id).toBe('0:own');
  expect(await activeIdentity()).toEqual({ authUser: '0', pageId: null });
});

it('keeps an explicit iOS choice across launches but never transfers it to a different owner of 0:own', async () => {
  const confirm = vi.fn(async () => true);
  const { prefs, account } = stubProfile('0', 'same@example.org', '1111111111||');
  setPlaybackSession({ session: async () => 'first-session', confirm });
  const first = await selectChannel('0:own');
  expect(first.active?.profileId).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(prefs)).not.toMatch(/first-session|1111111111|same@example/);

  let session = 'second-session';
  setPlaybackSession({ session: async () => session, confirm });
  expect(await authState()).toEqual(first);
  account.dataSyncId = '2222222222||';
  session = 'third-session';
  expect(await activeIdentity()).toBeNull();
  expect(await authState()).toMatchObject({ needsChannelSelection: true, signedIn: false, active: null });
  expect(confirm).toHaveBeenLastCalledWith({ session, channelId: null, profileId: null });

  const second = await selectChannel('0:own');
  expect(second.active?.profileId).toMatch(/^[0-9a-f]{64}$/);
  expect(second.active?.profileId).not.toBe(first.active?.profileId);
  expect(await activeIdentity()).toEqual({ authUser: '0', pageId: null });
  expect(confirm).toHaveBeenLastCalledWith({ session, channelId: '0:own', profileId: second.active?.profileId });
});

it('requires confirmation of a legacy slot and limits a choice without a stable profile to the current session', async () => {
  let session = 'private-session';
  const confirm = vi.fn(async () => true);
  const { prefs } = stubProfile('0', null, undefined, undefined, '0:own');
  setPlaybackSession({ session: async () => session, confirm });
  expect(await authState()).toMatchObject({ needsChannelSelection: true, active: null });
  expect(await activeIdentity()).toBeNull();
  expect(await selectChannel('0:own')).toMatchObject({ signedIn: true, active: { id: '0:own', profileId: null } });
  expect(JSON.stringify(prefs)).not.toContain(session);
  expect(confirm).toHaveBeenLastCalledWith({ session, channelId: null, profileId: null });
  expect(await activeIdentity()).toEqual({ authUser: '0', pageId: null });
  session = 'replacement';
  expect(await authState()).toMatchObject({ needsChannelSelection: true, active: null });
  expect(await activeIdentity()).toBeNull();
});

it('does not apply a tap from an old account menu to the new owner of the same slot', async () => {
  let session = 'before';
  const confirm = vi.fn(async () => true);
  const { account } = stubProfile('0', null, '1111111111', undefined, '0:removed');
  setPlaybackSession({ session: async () => session, confirm });
  const menu = await authState();
  const choice = menu.accounts[0]!.channels[0]!.id;
  account.dataSyncId = '2222222222';
  session = 'after';
  expect(await selectChannel(choice)).toMatchObject({ needsChannelSelection: true, active: null });
  expect(await activeIdentity()).toBeNull();
  expect(confirm).toHaveBeenLastCalledWith({ session, channelId: null, profileId: null });
  expect((await selectChannel(choice)).signedIn).toBe(true);
});

it('ignores a delayed refresh of a missing channel after the user has picked its replacement', async () => {
  const confirm = vi.fn(async () => true);
  setPlaybackSession({ session: async () => 'current', confirm });
  stubProfile('0', null, '1111111111', undefined, '0:removed');
  expect((await authState()).needsChannelSelection).toBe(true);
  const { waiting, release } = delayAccountList();
  const previous = authState(true);
  await waiting;
  confirm.mockClear();
  const selected = await selectChannel('0:own');
  release();
  expect(selected.signedIn).toBe(true);
  expect(await previous).toEqual(selected);
  expect(await activeIdentity()).toEqual({ authUser: '0', pageId: null });
  for (const args of confirm.mock.calls) {
    expect(args).toEqual([{ session: 'current', channelId: '0:own', profileId: selected.active?.profileId }]);
  }
});

it('will not sign a history report for a different owner of the same channel slot', async () => {
  const first = await readProfile('0', 'user@example.org', '1111111111||');
  const owner = first.active!.profileId!;
  expect(owner).toBeTruthy();
  expect(await activeIdentity(owner)).not.toBeNull();
  await readProfile('0', 'user@example.org', '2222222222||');
  expect(await activeIdentity(owner)).toBeNull();
  expect(await activeIdentity('')).toBeNull();
});

it('rejects a delayed history response when the device session changes before the cookie event', async () => {
  let session = 'one';
  setPlaybackSession({ session: async () => session, confirm: async () => true });
  const state = await readProfile('0', null, '1111111111||');
  const { ytFetch } = await import('../../extension/lib/ytFetch');
  const first = vi.fn(async () => {
    session = 'two';
    return Response.json({ contents: ['private-row'] });
  });
  vi.stubGlobal('fetch', first);
  await expect(ytFetch({ auth: true, method: 'POST', expectedProfileId: state.active!.profileId!,
    url: 'https://www.youtube.com/youtubei/v1/browse', body: '{}' })).rejects.toThrow('session changed');
  expect(first).toHaveBeenCalledOnce();
});

it('guards the temporary history viewer without a permanent profile', async () => {
  let session = 'first';
  setPlaybackSession({ session: async () => session, confirm: async () => true });
  const state = await readProfile('0', null);
  expect(state.active?.profileId).toBeNull();
  const identity = await activeIdentity(null);
  expect(await identity?.isCurrent?.()).toBe(true);
  session = 'next';
  expect(await identity?.isCurrent?.()).toBe(false);
  expect(await activeIdentity(null)).toBeNull();
});
