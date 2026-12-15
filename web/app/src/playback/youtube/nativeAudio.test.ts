// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { NativeAudio, type DetachedAudio } from './nativeAudio';

const current: DetachedAudio = {
  id: 'deck', sequence: 1, entryId: 'A', videoId: 'aaaaaaaaaaa', client: 'VISIONOS', signed: false,
  position: 20, duration: 200, paused: false, revision: 1, routeRevision: 7,
};

type Bridge = ConstructorParameters<typeof NativeAudio>[1];
function harness() {
  let send!: Parameters<Bridge['onAudio']>[0];
  const audio = vi.fn<Bridge['audio']>().mockResolvedValue(undefined);
  const element = document.createElement('audio');
  const native = new NativeAudio(element, {
    nativeQueue: true, audio, onAudio(listener) { send = listener; return () => {}; },
  }, vi.fn());
  return { native, audio, element, emit: (event: Parameters<typeof send>[0]) => send(event) };
}

it('keeps the initiating route on skips and ignores an older route after headphones disconnect', async () => {
  const { native, audio, emit } = harness();
  await native.attach(current);
  native.skip('next');
  expect(audio).toHaveBeenLastCalledWith({ action: 'next', id: 'deck', routeRevision: 7 });
  emit({ ...current, event: 'pause', paused: true, routeRevision: 8 });
  emit({ ...current, event: 'time', sequence: 0 });
  native.skip('previous');
  expect(audio).toHaveBeenLastCalledWith({ action: 'previous', id: 'deck', routeRevision: 8 });
});

it('hydrates the final handoff before delivering events and only acknowledges the matching occurrence', async () => {
  const { native, audio, element, emit } = harness();
  const next = { ...current, sequence: 2, entryId: 'B', videoId: 'bbbbbbbbbbb', playedEntryIds: ['A', 'B'], paused: true };
  const order: string[] = [];
  audio.mockImplementationOnce(async () => {
    emit({ ...next, event: 'pause' });
    return next;
  });
  element.addEventListener('pause', () => order.push('pause'));
  await native.attach(current, (result) => {
    expect(result).toEqual(next);
    order.push('hydrate');
  });
  expect(order[0]).toBe('hydrate');
  expect(element.paused).toBe(true);
  native.acknowledgePlay('A');
  expect(audio).toHaveBeenCalledOnce();
  native.acknowledgePlay('B');
  expect(audio).toHaveBeenLastCalledWith({ action: 'heard', id: 'deck', sequence: 2, entryId: 'B' });
  native.confirmProfile('anonymous');
  expect(audio).toHaveBeenLastCalledWith({ action: 'profile', id: 'deck', profile: 'anonymous' });
});
