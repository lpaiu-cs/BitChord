import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Just what holdAcrossGaps reads of a media element. */
class FakeElement extends EventTarget {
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

beforeEach(async () => {
  app = { hold: vi.fn(), release: vi.fn() };
  vi.stubGlobal('window', { bitchordIOS: app });
  vi.resetModules();
  ({ holdAcrossGaps } = await import('./iosApp'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const watch = (element: FakeElement, inFront = () => true, knownSec = () => 0) =>
  holdAcrossGaps(element as unknown as HTMLMediaElement, { inFront, knownSec });

describe('holdAcrossGaps (the iOS app)', () => {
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
