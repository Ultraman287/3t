#!/bin/bash
# Draws docs/img/*.png for the README, with invented threads, in the simulator. Needs ffmpeg and what tools/sim.sh needs.   tools/readme_pictures.sh
set -euo pipefail
cd "$(dirname "$0")/.."; out=sim-out/readme; mkdir -p docs/img "$out"
tools/sim.sh do fixtures/sim/gallery/run.sh "$( [ "$(uname -s)" = Linux ] && pwd || wsl.exe -e pwd | tr -d '\r')/$out" readme-list readme-thread readme-talk
for p in list thread talk; do
  ffmpeg -v error -y -i "$out/readme-$p.png" -vf "crop=1440:810:80:155,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=none" "docs/img/$p.png"
done
ls -l docs/img
