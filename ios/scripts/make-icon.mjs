// Renders the iOS app icon (BitChord/Assets.xcassets/AppIcon.appiconset/AppIcon.png)
// from the site's app icon (web/app/public/favicon.svg): full-bleed and square,
// since iOS rounds the corners itself. The PNG is committed; run this again
// only when the logo changes (it uses the desktop app's resvg):
//
//   node ios/scripts/make-icon.mjs
//
// resvg writes RGBA; flatten it to RGB afterwards (an App Store icon may not
// have an alpha channel), e.g. with Pillow: Image.open(p).convert("RGB").save(p).

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../web/desktop/package.json', import.meta.url));
const { Resvg } = require('@resvg/resvg-js');

const source = readFileSync(new URL('../../web/app/public/favicon.svg', import.meta.url), 'utf8').replace(/\s+rx="\d+"/, '');
const png = new Resvg(source, { fitTo: { mode: 'width', value: 1024 }, background: '#FA233B' }).render().asPng();
writeFileSync(new URL('../BitChord/Assets.xcassets/AppIcon.appiconset/AppIcon.png', import.meta.url), png);
console.log('AppIcon.png');
