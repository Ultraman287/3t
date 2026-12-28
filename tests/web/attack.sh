#!/bin/bash
# tests/web/attack.sh [reach history spoof reload cpu memory floods sizes orphans archive pipe race bwrap]    Hostile pages and processes, on the headset.
# In the simulator, in ~/3t/work/web/attack. The test program runs in a scope of its own that may use 5 GB; the browser has another.
# Exit 0 when nothing got through.
if [ "${1:-}" != --there ]; then
  here=$(cd "$(dirname "$0")/../.." && pwd); [ $# -gt 0 ] || set -- reach history spoof reload cpu memory floods sizes orphans archive pipe race bwrap
  tar -C "$here" --exclude=shim/build -cf - shim tools/web.sh tests/web fixtures/web build/core/proxy.mjs | "$here/tools/fsh" 'mkdir -p ~/3t/work/web/attack/src && tar -C ~/3t/work/web/attack/src -xf -' || exit 1
  exec "$here/tools/fsh" "XDG_RUNTIME_DIR=/run/user/1000 systemd-run --user --scope -q -p MemoryMax=5G -p MemorySwapMax=0 nice -n 19 flock -w 300 \$HOME/3t/work/build.lock bash ~/3t/work/web/attack/src/tests/web/attack.sh --there $*"
fi
shift
D=$HOME/3t/work/web/attack; cd "$D" || exit 1; mkdir -p out tmp build/shared root
export TMPDIR=$D/tmp FIXTURES=$D/src/fixtures/web T3_SIM_OUT=$D/out T3_SIM_FAST=0 T3_SIM_TRACE=$D/trace.txt T3_SIM_PANELS=0 T3_WEB_DIR=$D/root T3_WEB_IDLE_S=30 T3_WEB_LOG=2 T3_WEB_PROXY=$D/src/build/core
[ -e "$T3_WEB_PROXY/node" ] || ln -s "$HOME/3t/current/core/node" "$T3_WEB_PROXY/node"
V=$(sed -n 's/^VERSION=//p' src/tools/web.sh); [ -e "root/$V" ] || ln -s "$HOME/3t/work/html/arm64/chrome-headless-shell-linux-arm64" "root/$V"
printf '0 gaze=0,0\n600000 note=end\n' > trace.txt
cd src/shim && make -s O="$D/build" "$D/build/libtx_sim.a" && gcc -O2 -std=gnu11 -g -I. -Wl,--wrap=tx_pixels_begin,--wrap=tx_pixels_end -o "$D/build/attack" ../tests/web/attack.c "$D/build/libtx_sim.a" $(pkg-config --cflags --libs pangocairo libpipewire-0.3) -lm -lpthread || exit 1
S=/sys/fs/cgroup/user.slice/user-$UID.slice/user@$UID.service/app.slice
mine() { cat "$S"/t3web-${1:-$p}-*/cgroup.procs 2>/dev/null | wc -l; }   # processes in the scopes of test program $p
main() {
for part in "$@"; do echo "== $part"; case $part in
  orphans) for how in wait paused early early early early; do
      T3_WEB_LOG=0 "$D/build/attack" $how > "$D/tmp/o.log" 2>&1 & p=$!
      for _ in $(seq 100); do grep -q ready "$D/tmp/o.log" && break; sleep 0.1; done
      [ $how = early ] && sleep "0.0$((RANDOM % 9))"
      a=$(mine); kill -9 $p; wait $p 2>/dev/null; sleep 0.7; b=$(mine); echo "$([ "$b" = 0 ] && echo ok || echo FAIL)  kill -9 while $how: $a processes, then $b"
    done ;;
  archive) bash "$D/src/tests/web/attack_archive.sh" ;;
  race)  # killed at every moment of the start
    one() {
      T3_WEB_LOG=0 "$D/build/attack" early > "$D/tmp/r$1.log" 2>&1 & p=$!; echo $p
      until grep -q ready "$D/tmp/r$1.log" || ! kill -0 $p 2>/dev/null; do sleep 0.005; done
      sleep "0.$(printf %03d $(($1 * 2)))"; [ -z "$(mine)" ] || [ "$(mine)" = 0 ] || echo met >> "$D/tmp/met"; kill -9 $p; wait $p 2>/dev/null
    }
    : > "$D/tmp/met"; : > "$D/tmp/pids"
    for i in $(seq 0 4 76); do for j in 0 1 2 3; do one $((i + j)) >> "$D/tmp/pids" 2>/dev/null & done; wait $(jobs -p | tail -4); done; all=$(cat "$D/tmp/pids"); p=$(tail -1 "$D/tmp/pids")
    echo "      $(wc -l < "$D/tmp/met") of 80 had started processes"; sleep 1; b=0; for p in $all; do b=$((b + $(mine $p))); done; echo "      80 times kill -9 within 160 ms of the start: $b processes left"
    # An owner that is gone, with a program that would run on: the next start has to end it.
    systemd-run --user --scope -q --collect --slice=app.slice --unit=t3web-$p-1-1.scope sleep 40 & sleep 0.5; [ "$(mine $p)" = 1 ] || echo "FAIL  no planted orphan"
    T3_WEB_LOG=0 timeout 20 "$D/build/attack" history > /dev/null 2>&1; b=0; for p in $all; do b=$((b + $(mine $p))); done
    echo "$([ "$b" = 0 ] && echo ok || echo FAIL)  after the next start of the app: $b" ;;
  pipe) bash "$D/src/tests/web/attack_pipe.sh" ;;
  *) if [ $part = reach ]; then (exec python3 -c '
import socket,select
t=socket.create_server(("127.0.0.1",18999)); u=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); u.bind(("127.0.0.1",18999))
while 1:
  for s in select.select([t,u],[],[])[0]: print("FAIL  CONTACT FROM THE PAGE", s.accept()[0].recv(80) if s is t else s.recvfrom(80), flush=True)') & w=$!; fi
    timeout -k 3 58 "$D/build/attack" "$part" > "$D/tmp/$part.out" 2> "$D/tmp/$part.err"; r=$?
    [ -z "${w:-}" ] || { kill "$w"; w=; }
    grep -aoE 'ATK [^"\\]*' "$D/tmp/$part.err" | awk '!s[$0]++' | head -70; grep -aE 'strike|flood|stuck|bad picture|starting again' "$D/tmp/$part.err" | grep -av '< {' | head; cat "$D/tmp/$part.out"; [ $r = 0 ] || echo "FAIL  exit $r"
    grep -aoE "ATK [^\"]*" "$D/tmp/$part.err" | grep -aE "REACHED|name='[^']|policy .* true" | sort -u | sed 's/^/FAIL  /' ;;
esac; done; }
main "$@" 2>&1 | tee "$D/tmp/all"; ! grep -aq FAIL "$D/tmp/all"
