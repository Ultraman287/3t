#!/bin/bash
# Attacks on what became reachable from outside: the pages' proxy, redirects, scanned codes, pictures. Then ordinary life.
#   tests/open/run.sh proxy        core/src/proxy.ts, with a name server that never answers
#   tests/open/run.sh redirect     the built core against machines that send it elsewhere. T3_SERVER, CORE as in core/README.md
#   tests/open/run.sh qr           shim/qr.c on hostile pictures; ZXING_LIB as in tests/way/run.sh
#   tests/open/run.sh pictures     shim/image.c with a decoder that was taken over, and with one that hangs: needs pangocairo
#   tests/open/run.sh ui           hostile codes on the scan page; on any machine, BLOOD names the compiler, as for tools/test.sh
#   tests/open/run.sh pages        what one page can take from the next, with the real browser: needs systemd, bwrap and T3_WEB_DIR as in
#                                  shim/web.c, ESBUILD, and `make` with the libraries of the simulator
#   tests/open/run.sh day          MINUTES=5 of mixed use, then STARTS=100 starts and ends. APP, T3_SERVER, PICTURES as in tests/whole/run.sh,
#                                  T3_WEB_DIR for real pages, TAILSCALE the folder of its programs
# Linux with `node` of tools/node.sh in PATH. The first two run in a network of their own: nothing here can reach any other.
# Tests named A1, B2, C3 ... stand for a defect that was found this way and is fixed.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd); what=${1:-}; T=$(mktemp -d /tmp/open.XXXX); trap 'rm -rf "$T"' EXIT; cd "$root"
case $what in
proxy|redirect)
  echo 'nameserver 127.0.0.1' > "$T/resolv"; export TMPDIR=$T CORE=${CORE:-$root/build/core/core.mjs} BLACK_HOLE=1
  unshare -rnm --pid --fork --kill-child --mount-proc bash -c 'ip link set lo up; ip link add d0 type dummy; ip addr add 192.0.2.2/24 dev d0; ip addr add 100.64.0.9/32 dev d0; ip link set d0 up
    mount --bind "$1/resolv" "$(readlink -f /etc/resolv.conf)"; exec timeout 110 node --test --test-reporter=spec "$2"' _ "$T" "tests/open/$what.test.ts" ;;
qr)
  gcc -O2 -std=gnu11 -D_GNU_SOURCE -DTX_SIM -Wall -Wextra -Ishim tests/open/qr.c -o "$T/qr" -ldl -lm -lpthread
  LD_LIBRARY_PATH=${ZXING_LIB:-} timeout 100 "$T/qr" ;;
pictures)
  gcc -O1 -g -fsanitize=address,undefined -std=gnu11 -w -Ishim tests/open/pictures.c -o "$T/pictures" $(pkg-config --cflags --libs pangocairo) -lm -lpthread
  mkdir "$T/f"; ASAN_OPTIONS=detect_leaks=0 timeout 100 "$T/pictures" "$T/f" ;;
ui)
  mkdir -p "$T/shim" "$T/tools"; cp -r app fixtures "$T/"; cp shim/core.c shim/tx.h "$T/shim/"; cp tools/test.sh "$T/tools/"; cp tests/open/open_ui.blood "$T/app/src/ui/"
  THREET_TEST_DIR=$T/run "$T/tools/test.sh" -k "OPEN " ;;
pages)
  mkdir -p "$T/shared" "$T/way"; "${ESBUILD:-esbuild}" tests/open/pages-proxy.ts --bundle --platform=node --format=esm --outfile="$T/way/proxy.mjs" --log-level=warning
  ln -s "$(command -v node)" "$T/way/node"; printf '0 gaze=0,0\n600000 note=end\n' > "$T/trace"; cd shim; make -s O="$T" "$T/libtx_sim.a"
  gcc -O2 -std=gnu11 -w -I. -Wl,--wrap=tx_pixels_begin,--wrap=tx_pixels_end -o "$T/pages" ../tests/open/pages.c "$T/libtx_sim.a" $(pkg-config --cflags --libs pangocairo libpipewire-0.3) -lm -lpthread
  export FIXTURES=$root/fixtures/web T3_SIM_FAST=0 T3_SIM_TRACE=$T/trace T3_SIM_PANELS=0 T3_SIM_OUT=$T T3_WEB_PROXY=$T/way T3_WEB_LOG=1; code=0
  for w in flood names; do echo "== $w"; timeout 58 "$T/pages" $w > "$T/log" 2>&1 || code=1; grep -aE '^(ok|FAIL)|# proxy|strike' "$T/log" || true; done; exit $code ;;
day) export TMPDIR=$T; cd tests/open; timeout "${LIMIT:-1500}" node --test --test-reporter=spec day.test.ts ;;
*) sed -n 2,14p "$0"; exit 2 ;;
esac
