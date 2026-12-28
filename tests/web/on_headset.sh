#!/bin/bash
# Called by run.sh, on the headset.
D=$HOME/3t/work/web; cd "$D" || exit 1
mkdir -p out tmp build/shared root; export TMPDIR=$D/tmp FIXTURES=$D/src/fixtures/web T3_SIM_OUT=$D/out T3_SIM_FAST=0 T3_SIM_TRACE=$D/trace.txt T3_SIM_PANELS=0
export T3_WEB_DIR=$D/root T3_WEB_IDLE_S=3 T3_WEB_PROXY=$D/src/build/core
[ -e "$T3_WEB_PROXY/node" ] || ln -s "$HOME/3t/current/core/node" "$T3_WEB_PROXY/node"
[ -z "${DBG:-}" ] || export T3_WEB_LOG=2
[ -z "${CORES:-}" ] || export T3_WEB_CORES=$CORES
V=$(sed -n 's/^VERSION=//p' src/tools/web.sh); [ -e "root/$V" ] || ln -s "$HOME/3t/work/html/arm64/chrome-headless-shell-linux-arm64" "root/$V"
printf '0 gaze=0,0\n600000 note=end\n' > trace.txt
N="nice -n 5"; fails=0; F="-std=gnu11 -g -Wall -Wextra -Wno-missing-field-initializers -I$D/src/shim"; L="$(pkg-config --cflags --libs pangocairo) -lm -lpthread"
make -s -C src/shim O="$D/build" "$D/build/libtx_sim.a" || exit 1
cd src/shim    # web.c includes ../tools/web.sh
gcc -O2 $F -Wl,--wrap=tx_pixels_begin,--wrap=tx_pixels_end,--wrap=raster_pixels_top,--wrap=tx_panel_window -o "$D/build/web_test" ../tests/web/web_test.c "$D/build/libtx_sim.a" $L $(pkg-config --libs libpipewire-0.3) || exit 1
t() { echo "== $1"; shift; timeout -k 3 58 "$@"; local r=$?; [ $r = 0 ] || { echo "exit $r"; fails=$((fails + 1)); }; }
for part in $PARTS; do case $part in
  unit) gcc -O1 -fsanitize=address,undefined $F -Wno-unused-function -o "$D/build/unit" ../tests/web/unit.c $L && t unit "$D/build/unit" ;;
  pixels) for s in address,undefined thread; do gcc -O1 -fsanitize=$s $F -o "$D/build/pixels" ../tests/web/pixels.c raster.c $L && t "pixels, $s" env TSAN_OPTIONS=suppressions=$D/src/tests/web/tsan.txt "$D/build/pixels"; done ;;
  orphan) echo "== orphan"
    "$D/build/web_test" orphan > "$D/tmp/orphan.log" 2>&1 & p=$!
    for _ in $(seq 100); do grep -q ready "$D/tmp/orphan.log" && break; sleep 0.1; done
    before=$(pgrep -c -f "^/app/chrome-headless-shell"); kill -9 $p; wait $p 2>/dev/null; sleep 0.5; after=$(pgrep -c -f "^/app/chrome-headless-shell")
    echo "$before browser processes before kill -9, $after after"; [ "$before" -gt 2 ] && [ "$after" = 0 ] || { echo FAIL; fails=$((fails + 1)); } ;;
  image) gcc -O2 $F -o "$D/build/image_test" ../tests/web/image_test.c "$D/build/libtx_sim.a" $L $(pkg-config --libs libpipewire-0.3) && t image bash ../tests/web/image.sh "$D/build/image_test" "$D/tmp/pictures" ;;
  install) bash ../tests/web/install.sh || fails=$((fails + 1)) ;;
  blood) bash ../tests/web/blood.sh || fails=$((fails + 1)) ;;
  anim) t anim env T3_WEB_IDLE_S=30 "$D/build/web_test" anim ;;
  *) t "$part" "$D/build/web_test" "$part" ;;
esac; done
echo; [ $fails = 0 ] && echo "ALL PASSED" || echo "$fails PARTS FAILED"; exit $fails
