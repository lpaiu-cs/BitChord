// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { YouTubeEngine } from './engine';
import { VerificationRequiredError } from './resolver';

const session = vi.hoisted(() => ({
  guest: { actions: { execute: vi.fn() }, session: {} },
  account: { actions: { execute: vi.fn() }, session: {} },
  signedIn: false,
}));

vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('@/extension/useYtAuth', () => ({ ytAuthSnapshot: () => ({ signedIn: session.signedIn }) }));
vi.mock('./innertube', () => ({
  getInnertube: async () => session.guest,
  getSignedInnertube: async () => session.account,
}));
vi.mock('./botguard', () => ({ botguard: {} }));
vi.mock('youtubei.js/web', () => ({
  Utils: { generateRandomString: () => 'test' },
  YT: { VideoInfo: class { constructor([response]: object[]) { Object.assign(this, response); } } },
}));
vi.mock('shaka-player/dist/shaka-player.compiled', () => ({
  default: {
    util: { Error: class extends Error {} },
    polyfill: { installAll() {} },
    Player: class {
      configure() {}
      attach() {}
      getNetworkingEngine() { return null; }
      addEventListener() {}
      unload() {}
    },
  },
}));

it('waits for an explicit retry to use the signed-in session and stops if the check is still required', async () => {
  const check = { playability_status: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } };
  session.guest.actions.execute.mockResolvedValue(check);
  session.account.actions.execute.mockResolvedValue(check);
  const engine = new YouTubeEngine(document.createElement('audio'));
  const id = 'abcdefghijk';
  await expect(engine.load(id)).rejects.toBeInstanceOf(VerificationRequiredError);
  session.signedIn = true;
  await engine.prepare(id);
  expect(session.account.actions.execute).not.toHaveBeenCalled();
  await expect(engine.load(id, { manualRetry: true })).rejects.toBeInstanceOf(VerificationRequiredError);
  expect(session.account.actions.execute).toHaveBeenCalledOnce();
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
});
