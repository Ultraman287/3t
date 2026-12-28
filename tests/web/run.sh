#!/bin/bash
# The web panel, checked on the headset in the simulator: no XR session, nothing outside ~/3t/work/web.
#   tests/web/run.sh [unit|pixels|pages|scroll|anim|hostile|life|hang|orphan|install|blood ...]     all when none is named, except install
# Each part ends within a minute. Pictures land in ./sim-out/web. Exit 0 when everything passed.
#   unit     parsing of browser messages: ASan, UBSan, 200,000 damaged messages
#   pixels   tx_pixels_*: refusals, wrong size, panels destroyed while filled, mixed with drawing lists, under TSan and ASan
#   pages    a still page costs nothing; hover, press, scroll, link; latency     anim   images/s, missed frames, CPU, hidden, resumed
#   scroll   tall pages: the window over the picture, lists, links, pages that must stay as they are
#   hostile  a page that tries to get out, and what its processes can see        life   crashes, giving up, idle stop, dying panels
#   net      what a page may reach: CDN scripts and frames from the real internet, private and special addresses, dead proxy     slow a script that never comes
#   hang     endless loop, console flood, 12 MB page, panel change              orphan kill -9 of the app leaves no browser
#   image    pictures from files: formats, sizes, broken ones and bombs, freed while loading
#   install  the real 130 MB download, broken off, resumed, damaged; then through the app
#   blood    the Blood wrapper against the real library
# CORES=1c sets T3_WEB_CORES for a measurement.
set -uo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd); D='$HOME/3t/work/web'
fsh() { "$here/tools/fsh" "$@"; }
[ $# -gt 0 ] || set -- unit pixels pages scroll anim hostile net slow life hang image orphan blood
[ -f "$here/build/core/proxy.mjs" ] || { echo 'first: tools/core.sh build, for the proxy' >&2; exit 1; }
tar -C "$here" --exclude=./build --exclude=shim/build -cf - shim tools/web.sh tests/web fixtures/web app/src/web app/src/tx build/core/proxy.mjs | fsh "mkdir -p $D/src && tar -C $D/src -xf -" || exit 1
fsh "PARTS='$*' CORES='${CORES:-}' DBG='${DBG:-}' nice -n 19 flock -w 300 \$HOME/3t/work/build.lock bash $D/src/tests/web/on_headset.sh"; code=$?
mkdir -p "$here/sim-out/web"; fsh "tar -C $D/out -cf - ." | tar -C "$here/sim-out/web" -xf -
exit $code
