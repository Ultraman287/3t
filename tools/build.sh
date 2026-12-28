#!/bin/bash
# Builds the app on the headset: the headset program and the simulator.   tools/build.sh [--test] [--dev]
# Run it on the PC: it sends the sources to ~/3t/work/next/src and continues there. Results: ~/3t/work/next/out,
# with the core in out/core, where the app looks for it. The core itself is built on the PC: tools/core.sh build.
#   --test   also run every unit test of the app        --dev   fast build without optimisation
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
W=$HOME/3t/work/next
if [ ! -x "$HOME/3t/blood/tc/blood" ]; then
  [ -s "$here/build/core/core.mjs" ] || { echo "there is no core yet: tools/core.sh build (or tools/dev build)" >&2; exit 1; }
  "$here/tools/fsh" 'bash -s adopt' < "$here/tools/install.sh"   # a folder from before it had its present name
  # The link drops for seconds at a time; sending is safe to repeat.
  for i in 1 2 3 4; do
    tar -C "$here" --exclude=shim/build -cf - package.blood app shim tools core tests fixtures build/core | timeout 60 "$here/tools/fsh" \
      'mkdir -p ~/3t/work/next/src && cd ~/3t/work/next/src && rm -rf app tools fixtures core tests build && tar -xf -' && break
    [ $i = 4 ] && { echo "headset not reachable" >&2; exit 1; }; sleep 3
  done
  # One build at a time on the headset, and never in the way of the app that is in use.
  exec timeout 600 "$here/tools/fsh" "nice -n 19 flock -w 300 ~/3t/work/build.lock bash ~/3t/work/next/src/tools/build.sh $*"
fi

B=$HOME/3t/blood/tc/blood
mkdir -p $W/{cache,state,tmp,out,sim}
export XDG_CACHE_HOME=$W/cache XDG_STATE_HOME=$W/state TMPDIR=$W/tmp
mode=--release test=
for a in "$@"; do case $a in --test) test=1 ;; --dev) mode=--dev ;; *) sed -n 2,4p "$0"; exit 2 ;; esac; done
cd "$here"
make -s -C shim -j4 all
[ -z "$test" ] || $B test
# The same sources with the other backend.
rm -rf $W/sim/app; mkdir -p $W/sim/shim/build
cp -r app $W/sim/; cp shim/core.c $W/sim/shim/; cp shim/build/libtx_sim.a $W/sim/shim/build/; sed 's/"tx_xr"/"tx_sim"/' package.blood > $W/sim/package.blood
$B build $mode -o $W/out/threet
(cd $W/sim && $B build $mode -o $W/out/threet-sim)
# The core, whole or not at all: SUMS is written on the way out and checked again by tools/deploy.sh.
install -m 755 tools/hex.sh $W/out/hex.sh   # the app runs the one beside it
mkdir -p $W/out/core
bash tools/node.sh $W/out/core
cp build/core/core.mjs build/core/proxy.mjs build/core/THIRD_PARTY_LICENCES.txt core/run $W/out/core/
chmod 755 $W/out/core/run
(cd $W/out/core && sha256sum node core.mjs proxy.mjs run NODE_LICENCE THIRD_PARTY_LICENCES.txt > SUMS)
ls -l $W/out $W/out/core | tail -n +2
