#!/bin/bash
# Hostile-core checks of the app in the simulator. Runs on the PC, works on the headset; no XR session, no microphone.
#   tests/stability/run.sh APP [scenario ...]     APP: a threet-sim on the headset, such as '~/3t/work/next/out/threet-sim'
set -euo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd); app=$1; shift
tar -C "$here/tests" -cf - stand_in_core.py -C stability storm.py | "$here/tools/fsh" 'mkdir -p ~/3t/work/stability/storm && tar -C ~/3t/work/stability/storm -xf -'
"$here/tools/fsh" "cd ~/3t/work/stability/storm && python3 storm.py $app \$PWD/runs $*"
