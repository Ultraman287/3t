#!/bin/bash
# Builds on the headset, checks the build, and makes it ~/3t/current only if every check passes.   tools/deploy.sh [--no-xr]
#   1 unit tests   2 the app in the simulator against fixtures/sim/smoke.trace   3 the core and its Node: right by hash, and
#   started by the app, it greets   4 about 8 s on the real headset runtime
# The build holds everything that runs: the app, the core and Node. --no-xr skips step 4, for when someone is using the headset. The microphone is never opened. The last three builds are kept.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd); xr=1; [ "${1:-}" = --no-xr ] && xr=
if [ ! -x "$HOME/3t/blood/tc/blood" ]; then
  rev=$(git -C "$here" rev-parse --short HEAD)$(git -C "$here" diff --quiet HEAD && echo || echo -dirty)
  bash "$here/tools/build.sh" --test
  exec timeout 120 "$here/tools/fsh" "REV=$rev bash ~/3t/work/next/src/tools/deploy.sh ${1:-}"
fi

R=$HOME/3t; W=$R/work/next; T=$(mktemp -d "$W/tmp/check.XXXX"); trap 'rm -rf "$T"' EXIT
bad() { echo "NOT deployed: $*" >&2; exit 1; }
# From "frames N, missed M, app cpu ms p50 A p99 B, ..., C MiB": the limits of SPEC.md.
judge() { # LOG NAME MISSED_ALLOWED
  awk -v name="$2" -v allow="$3" '/^frames [0-9]+, missed/ { f = $2 + 0; m = $4 + 0; for (i = 1; i < NF; i++) { if ($i == "cpu") p99 = $(i + 5) + 0; if ($(i + 1) ~ /^MiB/) mib = $i }
    seen = 1; ok = f > 100 && p99 < 2 && mib < 256 && m <= allow; printf "%s: %d frames, %d missed, p99 %.2f ms, %d MiB: %s\n", name, f, m, p99, mib, ok ? "ok" : "over the limit" }
    END { exit !(seen && ok) }' "$1"
}
THREET_DIR=$T T3_SIM_TRACE=$W/src/fixtures/sim/smoke.trace T3_SIM_OUT=$T/out T3_SIM_SIZE=640x400 T3_SIM_PANELS=0 \
  timeout 40 $W/out/threet-sim --fake --fake-sends --no-mic "words for the check" >"$T/sim.log" 2>&1 || { cat "$T/sim.log"; bad "the simulator run failed"; }
judge "$T/sim.log" simulator 1 || { cat "$T/sim.log"; bad "simulator"; }
grep -q '"text":"words for the check"' "$T/state/fake.json" || bad "the draft was not saved"
(cd $W/out/core && sha256sum -c --quiet SUMS) || bad "the core is not the one that was built"
[ "$(sha256sum < $W/src/build/core/core.mjs)" = "$(sha256sum < $W/out/core/core.mjs)" ] || bad "the core is not the one that was sent"
bash "$here/tools/node.sh" $W/out/core || bad "Node"
printf '0 gaze=0,0\n6000\n' > "$T/core.trace"
THREET_DIR=$T T3_SIM_TRACE=$T/core.trace T3_SIM_OUT=$T/out T3_SIM_SIZE=640x400 T3_SIM_PANELS=0 timeout 40 $W/out/threet-sim --live --no-mic >"$T/core.log" 2>&1 &&
  grep -q '^core ready' "$T/core.log" || { cat "$T/core.log"; bad "the core did not start"; }
echo "core: ok"
if [ -n "$xr" ]; then
  THREET_BIN=$W/out THREET_DIR=$T timeout -k 3 20 bash "$here/tools/run.sh" -f fake --no-mic --seconds 8 >"$T/xr.log" 2>&1 || { cat "$T/xr.log"; bad "the headset run failed"; }
  cat "$T/xr.log"; judge "$T/xr.log" headset 2 || bad "headset"
fi
V=$R/versions/$(date +%Y%m%d-%H%M%S)-${REV:-local}; mkdir -p "$V"
mkdir "$V/core"
cp $W/out/threet $W/out/threet-sim $W/out/hex.sh "$V/"
# Node is large and never written in place, so versions share it by hard link.
(cd $W/out/core && cp core.mjs proxy.mjs run NODE_LICENCE THIRD_PARTY_LICENCES.txt SUMS "$V/core/" && ln node "$V/core/node") && (cd "$V/core" && sha256sum -c --quiet SUMS) || { rm -rf "$V"; bad "the core could not be copied"; }
cp "$here/tools/run.sh" "$R/run.sh.new"; chmod 755 "$R/run.sh.new"
ln -s "$V" "$R/current.new"; mv -T "$R/current.new" "$R/current"; mv "$R/run.sh.new" "$R/run.sh"
ls -d $R/versions/*/ | head -n -3 | while read -r old; do rm -rf "$old"; done
echo "deployed $V"
