// @vitest-environment happy-dom
import type { Innertube } from 'youtubei.js/web';
import { beforeEach, expect, it, vi } from 'vitest';
import { fetchTrackAudio } from '../automix/fetchAudio';
import { getInnertube, getSignedInnertube } from './innertube';
import { clientsFor, onSessionChanged, resolveAhead, resolvePlayer, unplayableReason } from './resolver';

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
