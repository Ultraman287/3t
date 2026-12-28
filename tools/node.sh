#!/bin/bash
# Installs the one Node that this project builds and runs with, checked by hash.   tools/node.sh DIR
# Puts DIR/node and DIR/NODE_LICENCE. Does nothing when the right one is there. Linux, arm64 or x64. No root needed.
# To move to another Node: change VERSION and all four hashes (nodejs.org/dist/vVERSION/SHASUMS256.txt; the program's own by sha256sum).
set -euo pipefail
VERSION=24.12.0
case $(uname -m) in
  aarch64) arch=arm64; archive=a06d42807fb500f7459e5f3fa6cb431447352826ee6f07e14adfeec58a1b3210; program=1d85dcfd413b46869a6b34072bdb91e429df128bf8c3381d2dbd57b0f29da225 ;;
  x86_64) arch=x64; archive=bdebee276e58d0ef5448f3d5ac12c67daa963dd5e0a9bb621a53d1cefbc852fd; program=16143bdaa79716e871d3d9b2f50ce680bca293eba7f0c3fc1d004ed2258fc839 ;;
  *) echo "node.sh: no Node for $(uname -m)" >&2; exit 1 ;;
esac
dir=${1:?usage: tools/node.sh DIR}; mkdir -p "$dir"
is_right() { echo "$program  $1" | sha256sum -c --quiet >/dev/null 2>&1; }
is_right "$dir/node" && [ -s "$dir/NODE_LICENCE" ] && exit 0
t=$(mktemp -d "$dir/.node.XXXX"); trap 'rm -rf "$t"' EXIT
name=node-v$VERSION-linux-$arch
curl -fsSL --retry 3 -m 240 -o "$t/a.tar.xz" "https://nodejs.org/dist/v$VERSION/$name.tar.xz"
echo "$archive  $t/a.tar.xz" | sha256sum -c --quiet
tar -xJf "$t/a.tar.xz" -C "$t" --strip-components=1 "$name/bin/node" "$name/LICENSE"
is_right "$t/bin/node" || { echo "node.sh: the program has the wrong hash" >&2; exit 1; }
# By rename: a program that runs from here keeps its own file.
mv "$t/LICENSE" "$dir/NODE_LICENCE"; mv "$t/bin/node" "$dir/node"
echo "Node $VERSION installed in $dir"
