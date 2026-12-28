#!/bin/bash
# Stands in for `tools/hex.sh serve`. FAKE_DIR says where; a file named broken there makes every start fail.
D=${FAKE_DIR:?}; echo "engine $1" >> "$D/log"
[ "$1" = serve ] || { [ ! -e "$D/pid" ] || kill "$(cat "$D/pid")" 2>/dev/null; exit; }
[ ! -e "$D/broken" ] || exit 1
[ ! -e "$D/absent" ] || { echo "missing engine"; exit 1; }
python3 "$(dirname "$0")/fake_hex.py" "$D" </dev/null >/dev/null 2>&1 & p=$!
echo $p > "$D/pid"; sleep 0.1; echo running
while :; do
  IFS= read -r -t 0.1 _; r=$?
  [ $r = 0 ] || [ $r -gt 128 ] || break
  [ -e /proc/$p ] || break
done
kill $p 2>/dev/null; echo "engine left" >> "$D/log"
