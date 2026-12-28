#!/bin/bash
# Attacks on groups, lineage and the way back. No XR session, no microphone, nothing real is sent.
#   tests/nav/run.sh model|ui [blood test options]   reducer; the whole interface frame by frame. On this machine; BLOOD names
#                                                    the compiler, as for tools/test.sh
#   tests/nav/run.sh core                            the core against a pretend T3 (Linux or WSL; `node` of tools/node.sh in PATH)
#   tests/nav/run.sh load APP [scenario ...]         frame times in the simulator with 200 threads in groups and 60 agents.
#                                                    On the headset, or with `tools/sim.sh do`. APP: a threet-sim there
# The repo is never changed: tools/test.sh runs in a copy that has these files too.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd); what=${1:-}; shift || true
case $what in
model) k="NAV " ;;
ui) k="NAVUI " ;;
core) exec node --test "$root/tests/nav/nav_core.test.ts" ;;
load)
  app=${1:?which app}; shift
  tar -C "$root/tests" -cf - stand_in_core.py -C stability storm.py -C ../nav nav_load.py | "$root/tools/fsh" 'mkdir -p ~/3t/work/nav/load && tar -C ~/3t/work/nav/load -xf -'
  exec "$root/tools/fsh" "cd ~/3t/work/nav/load && nice -n 19 python3 nav_load.py $app \$PWD/runs $*" ;;
*) sed -n 2,10p "$0"; exit 2 ;;
esac
w=${THREET_NAV_DIR:-${TMPDIR:-/tmp}/threet-nav}; rm -rf "$w/src"; mkdir -p "$w/src/shim" "$w/src/tools"
cp -r "$root/app" "$root/fixtures" "$w/src/"; cp "$root/shim/core.c" "$root/shim/tx.h" "$w/src/shim/"; cp "$root/tools/test.sh" "$w/src/tools/"
cp "$root/tests/nav/nav_model.blood" "$w/src/app/src/model/"; cp "$root/tests/nav/nav_ui.blood" "$w/src/app/src/ui/"
THREET_TEST_DIR=$w/run "$w/src/tools/test.sh" -k "$k" --show-output "$@"
