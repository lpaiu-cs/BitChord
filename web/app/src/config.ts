/**
 * Running in the desktop app (web/desktop), whose preload sets this flag.
 * The app is its own bridge there, so nothing asks for the extension.
 */
const desktop = typeof window !== 'undefined' && !!(window as { bitchordDesktop?: unknown }).bitchordDesktop;

/**
 * Running in the iOS app (ios/), whose injected script sets this flag before
 * the page's own scripts run. Like the desktop app it is its own bridge; unlike
 * it there are no addons or window chrome, and WebKit plays YouTube's audio as
 * a plain file (playback/youtube/engine.ts).
 */
const ios = typeof window !== 'undefined' && !!(window as { bitchordIOS?: unknown }).bitchordIOS;

/** Build-time configuration, from Vite's `VITE_*` environment variables. */
export const config = {
  /** Pinned in development by the manifest `key` (web/extension/wxt.config.ts). */
  chromiumExtensionId: import.meta.env.VITE_EXTENSION_ID_CHROMIUM || DEV_EXTENSION_ID,
  /** The extension packages (web/extension: `pnpm package` copies them into public/downloads). */
  extensionChromeUrl: import.meta.env.VITE_EXTENSION_CHROME_URL || '/downloads/bitchord-extension-chrome.zip',
  extensionFirefoxUrl: import.meta.env.VITE_EXTENSION_FIREFOX_URL || '/downloads/bitchord-extension-firefox.zip',
  /** The version the zips above hold, for the "update available" notice. */
  extensionManifestUrl: import.meta.env.VITE_EXTENSION_MANIFEST_URL || '/downloads/extension.json',
  androidAppUrl: import.meta.env.VITE_ANDROID_APP_URL || 'https://github.com/kushagrasinghx/BitChord/releases/latest',
  /** BitChord's Listen Together server. vite.config.ts refuses a production build without it. */
  partyServerUrl: import.meta.env.VITE_PARTY_SERVER_URL ?? '',
  desktop,
  ios,
  /** An app (desktop or iOS) rather than a browser tab: it is its own bridge, so there's no extension to ask for. */
  standalone: desktop || ios,
} as const;
