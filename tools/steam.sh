#!/bin/bash
# Puts the app into the Steam library of the headset, with its pictures.   From the PC: tools/steam.sh [--act all | words for run.sh live]
#   tools/steam.sh --demo --only PROJECT [--act all]     a second entry, "3T Demo", that shows one project and nothing else
# Steam starts `run.sh library`, which reads the words from ~/3t/options. Without any it can only read. Run it again to change them.
# To take it out: remove it in Steam, like any other game that is not from Steam.
set -euo pipefail
# On the PC tools/fsh lies beside it. On the headset it comes alone, sent from the PC or in a release.
if [ ! -x "$HOME/3t/blood/tc/blood" ] && [ -e "$(dirname "$0")/fsh" ]; then
  here=$(cd "$(dirname "$0")/.." && pwd)
  tar -C "$here" -cf - tools/steam.sh tools/run.sh assets/steam | "$here/tools/fsh" "mkdir -p ~/3t/steam && tar -C ~/3t/steam -xf - && bash ~/3t/steam/tools/steam.sh $(printf '%q ' "$@")"
  exit
fi
R=$HOME/3t; art=$R/steam/assets/steam; name="3T" file=3t demo=
[ "${1:-}" = --demo ] && { shift; name="3T Demo" file=3t-demo demo=demo; }
cp "$R/steam/tools/run.sh" "$R/run.sh.new"; chmod 755 "$R/run.sh.new"; mv "$R/run.sh.new" "$R/run.sh"
echo "$*" >"$R/options${demo:+.demo}"
desk=$HOME/.local/share/applications/$file.desktop; mkdir -p "${desk%/*}"
printf '%s\n' '[Desktop Entry]' Type=Application "Name=$name" 'Comment=T3 Code in the headset. Unofficial.' "Exec=$R/run.sh library${demo:+ demo}" "Path=$R" "Icon=$art/icon.png" Terminal=false 'Categories=Development;' >"$desk"
find_id() { python3 - "$name" <<'P'
import glob, os, sys
for f in glob.glob(os.path.expanduser("~/.local/share/Steam/userdata/*/config/shortcuts.vdf")):
    for part in open(f, "rb").read().split(b"\x02appid\0")[1:]:
        if b"\1AppName\0" + sys.argv[1].encode() + b"\0" in part: print(int.from_bytes(part[:4], "little"), os.path.dirname(f))
P
}
if [ -z "$(find_id)" ]; then
  export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)} DISPLAY=${DISPLAY:-:0}
  timeout 20 steamos-add-to-steam "$desk" >/dev/null 2>&1 || true
  for i in $(seq 20); do [ -n "$(find_id)" ] && break; sleep 0.5; done
fi
find_id | while read -r id dir; do
  mkdir -p "$dir/grid"
  for p in capsule: portrait:p hero:_hero logo:_logo; do cp "$art/${p%%:*}.png" "$dir/grid/$id${p#*:}.png"; done
  echo "in the library as \"$name\" ($id)"
done
[ -n "$(find_id)" ] || { echo "Steam did not take it" >&2; exit 1; }
