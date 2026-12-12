import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Just what holdAcrossGaps reads of a media element. */
class FakeElement extends EventTarget {
  readonly HAVE_FUTURE_DATA = 3;
  readyState = 4;
  duration = 200;
  currentTime = 0;
  paused = false;
  at(seconds: number) {
    this.currentTime = seconds;
    this.dispatchEvent(new Event('timeupdate'));
  }
}

let app: { hold: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> };
let holdAcrossGaps: typeof import('./iosApp').holdAcrossGaps;
let playbackDuration: typeof import('./iosApp').playbackDuration;

beforeEach(async () => {
  app = { hold: vi.fn(), release: vi.fn() };
  vi.stubGlobal('window', { bitchordIOS: app });
  vi.resetModules();
  ({ holdAcrossGaps, playbackDuration } = await import('./iosApp'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('playbackDuration', () => {
  it('keeps a 4:12 AAC track seekable on its real timeline even when WebKit reports 8:26', () => {
    expect(playbackDuration(506, 252)).toBe(252);
    expect(playbackDuration(506, 252) * 0.25).toBe(63);
    expect(playbackDuration(251.8, 252)).toBe(251.8);
    expect(playbackDuration(Infinity, 252)).toBe(252);
    expect(playbackDuration(252, 0)).toBe(252);
    expect(playbackDuration(NaN, 0)).toBe(0);
  });

  it('still follows the media element on other platforms', async () => {
    vi.stubGlobal('window', {});
    vi.resetModules();
    expect((await import('./iosApp')).playbackDuration(506, 252)).toBe(506);
  });
});

const watch = (element: FakeElement, inFront = () => true, knownSec = () => 0) =>
  holdAcrossGaps(element as unknown as HTMLMediaElement, { inFront, knownSec });

describe('holdAcrossGaps (the iOS app)', () => {
  it('ignores download stalls until playback runs out of data, then asks once per gap', () => {
    const element = new FakeElement();
    const release = watch(element);
    element.at(40);
    element.dispatchEvent(new Event('stalled'));
    element.dispatchEvent(new Event('waiting'));
    element.at(45);
    expect(app.hold).not.toHaveBeenCalled();
    element.readyState = 2;
    element.dispatchEvent(new Event('waiting'));
    element.dispatchEvent(new Event('stalled'));
    element.dispatchEvent(new Event('waiting'));
    expect(app.hold).toHaveBeenCalledOnce();
    element.dispatchEvent(new Event('playing'));
    expect(app.release).toHaveBeenCalledOnce();
    element.dispatchEvent(new Event('waiting'));
    expect(app.hold).toHaveBeenCalledTimes(2);
    element.paused = true;
    element.dispatchEvent(new Event('pause'));
    release?.();
    element.dispatchEvent(new Event('stalled'));
    expect(app.release).toHaveBeenCalledTimes(2);
    expect(app.hold).toHaveBeenCalledTimes(2);
    element.paused = false;
    element.dispatchEvent(new Event('waiting'));
    expect(app.hold).toHaveBeenCalledTimes(3);
  });

  it('keeps the same recovery gap across an internal pause and a failed stream reload', () => {
    const element = new FakeElement();
    watch(element);
    element.readyState = 2;
    element.dispatchEvent(new Event('waiting'));
    element.paused = true;
    element.dispatchEvent(new Event('pause'));
    element.dispatchEvent(new Event('emptied'));
    element.dispatchEvent(new Event('loadstart'));
    element.paused = false;
    element.dispatchEvent(new Event('waiting'));
    expect(app.release).not.toHaveBeenCalled();
    // The two source events renew the task. A repeated wait doesn't.
    expect(app.hold).toHaveBeenCalledTimes(3);
    element.dispatchEvent(new Event('playing'));
    expect(app.release).toHaveBeenCalledOnce();
  });

  it('asks once, in the last seconds before the end', () => {
    const element = new FakeElement();
    watch(element);
    element.at(100);
    element.at(190);
    element.at(191);
    expect(app.hold).toHaveBeenCalledTimes(1);
  });

  it('asks again after a seek back from the last seconds', () => {
    const element = new FakeElement();
    watch(element);
    element.at(190);
    element.at(50);
    element.at(192);
    expect(app.hold).toHaveBeenCalledTimes(2);
  });

  it("ends at YouTube's length when the element reads the file as longer", () => {
    const element = new FakeElement();
    element.duration = Infinity;
    watch(element, () => true, () => 180);
    element.at(170);
    expect(app.hold).toHaveBeenCalledTimes(1);
  });

  it('leaves the deck that is not in front alone', () => {
    const element = new FakeElement();
    watch(element, () => false);
    element.dispatchEvent(new Event('emptied'));
    element.at(195);
    element.dispatchEvent(new Event('playing'));
    expect(app.hold).not.toHaveBeenCalled();
    expect(app.release).not.toHaveBeenCalled();
  });
});
