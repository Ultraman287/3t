#!/bin/bash
# Called by on_headset.sh: the real download from Google (130 MB, twice at most), resumed, damaged, and through the app.
D=$HOME/3t/work/web; R=$D/inst; WEB=$D/src/tools/web.sh; bad=0
ok() { if [ "$1" = 0 ]; then echo "ok    $2"; else echo "FAIL  $2"; bad=1; fi; }
rm -rf "$R"; mkdir -p "$R"; V=$(sed -n 's/^VERSION=//p' "$WEB"); export T3_WEB_DIR=$R
echo "== install"
bash "$WEB" status; [ $? = 3 ]; ok $? "not installed is exit 3"
setsid bash "$WEB" install 2>/dev/null & p=$!
for _ in $(seq 400); do had=$(stat -c %s "$R/$V.part" 2>/dev/null || echo 0); [ "$had" -gt 20000000 ] && break; sleep 0.02; done
kill -TERM -- -$p; wait $p 2>/dev/null; sleep 0.3
had=$(stat -c %s "$R/$V.part" 2>/dev/null || echo 0); [ "$had" -gt 1000000 ] && [ "$had" -lt 130065932 ] && [ ! -e "$R/$V" ]; ok $? "broken off at $((had / 1000000)) MB, nothing installed"
t=$SECONDS; timeout 55 bash "$WEB" install; ok $? "resumed and installed in $((SECONDS - t)) s"
[ -x "$R/$V/chrome-headless-shell" ] && [ -z "$(ls "$R" | grep -E 'part|new')" ]; ok $? "only the finished folder is left"
bash "$WEB" remove >/dev/null
head -c 130065932 /dev/zero > "$D/tmp/bad.zip"
T3_WEB_URL=file://$D/tmp/bad.zip bash "$WEB" install 2>&1 | grep -q "SHA-256"; ok $? "a file of the right size with other bytes is refused"
[ ! -e "$R/$V" ] && [ ! -e "$R/$V.part" ]; ok $? "and not kept"; rm -f "$D/tmp/bad.zip"
timeout -k 3 58 "$D/build/web_test" install || bad=1
rm -rf "$R"; exit $bad
