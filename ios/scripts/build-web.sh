#!/usr/bin/env bash
# Builds what the iOS app bundles from web/ into ios/BitChord/Web (git-ignored):
#
#   site/                the web player (web/app's Vite build), served at bitchord://app/
#   bitchord-page.js     injected into the page's world    (web/ios-bridge)
#   bitchord-bridge.js   injected into the app's own world (web/ios-bridge)
#
# Needs Node 22 or newer. pnpm is used if it's installed, else fetched with npx.
#
#   ios/scripts/build-web.sh
#
# VITE_PARTY_SERVER_URL (Listen Together) defaults to BitChord's public server.
set -euo pipefail

ios_dir="$(cd "$(dirname "$0")/.." && pwd)"
web_dir="$(cd "$ios_dir/../web" && pwd)"
out="$ios_dir/BitChord/Web"

export VITE_PARTY_SERVER_URL="${VITE_PARTY_SERVER_URL:-https://api.bitchord.kushagrasingh.in}"

pnpm_version="$(cd "$web_dir" && node -p "require('./package.json').packageManager.split('@')[1].split('+')[0]")"
if command -v pnpm >/dev/null 2>&1; then
  run_pnpm() { pnpm "$@"; }
else
  run_pnpm() { npx --yes "pnpm@$pnpm_version" "$@"; }
fi

cd "$web_dir"
run_pnpm install --frozen-lockfile
run_pnpm --dir app build

rm -rf "$out"
mkdir -p "$out"
cp -R app/dist "$out/site"
# Automix's models and the extension's zips: the iOS app has neither.
rm -rf "$out/site/models" "$out/site/downloads"
node ios-bridge/scripts/build.mjs "$out"
echo "ios/BitChord/Web is ready."
