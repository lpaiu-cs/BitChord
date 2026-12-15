/**
 * The extension's work inside the iOS app: injected at document start into
 * the app's own content world (ios/BitChord/WebViewController.swift), apart
 * from the page's scripts, which can't reach its `browser`, cookies or storage.
 *
 * The page finds it as it finds the Firefox extension, through window
 * messages (shared/src/bridge/client.ts, relayBridge), exactly as it finds the
 * desktop app's preload (web/desktop/src/preload.ts). The site's code is the
 * same, and the request handling is the extension's own (lib/dispatch.ts),
 * running on the shim (shim.ts) instead of a browser.
 */
import { setTabsHost } from './shim';
import { callNative } from './native';
import {
  BRIDGE_CHANNEL,
  errorResponse,
  isBridgeRequest,
  type BridgeEvent,
  type BridgeEventMessage,
  type Capability,
} from '@bitchord/shared/bridge';
import * as discord from '../../extension/lib/discord';
import { createCookieWatcher, createDispatcher } from '../../extension/lib/dispatch';
import { setPlaybackSession } from '../../extension/lib/ytAuth';

// The page only receives public auth state. Only this world can attest which
// account occupied a reusable login slot when the native session was read.
setPlaybackSession({
  session: () => callNative<string | null>('bitchord', 'playback.session'),
  confirm: (binding) => callNative<boolean>('bitchord', 'playback.confirm', binding),
});

const CAPABILITIES: Capability[] = [
  'yt',
  'yt.auth',
  'yt.stats',
  'lyrics',
  'spotify',
  ...(discord.AVAILABLE ? (['discord'] as const) : []),
];

function broadcast(payload: BridgeEvent): void {
  const message: BridgeEventMessage = { channel: BRIDGE_CHANNEL, direction: 'event', payload };
  window.postMessage(message, location.origin);
}

const dispatch = createDispatcher({
  version: __BRIDGE_VERSION__,
  // The lib code's Chromium behaviour (no Firefox workarounds).
  browser: 'chromium',
  capabilities: CAPABILITIES,
  broadcast,
});

window.addEventListener('message', (event: MessageEvent) => {
  // Only the app's own page, at its own origin; answers and pushes aren't requests.
  if (event.origin !== location.origin || !isBridgeRequest(event.data)) return;
  const request = event.data;
  dispatch(request)
    .catch((error: unknown) => errorResponse(request.id, 'internal', String(error)))
    .then((response) => window.postMessage(response, location.origin));
});

// A sign-in or sign-out in a sheet: re-read the accounts and tell the page.
const onCookie = createCookieWatcher(broadcast);
browser.cookies.onChanged.addListener(({ cookie }) => onCookie(cookie));

discord.onDiscordState((data) => broadcast({ event: 'discord.state', data }));
browser.storage.onChanged.addListener((changes) => {
  if (!Object.keys(changes).some((key) => key.startsWith('discord.'))) return;
  void discord.discordState().then((data) => broadcast({ event: 'discord.state', data }));
});

setTabsHost({
  async openExtensionPage(path) {
    // The extension's Discord page only starts this; the app has no page to show for it.
    if (path.startsWith('/discord.html')) {
      discord.connectFromTab(() => {}).catch((error: unknown) => console.warn('BitChord: connecting Discord failed', error));
      return;
    }
    console.warn(`BitChord: no iOS page for bitchord-extension://app${path}`);
  },
});
