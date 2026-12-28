#!/bin/bash
# Pictures of every state of the interface, from the simulator on the headset. No XR session, no T3, no core.
#   fixtures/sim/gallery/run.sh [out] [name...]     default ./gallery-out, all scenes of scenes.txt
# Each scene is one line of scenes.txt: name, session, options of gallery.blood, then "|" and extra trace lines ("/" between).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../../.." && pwd)
out=${1:-gallery-out}; shift || true
W='$HOME/3t/work/next/gallery'
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
mkdir -p "$t/app/src/net" "$t/sessions" "$t/tools" "$out"
cp -r "$root"/app/src/{ui,model,targeting,tx,web} "$t/app/src/"
cp "$root"/app/src/net/{wire,parts}.blood "$t/app/src/net/"
find "$t/app" -name '*_tests.blood' -delete
cp "$here/gallery.blood" "$t/app/src/"
cp "$root"/fixtures/protocol/*.jsonl "$here"/*.jsonl "$t/sessions/"
cp -r "$root/shim" "$t/shim"; cp "$root/tools/web.sh" "$t/tools/"; cp "$here/scenes.txt" "$t/"
sed 's/"tx_xr"/"tx_sim"/' "$root/package.blood" > "$t/package.blood"
tar -C "$t" --exclude=build -cf - . | "$root/tools/fsh" "mkdir -p $W && cd $W && rm -rf app sessions out && tar -xf -"
"$root/tools/fsh" <<EOF
set -o pipefail; cd $W; export XDG_CACHE_HOME=\$PWD/cache XDG_STATE_HOME=\$PWD/state TMPDIR=\$PWD/tmp; mkdir -p cache state tmp out
{ nice -n 15 make -s -C shim -j3 build/libtx_sim.a && nice -n 15 taskset -c 0-2 ~/3t/blood/tc/blood build -o gallery ; } 2>&1 | tail -30 || exit 1
one() {
  name=\$1; session=\$2; rest=\$3; options=\${rest%%|*}; trace=\${rest#*|}
  { echo "0 gaze=0,-25"; [ "\$trace" = "\$rest" ] || echo "\$trace" | tr '/' '\n'; echo "3000 shot=\$name"; } > tmp/\$name.trace
  T3_SIM_FAST=1 T3_SIM_GRID=0 T3_SIM_PANELS=0 T3_SIM_SIZE=1600x1100 T3_SIM_OUT=out/\$name.d T3_SIM_TRACE=tmp/\$name.trace \\
    timeout 20 nice -n 15 ./gallery sessions/\$session.jsonl \$options > out/\$name.log 2>&1 || echo "\$name failed"
  mv out/\$name.d/\$name.png out/ 2>/dev/null; rm -rf out/\$name.d; echo "\$name: \$(tail -1 out/\$name.log)"
}
export -f one
want=" $* "
grep -v '^#' scenes.txt | while read -r name session rest; do
  [ -z "\$name" ] && continue; case "\$want" in "  "|*" \$name "*) printf '%s\0%s\0%s\0' "\$name" "\$session" "\$rest" ;; esac
done | xargs -0 -n 3 -P 3 bash -c 'one "\$@"' _
EOF
"$root/tools/fsh" "tar -C $W/out -cf - ." | tar -C "$out" -xf -
echo "pictures in $out"
