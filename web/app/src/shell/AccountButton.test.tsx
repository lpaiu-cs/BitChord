// @vitest-environment happy-dom
import type { YtAuthState } from '@bitchord/shared/bridge';
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { extensionQueryKey } from '@/extension/useExtension';
import { confirmedYtIdentity, ytAuthQueryKey } from '@/extension/useYtAuth';
import { queryClient } from '@/lib/queryClient';
import { AccountButton } from './AccountButton';

vi.mock('@/config', () => ({ config: { ios: true, standalone: true } }));

it('allows explicit selection of the only remaining channel without using guest history', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const channel = { id: '0:own', name: 'My channel', handle: null, avatarUrl: null, brand: false };
  const account = { authUser: '0', name: 'User', email: null, avatarUrl: null, channels: [channel] };
  const pending: YtAuthState = {
    browserSignedIn: true, connected: true, signedIn: false, accounts: [account],
    active: null, needsChannelSelection: true, problem: null,
  };
  const active = { ...channel, authUser: '0', profileId: 'a'.repeat(64) };
  const call = vi.fn(async () => ({ ...pending, needsChannelSelection: false, signedIn: true, active }));
  queryClient.setQueryData(extensionQueryKey, {
    info: { capabilities: ['yt.auth'] }, bridge: { call, subscribe: () => () => {} },
  });
  queryClient.setQueryData(ytAuthQueryKey, pending);

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const open = () => act(() => { host.querySelector('button')!.click(); });
  const option = () => document.querySelector<HTMLButtonElement>('[role=menuitemradio]')!;
  try {
    await act(() => root.render(<QueryClientProvider client={queryClient}><AccountButton /></QueryClientProvider>));
    expect(confirmedYtIdentity()).toBeNull();
    expect(host.textContent).toContain('Choose YouTube Channel');
    await open();
    expect(option().textContent).toContain(channel.name);
    expect(option().getAttribute('aria-checked')).toBe('false');
    expect(call).not.toHaveBeenCalled();
    await act(async () => { option().click(); });
    expect(call).toHaveBeenCalledWith('yt.selectChannel', { channelId: channel.id });
    expect(confirmedYtIdentity()).toBe(active.profileId);

    await open();
    expect(option().getAttribute('aria-checked')).toBe('true');
    await act(async () => { option().click(); });
    expect(call).toHaveBeenCalledTimes(1);
  } finally {
    await act(() => root.unmount());
    host.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
  }
});
