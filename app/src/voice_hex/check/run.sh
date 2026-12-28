#!/bin/bash
# run.sh                      builds the driver and runs the failure tests against a fake Hex (about 15 s)
# run.sh whole|live WAV...    the same driver against the real Hex; "live" sends each WAV in real time
# BLOOD = the compiler, WORK = build folder, ENGINE = the installed hex.sh (it has to be executable). No microphone is used: speech comes from files only.
set -e
H=$(cd "$(dirname "$0")" && pwd); BLOOD=${BLOOD:-$HOME/3t/blood/tc/blood}; WORK=${WORK:-$HOME/3t/work/hex/check}
mkdir -p "$WORK"/{src/voice_hex,src/speech,tmp,cache,state}
cp "$H"/../*.blood "$WORK/src/voice_hex/"; cp "$H"/../../speech/*.blood "$WORK/src/speech/"; cp "$H/drive.blood.in" "$WORK/src/drive.blood"
echo 'Package { name: "hexcheck", src: "src", entry: "threet.hexcheck.main" }' > "$WORK/package.blood"
(cd "$WORK" && XDG_CACHE_HOME=$WORK/cache XDG_STATE_HOME=$WORK/state TMPDIR=$WORK/tmp "$BLOOD" build --dev -o drive)
D=$(mktemp -d "${XDG_RUNTIME_DIR:-/tmp}/hexcheck.XXXXXX"); trap 'FAKE_DIR=$D bash "$H/fake_engine.sh" stop >/dev/null || true; rm -rf "$D"' EXIT
if [ $# -gt 0 ]; then m=$1; shift; "$WORK/drive" "$m" "$HOME" "${ENGINE:-$H/../../../../tools/hex.sh}" "$D" "$@"; exit; fi
printf '#!/bin/bash\nFAKE_DIR=%q exec bash %q "$@"\n' "$D" "$H/fake_engine.sh" > "$D/engine"; chmod +x "$D/engine"
r=0; "$WORK/drive" fake "$D" "$D/engine" || r=1
grep BAD "$D/log" && r=1
echo "engine: $(grep -c 'engine serve' "$D/log") starts, $(grep -c 'engine left' "$D/log") ends"; kill -0 "$(cat "$D/pid")" 2>/dev/null && { echo "FAIL the fake engine still runs"; r=1; }
exit $r
