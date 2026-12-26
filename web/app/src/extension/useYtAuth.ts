import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { DetectedExtension, YtAuthState } from '@bitchord/shared/bridge';
import { config } from '@/config';
import { queryClient } from '@/lib/queryClient';
import { extensionQueryKey, useExtension } from './useExtension';

/**
 * Who YouTube requests act as (prompt §5.3). The extension owns the session;
 * this is the page's copy of the names and pictures it reports, kept current
 * three ways: a read on start, the extension's pushes (Bridge.subscribe), and
 * a re-read when the tab regains focus, for the pushes a sleeping worker
 * missed.
 */

export const ytAuthQueryKey = ['yt', 'auth'] as const;
export const accountHomeKey = ['ios-account-home'] as const;

const SIGNED_OUT: YtAuthState = { browserSignedIn: false, connected: true, signedIn: false, accounts: [], active: null, problem: null };

function detected(): DetectedExtension | null {
  return queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey) ?? null;
}

function supportsAuth(extension: DetectedExtension | null): boolean {
  return !!extension?.info.capabilities.includes('yt.auth');
}

/** The current state, for code outside React (the music API, the player). */
export function ytAuthSnapshot(): YtAuthState {
  return queryClient.getQueryData<YtAuthState>(ytAuthQueryKey) ?? SIGNED_OUT;
}

/** A key for "who is asking", which changes whenever the answers YouTube gives would. */
export function identityOf(state: YtAuthState): string {
  return state.signedIn && state.active ? (state.active.profileId ?? state.active.id) : 'anonymous';
}

// Browsing can fall back to an anonymous request. Local records must wait
// for a confirmed profile, even if a failed refresh left old data cached.
function confirmedIdentity(query?: { data?: YtAuthState; status: string; fetchStatus: string }): string | null {
  if (query?.status !== 'success' || query.fetchStatus !== 'idle') return null;
  const state = query.data;
  if (!state || state.problem) return null;
  if (state.signedIn) return state.active?.profileId || null;
  return state.browserSignedIn && state.connected ? null : 'anonymous';
}

export function confirmedYtIdentity(): string | null {
  if (!supportsAuth(detected())) return null;
  return confirmedIdentity(queryClient.getQueryState<YtAuthState>(ytAuthQueryKey));
}

let lastIdentity: string | null = null;
/**
 * Who the cached ['music', …] queries were fetched as (getMusicClient notes
 * it). Not the same as the last state adopted: a browse request that ran
 * before the auth read came back (or after it failed) went out anonymous, and
 * that has to be noticed when the real identity arrives.
 */
let musicIdentity: string | null = null;

export function noteMusicIdentity(identity: string): void {
  musicIdentity ??= identity;
  if (musicIdentity !== identity) resetMusic();
  musicIdentity = identity;
}

function resetMusic(): void {
  musicIdentity = null;
  void queryClient.cancelQueries({ queryKey: ['music'] }).then(() => queryClient.resetQueries({ queryKey: ['music'] }));
}

/**
 * Takes in a new state. When the identity changes (sign-in, sign-out, a
 * channel switch), everything read as the old identity is dropped: the home
 * feed, the library, playlists, and the resolver's verdicts.
 */
function adopt(state: YtAuthState): void {
  queryClient.setQueryData(ytAuthQueryKey, state);
  const identity = identityOf(state);
  if (lastIdentity !== null && identity !== lastIdentity) {
    // Drop the signed feed and its continuation without refetching the old channel.
    if (config.ios) queryClient.removeQueries({ queryKey: accountHomeKey });
    // Loaded on demand: the resolver pulls in BotGuard, which the shell shouldn't.
    void import('@/playback/youtube/resolver').then((m) => m.onSessionChanged());
  }
  if (musicIdentity !== null && identity !== musicIdentity) resetMusic();
  lastIdentity = identity;
}

async function readAuth(refresh: boolean): Promise<YtAuthState> {
  const extension = detected();
  if (!extension || !supportsAuth(extension)) return SIGNED_OUT;
  const state = await extension.bridge.call('yt.authState', { refresh }, { timeoutMs: 20_000 });
  adopt(state);
  return state;
}

// Both observers and imperative browse requests join this query. On iOS
// give the local relay one bounded attempt, even if WebKit reports offline.
const iosAuthRead = config.ios ? { networkMode: 'always', retry: false, refetchOnReconnect: true } as const : {};

/** Waits for the extension and the first auth read, so the first browse request already knows who is asking. */
export async function ensureYtAuth(): Promise<YtAuthState> {
  // Never cache the pre-detection fallback as a real signed-out response.
  if (!supportsAuth(detected())) return SIGNED_OUT;
  const cached = queryClient.getQueryData<YtAuthState>(ytAuthQueryKey);
  if (cached) return cached;
  return queryClient.fetchQuery({ queryKey: ytAuthQueryKey, queryFn: () => readAuth(false), staleTime: 30_000, ...iosAuthRead });
}

export type YtAuthStatus =
  | { state: 'checking' }
  | { state: 'unavailable' }
  | { state: 'ready'; auth: YtAuthState; confirmedIdentity: string | null; signedSession: number | null;
      refreshing: boolean; failed: boolean };

export function useYtAuth(): YtAuthStatus {
  const extension = useExtension();
  const present = extension.state === 'present' ? extension.extension : null;
  const enabled = supportsAuth(present);
  const query = useQuery({
    queryKey: ytAuthQueryKey,
    queryFn: () => readAuth(false),
    enabled,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
    ...iosAuthRead,
  });

  useEffect(() => {
    if (!present || !enabled) return;
    return present.bridge.subscribe((event) => {
      if (event.event === 'yt.authState') adopt(event.data);
    });
  }, [present, enabled]);

  if (extension.state === 'checking' || (enabled && query.isPending)) return { state: 'checking' };
  if (!enabled) return { state: 'unavailable' };
  const auth = query.data ?? SIGNED_OUT;
  // A verified sign-in can read YouTube even when its account switcher
  // omitted the stable identity needed for persistent device history.
  const signedSession = query.isSuccess && query.fetchStatus === 'idle' && auth.signedIn && auth.active && !auth.problem
    ? query.dataUpdatedAt : null;
  return { state: 'ready', auth, confirmedIdentity: confirmedIdentity(query), signedSession,
    refreshing: query.fetchStatus !== 'idle', failed: query.isError };
}

/** Switches the channel requests act as. */
export function useSelectChannel() {
  return useMutation({
    mutationFn: async (channelId: string) => {
      const extension = detected();
      if (!extension) throw new Error('The extension is not installed');
      return extension.bridge.call('yt.selectChannel', { channelId });
    },
    onSuccess: adopt,
  });
}

/** Re-reads the accounts from YouTube rather than the extension's cache. */
export function useRefreshYtAuth() {
  return useMutation({ mutationFn: () => readAuth(true), networkMode: config.ios ? 'always' : 'online' });
}

/** Connect or disconnect BitChord from the browser's YouTube session (it stays signed in to Google). */
export function useSetConnected() {
  return useMutation({
    mutationFn: async (connected: boolean) => {
      const extension = detected();
      if (!extension) throw new Error('The extension is not installed');
      return extension.bridge.call('yt.setConnected', { connected });
    },
    onSuccess: adopt,
  });
}
