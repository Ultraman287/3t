#!/bin/bash
# Load, timing and life of the web panel under attack; from the PC:  tests/web/load.sh [part ...]      each under a minute, in ~/3t/work/web/load
#   scale  clicks and scrolls at eight scales      ghost  presses that must not become clicks, two links from one press
#   starts 24 cold starts    churn  90 random opens and closes, panels replaced    flap  hidden and shown quickly, and during a start
#   kill   SIGKILL at nine moments of a start      stop   SIGSTOP, AT=ms after the start      never  a loop that blocks the first paint    slow  4 s of it
#   stale  pictures of a page after it was closed  odd    pages that paint nothing, noise, 20,000 px, dialogs, a loop on leaving
#   idle   visible, but the app takes no frames    long   MINUTES=n of animation, memory
#   stick  pointer and scroll sent every frame for 5 s on three pages; AT=1..9 runs one of the nine cases
#   edge   scrolls on pages that cannot move, at several paces
#   asan:<part>, tsan:<part>   the same with web.c, raster.c and sim.c under a sanitizer
set -uo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd); D='$HOME/3t/work/web/load'
[ $# -gt 0 ] || set -- scale ghost starts churn flap kill stop never slow stale odd idle stick edge long
[ -n "${KEEP:-}" ] || tar -C "$here" --exclude=shim/build -cf - shim tools/web.sh tests/web fixtures/web build/core/proxy.mjs | "$here/tools/fsh" "mkdir -p $D/src && tar -C $D/src -xf -" || exit 1
"$here/tools/fsh" "PARTS='$*' AT='${AT:-}' MINUTES='${MINUTES:-0.8}' LOG='${LOG:-0}' nice -n 19 flock -w 300 \$HOME/3t/work/build.lock bash $D/src/tests/web/load_on_headset.sh"
