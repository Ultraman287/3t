#!/bin/bash
# Attacks on routing: the wrong thread, the wrong moment, or twice. Runs on the PC; no XR session, no microphone, nothing real is sent.
#   tests/routing/run.sh unit              reducer and engine cases, and shim/xr.c's button edges against a pretend runtime (headset)
#   tests/routing/run.sh storm [SEED ...]  the whole app in the simulator against a hostile core, 45 s; the first seed runs calm (headset)
#   tests/routing/run.sh act [SEED ...]    the same for answers, stops and new threads: requests replaced under the eyes, runs that end
#   tests/routing/run.sh hint [OUT]        two pictures: which card "This one?" points at after a page turn (headset)
# A failing case is an open problem until its fix lands. Works in ~/3t/work/routing.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd); here=$root/tests/routing; what=${1:-}; [ $# -gt 0 ] && shift
fsh() { "$root/tools/fsh" "$@"; }
env='W=$HOME/3t/work/routing; export XDG_CACHE_HOME=$W/cache XDG_STATE_HOME=$W/state TMPDIR=$W/tmp; B=$HOME/3t/blood/tc/blood; mkdir -p $W/{cache,state,tmp,out,src}'
send() {
  tar -C "$root" --exclude=build -cf - package.blood app shim tools/web.sh tests/routing tests/stand_in_core.py | fsh "$env; cd \$W/src && rm -rf app tests tools && tar -xf - && make -s -C shim -j4 all"
}
sim() { # the app with its locks and sheets printed; the repo is never changed
  send; fsh "$env; rm -rf \$W/sim; mkdir -p \$W/sim/shim/build; cd \$W/src; cp -r app \$W/sim/; cp shim/core.c \$W/sim/shim/; cp shim/build/libtx_sim.a \$W/sim/shim/build/
    sed 's/\"tx_xr\"/\"tx_sim\"/' package.blood > \$W/sim/package.blood; python3 tests/routing/spy.py \$W/sim; cd \$W/sim; \$B build --dev -o \$W/out/threet-sim | tail -5"
}
case $what in
unit)
  send
  fsh "$env; cd \$W/src; cp tests/routing/routing_model.blood app/src/model/; cp tests/routing/routing_targeting.blood app/src/targeting/
    timeout 60 \$B test -k ROUTING --show-output 2>&1 | grep -E '^threet|got|refused|passed' | awk '!s[\$0]++' || true
    gcc -std=gnu11 -O1 -w -Ishim -Ishim/include -o \$W/out/focus tests/routing/focus_press.c shim/build/shared/raster.o \$(pkg-config --cflags --libs pangocairo) -lvulkan -lm -lpthread -ldl && timeout 30 \$W/out/focus" ;;
act) sim; fsh "$env; cd \$W; PYTHONPATH=src/tests timeout 100 python3 src/tests/routing/acting_storm.py \$W/out/threet-sim \$W/runs $*" ;;
storm) sim; fsh "$env; cd \$W; PYTHONPATH=src/tests timeout 100 python3 src/tests/routing/routing_storm.py \$W/out/threet-sim \$W/runs $*" ;;
hint)
  sim; out=${1:-sim-out}; mkdir -p "$out"
  fsh "$env; cd \$W; rm -rf hint; mkdir hint; HOME=\$W/hint THREET_DIR=\$W/hint T3_SIM_TRACE=src/tests/routing/hint.trace T3_SIM_OUT=hint/out T3_SIM_PANELS=0 T3_SIM_SIZE=1200x750 timeout 30 out/threet-sim --fake --no-mic 'some words' >hint/log 2>&1; tar -C hint/out -cf - page-1.png page-2.png" | tar -C "$out" -xf -
  echo "pictures in $out" ;;
*) sed -n 2,7p "$0"; exit 2 ;;
esac
