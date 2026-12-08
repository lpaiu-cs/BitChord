// Bundles the two scripts the iOS app injects into its web view:
//
//   bitchord-page.js    the page's world: the network shim and window.bitchordIOS
//   bitchord-bridge.js  the app's own world: the extension's work (lib/dispatch.ts)
//
//   node scripts/build.mjs [outdir]     default: dist/

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const outdir = resolve(process.argv[2] ?? `${root}dist`);
const extensionPackage = JSON.parse(readFileSync(new URL('../../extension/package.json', import.meta.url), 'utf8'));

const common = {
  bundle: true,
  // Not minified: scripting.executeScript sends a function's own source to
  // another web view, so names inside it must stay as written.
  minify: false,
  sourcemap: false,
  format: 'iife',
  platform: 'browser',
  // WKWebView on the oldest iOS the app supports (ios/project.yml).
  target: ['safari16'],
  legalComments: 'none',
  logLevel: 'info',
  define: {
    __BRIDGE_VERSION__: JSON.stringify(extensionPackage.version),
    // The extension's lib code, as its Chromium build compiles it.
    'import.meta.env.FIREFOX': 'false',
    __DISCORD_PRESENCE__: 'true',
    __ADDON_AUTH_URL__: JSON.stringify(''),
  },
};

await build({ ...common, entryPoints: [`${root}src/page.ts`], outfile: `${outdir}/bitchord-page.js` });
await build({ ...common, entryPoints: [`${root}src/bridge.ts`], outfile: `${outdir}/bitchord-bridge.js` });
