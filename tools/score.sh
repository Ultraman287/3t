#!/bin/bash
# Gaze targeting: build on the headset, run the unit tests, score. No headset wear needed.
#   tools/score.sh                 tests + held-out synthetic score + fixtures/gaze   (under a minute)
#   tools/score.sh trace FILE...   replay recorded traces instead of the synthetic eye
#   tools/score.sh tune            hill climb on the training seeds, print the best Config
#   tools/score.sh dev             score on the training seeds, for work on the logic
#   tools/score.sh fixtures        rewrite fixtures/gaze/synthetic-*.trace
#   tools/score.sh test            unit tests only
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd); mode=${1:-score}; shift || true
W='~/3t/work/targeting'
stage=$(mktemp -d); trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/src" "$stage/traces"
cp "$root"/app/src/targeting/*.blood "$root"/tools/score*.blood "$stage/src/"
echo 'Package { name: "score", entry: "score.main" }' > "$stage/package.blood"
if [ "$mode" = trace ]; then cp "$@" "$stage/traces/"; else cp "$root"/fixtures/gaze/*.trace "$stage/traces/" 2>/dev/null || true; fi
# timeout: a link that drops mid-run would otherwise hang.
fsh() { timeout 75 "$root/tools/fsh" "$@"; }
# The link drops for seconds at a time; sending is safe to repeat.
for i in 1 2 3 4; do
  tar -C "$stage" -cf - . | fsh "mkdir -p $W/pkg && cd $W/pkg && rm -rf src traces && tar xf -" && break
  [ $i = 4 ] && { echo "headset not reachable" >&2; exit 1; }; sleep 3
done
fsh <<EOS
cd $W/pkg; mkdir -p ../home ../tmp ../cache ../state
B=~/3t/blood/tc/blood; export HOME=\$(cd ../home; pwd) TMPDIR=\$(cd ../tmp; pwd) XDG_CACHE_HOME=\$(cd ../cache; pwd) XDG_STATE_HOME=\$(cd ../state; pwd)
if [ $mode = test ] || [ $mode = score ]; then \$B test 2>&1 | tail -40; [ \${PIPESTATUS[0]} = 0 ] || exit 1; fi
[ $mode = test ] && exit 0
\$B build -o score 2>&1 | tail -40; [ \${PIPESTATUS[0]} = 0 ] || exit 1
timeout 58 ./score $mode traces/*.trace
EOS
if [ "$mode" = fixtures ]; then fsh "cd $W/pkg && tar cf - synthetic-*.trace" | tar -C "$root/fixtures/gaze" -xf -; ls -l "$root/fixtures/gaze"; fi
