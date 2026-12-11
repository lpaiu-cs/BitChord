// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import type { Track } from '@/data/music/types';
import { fetchTrackAudio } from '../automix/fetchAudio';
import { downloadTrack } from '../download';
import { YouTubeEngine } from './engine';
import { VerificationRequiredError } from './resolver';

const session = vi.hoisted(() => ({
  guest: { actions: { execute: vi.fn() }, session: {} },
  account: { actions: { execute: vi.fn() }, session: {} },
  signedIn: false,
  loadFile: vi.fn(),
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
      load = session.loadFile;
    },
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
  session.signedIn = false;
  const check = { playability_status: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } };
  session.guest.actions.execute.mockResolvedValue(check);
  session.account.actions.execute.mockResolvedValue(check);
});

it('waits for an explicit retry to use the signed-in session and stops if the check is still required', async () => {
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

it('keeps the signed-in retry after a successful player response followed by a file error', async () => {
  const engine = new YouTubeEngine(document.createElement('audio'));
  const id = 'babcdefghij';
  await expect(engine.load(id)).rejects.toBeInstanceOf(VerificationRequiredError);
  session.signedIn = true;
  const url = 'https://example.invalid/test.m4a';
  const format = { has_audio: true, mime_type: 'audio/mp4', url, decipher: async () => url };
  session.account.actions.execute.mockResolvedValueOnce({
    playability_status: { status: 'OK' }, streaming_data: { adaptive_formats: [format] },
  });
  session.loadFile.mockRejectedValueOnce(new Error('HTTP 403'));
  await expect(engine.load(id, { manualRetry: true })).rejects.toThrow('Couldn’t load the audio');
  expect(session.loadFile).toHaveBeenCalledOnce();
  await expect(engine.load(id, { manualRetry: true })).rejects.toBeInstanceOf(VerificationRequiredError);
  expect(session.account.actions.execute).toHaveBeenCalledTimes(2);
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
});

it('uses the signed-in session for an iOS download retry, but not for background analysis', async () => {
  const track: Track = {
    videoId: 'cabcdefghij', title: '밤편지', artists: [], album: null, durationSec: 253,
    explicit: false, thumbnail: null, index: null, plays: null,
  };
  await downloadTrack(track);
  expect(session.guest.actions.execute).toHaveBeenCalledOnce();
  session.signedIn = true;
  await expect(fetchTrackAudio(track.videoId)).rejects.toBeInstanceOf(VerificationRequiredError);
  expect(session.account.actions.execute).not.toHaveBeenCalled();
  await downloadTrack(track);
  expect(session.account.actions.execute).toHaveBeenCalledOnce();
  expect(session.guest.actions.execute).toHaveBeenCalledTimes(2);
});
