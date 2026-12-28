#!/bin/sh
# check.sh [blood arguments]    copies model and net to the headset's work/net and runs `blood test` (or the given command) there
set -e
cd "$(dirname "$0")/../.."
W='$HOME/3t/work/net'
tar -cf - -C fixtures/t3 package.blood -C ../../app/src model/types.blood net |
  tools/fsh "mkdir -p $W/pkg $W/home $W/tmp && cd $W/pkg && rm -rf model net && tar -xf -"
tools/fsh "B=\$HOME/3t/blood/tc/blood && cd $W/pkg && export HOME=$W/home XDG_CACHE_HOME=$W/home/.cache XDG_STATE_HOME=$W/home/.state TMPDIR=$W/tmp && \$B ${*:-test} 2>&1"
