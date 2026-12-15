// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Types } from 'youtubei.js/web';

type Options = { fetch: typeof fetch; cache: Types.ICache };
function client() {
  return { session: { context: { client: { clientName: 'WEB', clientVersion: 'test' } }, logged_in: false } };
}

const { create, get, set } = vi.hoisted(() => ({
  create: vi.fn<(options: Options) => Promise<ReturnType<typeof client>>>(),
  get: vi.fn<Types.ICache['get']>(),
  set: vi.fn<Types.ICache['set']>(),
}));

vi.mock('@/config', () => ({ config: { ios: true } }));
vi.mock('youtubei.js/web', () => ({
  Platform: { shim: {} },
  Innertube: { create },
  UniversalCache: class {
    get = get;
    set = set;
    async remove() {}
  },
}));

const playerScript = 'https://www.youtube.com/iframe_api';
const request = vi.fn<typeof fetch>();
const databases = vi.fn(async () => []);
const deleteDatabase = vi.fn();

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('indexedDB', { databases, deleteDatabase });
  create.mockImplementation(async () => client());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(['getInnertube', 'getSignedInnertube'] as const)('%s expires a shared startup and only an explicit retry builds a new session', async (name) => {
  const load = (await import('./innertube'))[name];
  // Emulate a transport that ignores cancellation and settles after the retry.
  let finish!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
  create.mockImplementationOnce(async ({ fetch }) => {
    await fetch(playerScript);
    return client();
  });
  const first = load();
  const timedOut = expect(first).rejects.toThrow(/timed out/i);
  expect(load()).toBe(first);
  await vi.dynamicImportSettled();
  expect(request).toHaveBeenCalledTimes(1);
  const signal = request.mock.calls[0]![1]?.signal;
  await vi.advanceTimersByTimeAsync(14_999);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await timedOut;
  expect(signal?.aborted).toBe(true);
  expect(create).toHaveBeenCalledTimes(1);

  const replacement = await load();
  expect(replacement.session.logged_in).toBe(name === 'getSignedInnertube');
  finish(new Response('late'));
  await vi.advanceTimersByTimeAsync(0);
  expect(await load()).toBe(replacement);
  expect(create).toHaveBeenCalledTimes(2);
  expect(databases).not.toHaveBeenCalled();
  expect(deleteDatabase).not.toHaveBeenCalled();
});

it('a rejected old initialization cannot evict the replacement session', async () => {
  const { getInnertube } = await import('./innertube');
  let fail!: (error: Error) => void;
  create.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  const first = expect(getInnertube()).rejects.toThrow(/timed out/i);
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(15_000);
  await first;
  const replacement = await getInnertube();
  fail(new Error('late network error'));
  await vi.advanceTimersByTimeAsync(1);
  expect(await getInnertube()).toBe(replacement);
  expect(create).toHaveBeenCalledTimes(2);
  expect(deleteDatabase).not.toHaveBeenCalled();
});

it('keeps caller cancellation intact after successful startup and never aborts a live session', async () => {
  const { getInnertube } = await import('./innertube');
  request.mockImplementation(async () => new Response('ok'));
  create.mockImplementationOnce(async ({ fetch }) => {
    await fetch(playerScript);
    return client();
  });
  const yt = await getInnertube();
  const initial = request.mock.calls[0]![1]?.signal;
  const controller = new AbortController();
  await create.mock.calls[0]![0].fetch(playerScript, { signal: controller.signal });
  const later = request.mock.calls[1]![1]?.signal;
  expect(later).toBe(controller.signal);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(initial?.aborted).toBe(false);
  expect(later?.aborted).toBe(false);
  expect(await getInnertube()).toBe(yt);
  expect(databases).not.toHaveBeenCalled();
});

it.each(['get', 'set'] as const)('treats blocked and rejected cache.%s as optional within 1.5 seconds', async (operation) => {
  const { getInnertube, getSignedInnertube } = await import('./innertube');
  const cacheCall = operation === 'get' ? get : set;
  cacheCall.mockImplementationOnce(() => new Promise<never>(() => {}))
    .mockRejectedValueOnce(new Error('storage unavailable'));
  const miss = vi.fn();
  create.mockImplementation(async ({ cache }) => {
    if (operation === 'get') miss(await cache.get('innertube_session_data'));
    else await cache.set('player', new ArrayBuffer(4));
    return client();
  });
  for (const load of [getInnertube, getSignedInnertube]) {
    const ready = vi.fn();
    const failed = vi.fn();
    void load().then(ready, failed);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(1500);
    expect(failed).not.toHaveBeenCalled();
    expect(ready).toHaveBeenCalledOnce();
  }
  expect(cacheCall).toHaveBeenCalledTimes(2);
  if (operation === 'get') expect(miss.mock.calls).toEqual([[undefined], [undefined]]);
  expect(databases).not.toHaveBeenCalled();
  expect(deleteDatabase).not.toHaveBeenCalled();
});

it('surfaces a verification request without retrying or deleting the database', async () => {
  const { getInnertube } = await import('./innertube');
  create.mockRejectedValueOnce(new Error('Sign in to confirm you are not a bot'));
  await expect(getInnertube()).rejects.toThrow(/not a bot/);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(create).toHaveBeenCalledOnce();
  expect(databases).not.toHaveBeenCalled();
  expect(deleteDatabase).not.toHaveBeenCalled();
});
