#!/bin/bash
# Called by load.sh, on the headset.
D=$HOME/3t/work/web/load; mkdir -p "$D"/{build,root}; cd "$D/src/shim" || exit 1
V=$(sed -n 's/^VERSION=//p' ../tools/web.sh); [ -e "$D/root/$V" ] || ln -s "$HOME/3t/work/html/arm64/chrome-headless-shell-linux-arm64" "$D/root/$V"
export FIXTURES=$D/src/fixtures/web T3_SIM_FAST=0 T3_SIM_TRACE=$D/trace.txt T3_SIM_PANELS=0 T3_WEB_DIR=$D/root T3_WEB_IDLE_S=30 T3_WEB_LOG=${LOG:-0} T3_WEB_PROXY=$D/src/build/core AT MINUTES
[ -e "$T3_WEB_PROXY/node" ] || ln -s "$HOME/3t/current/core/node" "$T3_WEB_PROXY/node"
export TSAN_OPTIONS="suppressions=$D/src/tests/web/tsan.txt" ASAN_OPTIONS=detect_leaks=1
[ -e "$D/trace.txt" ] || printf '0 gaze=0,0\n6000000 note=end\n' > "$D/trace.txt"
F="-std=gnu11 -D_GNU_SOURCE= -g -w -I. $(pkg-config --cflags pangocairo libpipewire-0.3)"; L="$(pkg-config --libs pangocairo cairo libpipewire-0.3) -lm -lpthread"
SRC="../tests/web/load_test.c web.c raster.c sim.c $(ls mic.c 2>/dev/null)"; fails=0
exe() {  # built once for each state of the sources
  local h; h=$(cat ../tests/web/{load_test,web_test}.c ./*.c ./*.h | md5sum | cut -c1-12); E=$D/build/$1-$h
  [ -x "$E" ] && return
  case $1 in plain) gcc -O2 $F -Wl,--wrap=tx_pixels_begin,--wrap=tx_pixels_end -o "$E" $SRC $L ;;
    asan) gcc -O1 -fsanitize=address,undefined -DNOWRAP $F -o "$E" $SRC $L ;; tsan) gcc -O1 -fsanitize=thread -DNOWRAP $F -o "$E" $SRC $L ;; esac
}
for part in $PARTS; do
  kind=plain; case $part in asan:*|tsan:*) kind=${part%%:*} ;; esac
  exe $kind || exit 1
  # The way out is made by a process that shares our memory, which TSan cannot follow: these runs have none.
  proxy=$T3_WEB_PROXY; [ $kind != tsan ] || proxy=/none
  out=$D/out-${part/:/-}; mkdir -p "$out"; echo "== $part"
  T3_WEB_PROXY=$proxy T3_SIM_OUT=$out timeout -k 3 "$(awk "BEGIN{m=$MINUTES*60+12; print (\"$part\"==\"long\" && m>58)?m:58}")" "$E" "${part#*:}" > "$out/log" 2>&1; r=$?
  grep -v 'event 1 ' "$out/log" | head -${LINES_MAX:-60}; [ $r = 0 ] || { echo "exit $r"; fails=$((fails + 1)); }
done
[ $fails = 0 ] && echo "ALL PASSED" || echo "$fails PARTS FAILED"; exit $fails
