#!/bin/bash
# Tries to break the core, and the app with it, on the headset without an XR session. Needs a tools/build.sh and one tests/whole/run.sh
# before it (they install the app, the core, Node and a T3 server). Works in ~/3t/work/core/hostile only.
#   tests/hostile/run.sh unit|live|soak [name of one test]      soak runs detached: MINUTES=10; read it with  run.sh soak-log
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd); what=${1:-unit}; name=${2:-}; at='$HOME/3t/work/core/hostile'
[ "$what" = soak-log ] && exec "$root/tools/fsh" "cat $at/soak.log"
"$root/tools/fsh" "mkdir -p $at/src-$what && cd $at/src-$what && rm -rf tests core && tar -xf -" < <(tar -C "$root" -cf - tests core)
"$root/tools/fsh" <<EOF
set -euo pipefail
H=$at; N=\$HOME/3t/work/next/out; S=\$(ls -d \$HOME/3t/work/core/server/versions/*/ | tail -1)
mkdir -p \$H/tmp-$what \$H/pictures; cd \$H/src-$what/tests/hostile
export APP=\$N/threet-sim CORE=\$N/core/core.mjs T3_SERVER=\${S}t3 TMPDIR=\$H/tmp-$what PICTURES=\$H/pictures MINUTES=${MINUTES:-10}
low="nice -n 15 taskset -c 0-2 \$N/core/node"
if [ $what = soak ]; then setsid nohup \$low soak.ts > \$H/soak.log 2>&1 < /dev/null & echo started; exit; fi
timeout ${LIMIT:-170} \$low --test --test-concurrency=1 --test-reporter=spec ${name:+--test-name-pattern $(printf %q "$name")} $what.test.ts
EOF
