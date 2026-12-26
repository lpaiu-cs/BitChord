// @vitest-environment happy-dom
import type { Innertube } from 'youtubei.js/web';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fetchTrackAudio } from '../automix/fetchAudio';
import { getInnertube, getSignedInnertube } from './innertube';
import { clientsFor, onSessionChanged, resolveAhead, resolvePlayer, unplayableReason } from './resolver';

const network = vi.hoisted(() => new EventTarget());
vi.mock('@/lib/connection', () => ({ connection: () => network }));
vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('./botguard', () => ({ botguard: {} }));
vi.mock('@/extension/useYtAuth', () => ({ ytAuthSnapshot: () => ({ signedIn: true }) }));
vi.mock('./innertube', () => ({ getInnertube: vi.fn(), getSignedInnertube: vi.fn() }));
vi.mock('youtubei.js/web', () => ({
  Utils: { generateRandomString: () => 'test' },
  YT: { VideoInfo: class { constructor([response]: object[]) { Object.assign(this, response); } } },
}));

const id = 'abcdefghijk';
const ok = { playability_status: { status: 'OK' }, streaming_data: { adaptive_formats: [{ has_audio: true }] } };

function request(reason: string) {
  const execute = vi.fn().mockResolvedValueOnce({ playability_status: { status: 'LOGIN_REQUIRED', reason } }).mockResolvedValue(ok);
  const yt = { actions: { execute }, session: {} } as unknown as Innertube;
  return { yt, execute };
}

beforeEach(onSessionChanged);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["Sign in to confirm you’re not a bot", "Sign in to confirm you're not a bot", "Sign in to confirm it’s you"])(
  'leaves the only iOS client available after "%s" and lets the user retry',
  async (reason) => {
    const { yt, execute } = request(reason);
    await expect(resolvePlayer(yt, id)).rejects.toMatchObject({ name: 'VerificationRequiredError', message: expect.stringMatching(/YouTube.*sign in/i) });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(unplayableReason(id)).toBeNull();
    expect(clientsFor(id)).toEqual(['VISIONOS']);
    await expect(resolvePlayer(yt, id)).resolves.toMatchObject({ videoId: id });
    expect(execute).toHaveBeenCalledTimes(2);
  },
);

it('stops on a confirmation request from an in-flight preload', async () => {
  const { yt, execute } = request("Sign in to confirm you're not a bot");
  resolveAhead(yt, id);
  await expect(resolvePlayer(yt, id)).rejects.toMatchObject({ name: 'VerificationRequiredError' });
  expect(execute).toHaveBeenCalledTimes(1);
});

it('surfaces a completed preload check once without another request, then accepts a manual retry', async () => {
  const { yt, execute } = request("Sign in to confirm you're not a bot");
  resolveAhead(yt, id);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  resolveAhead(yt, id);
  await expect(resolvePlayer(yt, id)).rejects.toMatchObject({ name: 'VerificationRequiredError' });
  expect(execute).toHaveBeenCalledOnce();
  await expect(resolvePlayer(yt, id)).resolves.toMatchObject({ videoId: id });
  expect(execute).toHaveBeenCalledTimes(2);
});

it('treats an unexplained LOGIN_REQUIRED as a verification request', async () => {
  const { yt, execute } = request('');
  await expect(resolvePlayer(yt, id)).rejects.toMatchObject({ name: 'VerificationRequiredError' });
  expect(execute).toHaveBeenCalledOnce();
});

it.each([401, 403, 429])('surfaces an HTTP %d from preloading without a replacement player request', async (status) => {
  const execute = vi.fn().mockRejectedValueOnce(new Error(`Request failed with status code ${status}`)).mockResolvedValue(ok);
  const yt = { actions: { execute }, session: {} } as unknown as Innertube;
  resolveAhead(yt, id);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  resolveAhead(yt, id);
  await expect(resolvePlayer(yt, id)).rejects.toThrow(String(status));
  expect(execute).toHaveBeenCalledOnce();
  await expect(resolvePlayer(yt, id)).resolves.toMatchObject({ videoId: id });
});

it.each([
  { error: { code: 403, status: 'PERMISSION_DENIED' } },
  { playabilityStatus: { status: 'UNPLAYABLE', reason: 'The page needs to be reloaded.' } },
  { playabilityStatus: { status: 'ERROR', reason: 'The following content is not available on this app' } },
  { playabilityStatus: { status: 'ERROR', reason: 'Sign in to confirm you’re not a bot' } },
])('keeps a refusal in the raw player response from causing an automatic retry (%o)', async (data) => {
  const execute = vi.fn().mockResolvedValueOnce({ data }).mockResolvedValue(ok);
  const yt = { actions: { execute }, session: {} } as unknown as Innertube;
  resolveAhead(yt, id);
  await expect(resolvePlayer(yt, id)).rejects.toThrow('YouTube');
  expect(execute).toHaveBeenCalledOnce();
});

it.each(['change', 'online', 'expiry'])('retains a completed preload refusal across %s, then accepts a retry', async (event) => {
  const { yt, execute } = request("Sign in to confirm you're not a bot");
  resolveAhead(yt, id);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  if (event === 'change') network.dispatchEvent(new Event('change'));
  if (event === 'online') window.dispatchEvent(new Event('online'));
  if (event === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
  resolveAhead(yt, id);
  await expect(resolvePlayer(yt, id)).rejects.toMatchObject({ name: 'VerificationRequiredError' });
  expect(execute).toHaveBeenCalledOnce();
  await expect(resolvePlayer(yt, id)).resolves.toMatchObject({ videoId: id });
});

it('retains an in-flight player refusal across a network change', async () => {
  let reject!: (error: Error) => void;
  const execute = vi.fn().mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; })).mockResolvedValue(ok);
  const yt = { actions: { execute }, session: {} } as unknown as Innertube;
  resolveAhead(yt, id);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  network.dispatchEvent(new Event('change'));
  const stopped = expect(resolvePlayer(yt, id)).rejects.toThrow('HTTP 429');
  reject(new Error('HTTP 429'));
  await stopped;
  expect(execute).toHaveBeenCalledOnce();
});

it('keeps a refused HLS preload across network changes and expiry without keeping a stale URL playable', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('', { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const execute = vi.fn().mockResolvedValueOnce({
    ...ok, streaming_data: { hls_manifest_url: 'https://manifest.googlevideo.com/master.m3u8' },
  }).mockResolvedValue(ok);
  const yt = { actions: { execute }, session: {} } as unknown as Innertube;
  resolveAhead(yt, id, true);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  network.dispatchEvent(new Event('change'));
  window.dispatchEvent(new Event('online'));
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
  resolveAhead(yt, id, true);
  await expect(resolvePlayer(yt, id)).rejects.toThrow('HTTP 403');
  expect(execute).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
  await expect(resolvePlayer(yt, id)).resolves.toMatchObject({ videoId: id });
});

it('allows a replacement selection and drops the previous refusal', async () => {
  const { yt, execute } = request("Sign in to confirm you're not a bot");
  resolveAhead(yt, id);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  window.dispatchEvent(new Event('online'));
  resolveAhead(yt, 'replacement');
  await expect(resolvePlayer(yt, 'replacement')).resolves.toMatchObject({ videoId: 'replacement' });
  await expect(resolvePlayer(yt, id)).resolves.toMatchObject({ videoId: id });
});

it('refreshes a successful preload when its URL expires', async () => {
  const execute = vi.fn().mockResolvedValue(ok);
  const yt = { actions: { execute }, session: {} } as unknown as Innertube;
  resolveAhead(yt, id);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
  await expect(resolvePlayer(yt, id)).resolves.toMatchObject({ videoId: id });
  expect(execute).toHaveBeenCalledTimes(2);
});

it('retries an ordinary transient failure from preloading at play time', async () => {
  const execute = vi.fn().mockRejectedValueOnce(new Error('HTTP 503')).mockResolvedValue(ok);
  const yt = { actions: { execute }, session: {} } as unknown as Innertube;
  resolveAhead(yt, id);
  await expect(resolvePlayer(yt, id)).resolves.toMatchObject({ videoId: id });
  expect(execute).toHaveBeenCalledTimes(2);
});

it('does not make an anonymous download request after a signed-in check', async () => {
  const { yt, execute } = request("Sign in to confirm you're not a bot");
  vi.mocked(getSignedInnertube).mockResolvedValueOnce(yt);
  await expect(fetchTrackAudio(id, undefined, { premium: true })).rejects.toMatchObject({ name: 'VerificationRequiredError' });
  expect(execute).toHaveBeenCalledOnce();
  expect(getInnertube).not.toHaveBeenCalled();
});

it.each(['Sign in to confirm your age', 'This video is age-restricted'])('remembers the actual age gate "%s" for this identity', async (reason) => {
  const { yt, execute } = request(reason);
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(resolvePlayer(yt, id)).rejects.toMatchObject({ name: 'UnplayableError', ageGated: true });
  }
  expect(unplayableReason(id)).toContain('age-restricted');
  expect(unplayableReason(id, true)).toBeNull();
  expect(execute).toHaveBeenCalledTimes(1);
});

it('does not lock out the only iOS client for ten minutes after an incomplete response', async () => {
  const execute = vi.fn().mockResolvedValueOnce({ playability_status: { status: 'OK' } }).mockResolvedValueOnce(ok);
  const yt = { actions: { execute }, session: {} } as unknown as Innertube;
  await expect(resolvePlayer(yt, id)).rejects.toThrow('no audio stream');
  await expect(resolvePlayer(yt, id)).resolves.toMatchObject({ videoId: id });
  expect(execute).toHaveBeenCalledTimes(2);
});
