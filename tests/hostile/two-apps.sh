#!/bin/bash
# The app itself in bad places, in the simulator on the headset: two copies at once, a full disk, killed copies.
#   tests/hostile/two-apps.sh      prints what happened; nothing here needs a T3 server
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
"$root/tools/fsh" <<'EOF'
set -u
H=$HOME/3t/work/core/hostile; A=$HOME/3t/work/next/out/threet-sim; D=$H/two; rm -rf $D; mkdir -p $D
printf '0 gaze=0,0\n9000\n' > $D/trace
app() { env HOME=$D THREET_DIR=$D/$1 T3_SIM_TRACE=$D/trace T3_SIM_OUT=$D/out-$2 T3_SIM_SIZE=320x200 T3_SIM_PANELS=0 nice -n 15 taskset -c 0-2 $A --live --no-mic > $D/$2.log 2>&1; echo "$2: app ended with $?"; }
cores() { grep -lsz "^THREET_DIR=$D/" /proc/[0-9]*/environ 2>/dev/null | while read -r f; do tr '\0' ' ' < "${f%environ}cmdline" 2>/dev/null | grep -c core.mjs; done | grep -c 1; }
echo "== two copies on one folder"
mkdir $D/a; app a first & app a second & sleep 5; echo "cores running: $(cores)"; ls $D/a/state/core/files | wc -l | sed 's/$/ picture folders for two cores/'; wait
echo "== a state folder that cannot be written"
mkdir -p $D/b/state; chmod 500 $D/b/state $D/b; app b locked; chmod 700 $D/b $D/b/state; grep -E "core|could" $D/locked.log | cut -c1-140 | sort | uniq -c
echo "== a login file that is damaged"
mkdir -p $D/c/state/core; printf '{"schemaVersion":1,"targ' > $D/c/state/core/catalog.json; app c damaged; grep -E "core|could" $D/damaged.log | cut -c26-140 | sort | uniq -c
echo "== modes"; find $D/a -type f ! -perm 600 -printf '%m %P\n' | head; find $D/a -type d ! -perm 700 -printf '%m %P\n' | head
echo "== killed three times in a row"
mkdir $D/d; for i in 1 2 3; do app d kill$i & sleep 2.5; pkill -9 -P $(jobs -p | tail -1) -f "$A" 2>/dev/null || true; for p in $(grep -lsz "^THREET_DIR=$D/d" /proc/[0-9]*/environ | cut -d/ -f3); do [ "$(cat /proc/$p/comm 2>/dev/null)" = threet-sim ] && kill -9 $p; done; wait; done 2>/dev/null
sleep 0.3; echo "cores left: $(cores)"
EOF
