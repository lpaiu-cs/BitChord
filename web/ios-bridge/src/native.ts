/**
 * The line from an injected script to the iOS app's native side
 * (ios/BitChord/NativeBridge.swift).
 *
 * - Calls: a WKScriptMessageHandlerWithReply, so `postMessage` answers with a
 *   promise. Each world has its own handler name: the page's can only keep the
 *   app awake between tracks; the bridge's reaches cookies, storage and the
 *   sign-in sheets.
 * - Events: the native side calls `window.__bitchordNative(name, data)` in the
 *   world that subscribed.
 */

interface ReplyHandler {
  postMessage(message: unknown): Promise<unknown>;
}

type Listener = (data: unknown) => void;

const listeners = new Map<string, Set<Listener>>();

(window as unknown as { __bitchordNative?: (name: string, data: unknown) => void }).__bitchordNative = (name, data) => {
  for (const listener of listeners.get(name) ?? []) {
    try {
      listener(data);
    } catch (error) {
      console.error(`BitChord: the ${name} listener failed`, error);
    }
  }
};

function handler(name: string): ReplyHandler {
  const found = (window as unknown as { webkit?: { messageHandlers?: Record<string, ReplyHandler | undefined> } }).webkit
    ?.messageHandlers?.[name];
  if (!found) throw new Error(`The iOS app's "${name}" handler is missing; this script only runs inside BitChord for iOS.`);
  return found;
}

/** Asks the native side; rejects with its error message (or when there's no native side). */
export async function callNative<T>(handlerName: string, method: string, params: unknown = {}): Promise<T> {
  return (await handler(handlerName).postMessage({ method, params })) as T;
}

/** A native push to this world, by name. Returns the unsubscribe. */
export function onNative(name: string, listener: Listener): () => void {
  let set = listeners.get(name);
  if (!set) listeners.set(name, (set = new Set()));
  set.add(listener);
  return () => set.delete(listener);
}
