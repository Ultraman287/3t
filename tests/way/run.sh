#!/bin/bash
# Tests of the easier ways in.   tests/way/run.sh qr | tailnet | scan
#   qr        shim/qr.c on synthetic pictures, on the headset, or here if this machine has libZXing.so.4 (ZXING_LIB names its folder)
#   tailnet   the core's way through Tailscale with the real Tailscale: a private control server (Headscale), a second machine and a
#             server on it, in a network of its own. Linux x64; fetches both by hash into $WAY_CACHE. Nobody is signed in to anything
#   scan      the real app in the simulator pairs with a real T3 server from the code that `t3 pair` draws, seen on a monitor at an angle.
#             tools/sim.sh do tests/way/run.sh scan; needs ZXING_LIB, as above
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd); cd "$root"
case ${1:-} in
  qr)
    go='gcc -O2 -std=gnu11 -D_GNU_SOURCE -DTX_SIM -Wall -Wextra -Ishim tests/way/qr_test.c -o $W/qr_test -ldl -lm -lpthread && LD_LIBRARY_PATH=${ZXING_LIB:-} timeout 100 $W/qr_test'
    if [ "$(uname -s)" = Linux ] && { [ -n "${ZXING_LIB:-}" ] || [ -e /usr/lib/libZXing.so.4 ]; }; then W=$(mktemp -d) bash -c "$go; r=\$?; rm -rf \$W; exit \$r"; exit; fi
    tools/quiet || exit
    tar -cf - shim/qr.c shim/tx.h tests/way/qr_test.c fixtures/qr | tools/fsh "set -e; W=\$HOME/3t/work/way/qr; mkdir -p \$W; cd \$W; tar -xf -; exec nice -n 19 flock -w 60 ~/3t/work/build.lock bash -c '$(echo "$go" | sed 's/\$W/./g')'" ;;
  tailnet) exec bash tests/way/tailnet.sh ;;
  scan)
    W=$(tools/fsh 'echo $HOME')/3t/work/next; T=$(mktemp -d /tmp/scan.XXXX); trap 'rm -rf "$T"' EXIT; mkdir -p "${2:-way-out}"
    export APP=$W/out/threet-sim PICTURES=$(realpath "${2:-way-out}") QR_TEST=$T/qr_test T3_SERVER=${T3_SERVER:-$(ls "$W"/../core/server/versions/*/t3 | tail -1)}
    gcc -O2 -std=gnu11 -D_GNU_SOURCE -DTX_SIM -Ishim tests/way/qr_test.c -o "$QR_TEST" -ldl -lm -lpthread
    TMPDIR=$T unshare -rn --pid --fork --kill-child --mount-proc bash -c 'ip link set lo up; ip link add d0 type dummy; ip addr add 192.0.2.2/24 dev d0; ip link set d0 up; ip route add default via 192.0.2.1; exec timeout 100 "$1" --test tests/way/scan.test.ts' _ "$W/out/core/node" ;;
  *) sed -n 2,8p "$0"; exit 2 ;;
esac
