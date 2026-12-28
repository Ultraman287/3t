#!/bin/bash
# Makes the files of a release from a build. It uploads nothing.   tools/release.sh VERSION [BUILD] [OUT]
#   BUILD   a folder with threet, hex.sh and core/, as tools/build.sh leaves it. Without one, ~/3t/work/next/out is fetched from
#           the headset, where tools/build.sh made it.
#   OUT     default ./build/release: 3t-VERSION-linux-arm64.tar.xz, install.sh with its hash inside, SHA256SUMS
# Then, by hand: try OUT/install.sh --archive OUT/3t-....tar.xz on a headset, make the tag vVERSION, attach the three files.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
die() { echo "release: $*" >&2; exit 1; }
v=${1:-}; [[ $v =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || { sed -n 2,6p "$0"; exit 2; }
from=${2:-}; out=${3:-$root/build/release}; name=3t-$v-linux-arm64
command -v xz >/dev/null || die "needs xz (on Windows: run it in WSL)"
t=$(mktemp -d); trap 'rm -rf "${t:?}"' EXIT; d=$t/$name; mkdir -p "$d/core" "$d/steam/tools" "$d/steam/assets/steam" "$d/licences"
if [ -z "$from" ]; then
  from=$t/build; mkdir "$from"; "$root/tools/fsh" 'tar -C ~/3t/work/next/out -cf - threet hex.sh core' | tar -C "$from" -xf -
fi
(cd "$from/core" && sha256sum -c --quiet SUMS) || die "the core is not the one that was built"
cmp -s "$from/hex.sh" "$root/tools/hex.sh" || die "the build is from another checkout: its hex.sh differs"
# Bytes 18 and 19 of an ELF file name the machine: 183 is arm64.
for f in threet core/node; do [ "$(od -An -tu2 -j18 -N2 "$from/$f" | tr -d ' ')" = 183 ] || die "$f is not a program for arm64"; done
cp "$from/threet" "$d/"
cp "$from"/core/{node,core.mjs,proxy.mjs,run,NODE_LICENCE,THIRD_PARTY_LICENCES.txt,SUMS} "$d/core/"
cp "$root"/tools/{hex,web,tailscale,install}.sh "$d/"
# As steam.sh gets them from the PC: its pictures and run.sh in the same places.
cp "$root"/tools/{steam,run}.sh "$d/steam/tools/"; cp "$root"/assets/steam/*.png "$d/steam/assets/steam/"
cp "$root/LICENSE" "$root/THIRD_PARTY.md" "$d/"; cp -r "$root"/licences/. "$d/licences/"; echo "$v" > "$d/VERSION"
find "$d" -type d -exec chmod 755 {} +; find "$d" -type f -exec chmod 644 {} +
chmod 755 "$d"/{threet,*.sh,core/node,core/run} "$d"/steam/tools/*.sh
(cd "$d" && find . -type f | LC_ALL=C sort | xargs sha256sum) > "$t/SUMS"; mv "$t/SUMS" "$d/SUMS"
mkdir -p "$out"; f=$out/$name.tar.xz
tar -C "$t" --owner=0 --group=0 --numeric-owner --sort=name --mtime="@$(git -C "$root" log -1 --format=%ct 2>/dev/null || date +%s)" -cf - "$name" | xz -T0 -6 > "$f"
sed "s/^VERSION= BYTES= SHA=\$/VERSION=$v BYTES=$(stat -c %s "$f") SHA=$(sha256sum < "$f" | cut -d' ' -f1)/" "$root/tools/install.sh" > "$out/install.sh"
grep -q "^VERSION=$v BYTES=[0-9]* SHA=[0-9a-f]\{64\}\$" "$out/install.sh" || die "install.sh did not take the hash"
(cd "$out" && sha256sum "$name.tar.xz" install.sh > SHA256SUMS && ls -l "$name.tar.xz" install.sh SHA256SUMS)
