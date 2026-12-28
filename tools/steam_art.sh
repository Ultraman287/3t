#!/bin/bash
# Draws assets/steam/*.png from art.html. Needs ffmpeg and Chrome, Chromium or Edge (BROWSER names it).   tools/steam_art.sh
set -euo pipefail
cd "$(dirname "$0")/../assets/steam"; url=file://$PWD/art.html
if command -v cygpath >/dev/null; then url=file:///$(cygpath -m "$PWD/art.html"); fi
for p in capsule,920,430 portrait,600,900 hero,3840,1240 logo,1280,400 icon,256,256; do
  IFS=, read -r n w h <<<"$p"; raw=$PWD/raw.png; command -v cygpath >/dev/null && raw=$(cygpath -w "$raw")
  # A window has a least size and a border, so take more and cut.
  "${BROWSER:-chromium}" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --default-background-color=00000000 --window-size="$((w + 400)),$((h + 300))" --screenshot="$raw" "$url#$p" 2>/dev/null
  ffmpeg -v error -y -i raw.png -vf "crop=$w:$h:0:0" "$n.png"
done
rm -f raw.png; ls -l ./*.png
