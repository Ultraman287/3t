#!/bin/bash
# The real app with a page and pictures, in the simulator on the headset: tests/web/app.trace on what tools/build.sh made.
#   tests/web/app.sh [out]      pictures, app.log and timing.csv in ./app-out
set -euo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd); out=${1:-app-out}; mkdir -p "$out"
tar -C "$here" -cf - tests/web/app.trace fixtures/web tools/web.sh | "$here/tools/fsh" 'mkdir -p ~/3t/work/next/web && cd ~/3t/work/next/web && rm -rf ./* && tar -xf -'
"$here/tools/fsh" <<'S' || echo "exit $?"
cd ~/3t/work/next/web && mkdir -p files root out home
V=$(sed -n 's/^VERSION=//p' tools/web.sh); ln -sfn ~/3t/work/html/arm64/chrome-headless-shell-linux-arm64 root/$V
ffmpeg -v error -y -f lavfi -i testsrc2=s=1280x800 -frames:v 1 files/image.png; ffmpeg -v error -y -f lavfi -i smptebars=s=1280x800 -frames:v 1 files/tab.png
cp fixtures/web/controls.html files/page.html
export T3_WEB_DIR=$PWD/root THREET_DIR=$PWD/home THREET_FAKE_FILES=$PWD/files T3_SIM_TRACE=$PWD/tests/web/app.trace T3_SIM_OUT=$PWD/out T3_SIM_PANELS=0 T3_SIM_GRID=0
nice -n 19 flock -w 300 ~/3t/work/build.lock timeout -k 3 55 ../out/threet-sim --fake --no-mic "x" > out/app.log 2>&1; r=$?
cat out/app.log; sleep 0.5; echo "browser processes left: $(pgrep -c -f "$PWD/root|proxy-user-data" || true)"; exit $r
S
"$here/tools/fsh" "tar -C ~/3t/work/next/web/out -cf - ." | tar -C "$out" -xf -
