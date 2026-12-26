import { describe, expect, it, vi } from 'vitest';
import { queryClient } from '@/lib/queryClient';
import { isYouTubeAccessDenied, isYouTubeVerification } from './access';

vi.mock('@/config', () => ({ config: { ios: true } }));

describe('iOS YouTube refusals', () => {
  it.each([
    { status: 401 }, { response: { status: 403 } }, { status_code: 429 },
    { error: { code: '403', status: 'PERMISSION_DENIED' } }, { error: { status: 'UNAUTHENTICATED' } },
    { error: { status: 'RESOURCE_EXHAUSTED' } }, new Error('Request failed with status code 429'),
  ])('stops retries in music queries for %j, permitting a later explicit request', async (error) => {
    const queryKey = ['music', 'browse', 'test'];
    const queryFn = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('ok');
    const run = () => queryClient.fetchQuery({ queryKey, queryFn, retryDelay: 0 });
    await expect(run()).rejects.toBe(error);
    expect(queryFn).toHaveBeenCalledOnce();
    await expect(run()).resolves.toBe('ok');
    queryClient.clear();
  });

  it('preserves transient retry and ignores unrelated data', async () => {
    const queryFn = vi.fn().mockRejectedValueOnce(new Error('HTTP 503')).mockResolvedValue('ok');
    await expect(queryClient.fetchQuery({ queryKey: ['music', 'album'], queryFn, retryDelay: 0 })).resolves.toBe('ok');
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(isYouTubeAccessDenied({ title: 'HTTP 403', duration: 429 })).toBe(false);
    expect(isYouTubeVerification({ status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' })).toBe(false);
    expect(isYouTubeVerification({ status: 'UNPLAYABLE', reason: 'private video' })).toBe(false);
    queryClient.clear();
  });
});
