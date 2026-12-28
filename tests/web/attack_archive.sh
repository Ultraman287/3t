#!/bin/bash
# The download step of tools/web.sh against bad archives and a bad neighbour. Called by attack.sh; no network.
D=$HOME/3t/work/web/attack/archive; S=$HOME/3t/work/web/attack/src/tools/web.sh; rm -rf "$D"; mkdir -p "$D"; cd "$D" || exit 1
P=chrome-headless-shell-linux-arm64
say() { echo "$([ "$1" = 0 ] && echo ok || echo FAIL)  $2"; }
# A copy of the script that trusts our archive: what happens if the pinned file itself were bad.
trusting() {
  local t; t=$(mktemp -d "$D/t.XXXX"); bsdtar -xf "$1" -C "$t" 2>/dev/null; t=$(cd "$t/$P" && export LC_ALL=C && find . ! -type d -print0 | sort -z | xargs -0 sha256sum 2>/dev/null | sha256sum | cut -c1-64); rm -rf "$D"/t.*
  sed "s/^SHA=.*/SHA=$(sha256sum "$1" | cut -d' ' -f1)/; s/^BYTES=.*/BYTES=$(stat -c %s "$1")/; s/^TREE=.*/TREE=$t/" "$S" > "$2"
}
python3 - "$P" <<'PY'
import sys, zipfile
P = sys.argv[1]
def link(z, name, to):
    i = zipfile.ZipInfo(name); i.create_system = 3; i.external_attr = 0o120777 << 16; z.writestr(i, to)
def exe(z):
    i = zipfile.ZipInfo(P + "/chrome-headless-shell"); i.create_system = 3; i.external_attr = 0o104755 << 16; z.writestr(i, open("/usr/bin/true", "rb").read())
with zipfile.ZipFile("dots.zip", "w") as z: exe(z); z.writestr("../../escaped-dots", "x"); z.writestr("/tmp/t3-escaped-abs", "x")
with zipfile.ZipFile("link.zip", "w") as z: exe(z); link(z, P + "/out", "../../.."); z.writestr(P + "/out/escaped-link", "x")
with zipfile.ZipFile("good.zip", "w") as z: exe(z)
with zipfile.ZipFile("other.zip", "w") as z: exe(z); z.writestr(P + "/planted", "x")
PY
for k in dots link; do
  trusting $k.zip $k.sh; mkdir -p r-$k; T3_WEB_DIR=$D/r-$k T3_WEB_URL=file://$D/$k.zip bash $k.sh install 2>&1 | tail -2 | cut -c1-160
  found=$(find "$D" /tmp -maxdepth 4 \( -name 'escaped-*' -o -name 't3-escaped-abs' \) 2>/dev/null | tr '\n' ' '); [ -z "$found" ]; say $? "archive with $k: outside files: ${found:-none}; left: $(ls r-$k | tr '\n' ' ')"
done
# The real check, with bytes that do not match.
mkdir -p r-bad; T3_WEB_DIR=$D/r-bad T3_WEB_URL=file://$D/good.zip bash "$S" install 2>&1 | tail -1; [ ! -e r-bad/159* ]; say $? "wrong bytes are refused; left: $(ls r-bad | tr '\n' ' ')"
# A planted .part that is a link: curl resumes into its target.
echo -n "precious" > precious; mkdir -p r-part; trusting good.zip good.sh; V=$(sed -n 's/^VERSION=//p' good.sh); ln -s "$D/precious" "r-part/$V.part"
T3_WEB_DIR=$D/r-part T3_WEB_URL=file://$D/good.zip bash good.sh install 2>&1 | tail -1 | cut -c1-160; [ "$(stat -c %s precious)" = 8 ]; say $? "a planted .part link does not write to its target"
# Swapped between the check and unpacking.
mkdir -p r-swap bin; sed 's|^  local new; new=|  cp "'"$D"'/other.zip" "$PART"; local new; new=|' good.sh > swap.sh
T3_WEB_DIR=$D/r-swap T3_WEB_URL=file://$D/good.zip bash swap.sh install >/dev/null 2>&1; [ ! -e "r-swap/$V/chrome-headless-shell" ]; say $? "a .part swapped after its check is not installed"
# Swapped after installing: is it ever checked again?
mkdir -p r-after; T3_WEB_DIR=$D/r-after T3_WEB_URL=file://$D/good.zip bash good.sh install >/dev/null 2>&1; echo '#!/bin/sh' > "r-after/$V/chrome-headless-shell"
T3_WEB_DIR=$D/r-after bash good.sh status > st 2>&1; [ $? != 0 ]; say $? "a browser changed after installing is noticed by status"
T3_WEB_DIR=$D/r-after bash good.sh verify 2>/dev/null; [ $? != 0 ] && [ ! -e "r-after/$V" ]; say $? "and removed by verify, which the app runs"
# kill -9 in the middle of unpacking, then again.
mkdir -p r-kill/new.abc/x; T3_WEB_DIR=$D/r-kill T3_WEB_URL=file://$D/good.zip bash good.sh install >/dev/null 2>&1; [ ! -e r-kill/new.abc ] && [ -x "r-kill/$V/chrome-headless-shell" ]; say $? "leftovers of an interrupted unpack are removed; left: $(ls r-kill | tr '\n' ' ')"
