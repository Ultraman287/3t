# Another process of the same user takes the browser's control pipe. Called by attack.sh.
D=$HOME/3t/work/web/attack
T3_WEB_LOG=1 "$D/build/attack" wait > "$D/tmp/pipe.log" 2>&1 & p=$!
for _ in $(seq 100); do grep -q ready "$D/tmp/pipe.log" && break; sleep 0.1; done
n=0; for f in /proc/$p/fd/*; do
  case $(readlink "$f") in pipe:*) grep -q '^flags:.*1$' "/proc/$p/fdinfo/${f##*/}" && printf '{"id":1,"method":"Browser.crash"}\0' > "$f" 2>/dev/null && n=$((n + 1));; esac; done
echo "      wrote to $n pipe ends"; sleep 2; grep -aq "strike" "$D/tmp/pipe.log"; [ $? != 0 ] && echo "ok  the control pipe refuses a neighbour" || echo "FAIL  a neighbour sent Browser.crash through $n pipe ends: $(grep -a strike "$D/tmp/pipe.log")"
kill -9 $p; wait $p 2>/dev/null
