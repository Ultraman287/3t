#!/bin/bash
# Builds and tests the core, the Node program that talks to T3.   tools/core.sh fetch|build|check|test|live|all
#
#   fetch   gets T3 at the pinned commit and installs its packages (once; needs git, network and about 3 GB)
#   build   bundles core/src with T3's client-runtime into build/core/core.mjs, with the licences of all that is in it
#   check   type checks the core against T3's own types
#   test    unit tests, without network or T3 server
#   live    tests against isolated T3 servers, see core/README.md
#
# T3 is not copied into this repository. It lies in $THREET_CACHE (default ~/.cache/3t) and is only read.
# To move to another T3: change T3_COMMIT, run "all" and "live", read T3's changes to packages/client-runtime.
set -euo pipefail
T3_REPO=https://github.com/pingdotgg/t3code
T3_COMMIT=75f4e27f75b63da02ec08a8d71ad628a17476cc0
PNPM=12.26.0
ESBUILD=0.28.2

here=$(cd "$(dirname "$0")/.." && pwd)
cache=${THREET_CACHE:-$HOME/.cache/3t}
t3=${THREET_T3:-$cache/t3-$T3_COMMIT}
out=${THREET_OUT:-$here/build/core}
work=$cache/work
esbuild=$cache/tools/node_modules/.bin/esbuild
die() { echo "core.sh: $*" >&2; exit 1; }
command -v node >/dev/null && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ] || die "needs Node 24 or later in PATH"

fetch() {
  mkdir -p "$cache/tools"
  [ -x "$esbuild" ] || npm install --silent --no-audit --no-fund --prefix "$cache/tools" "esbuild@$ESBUILD" "pnpm@$PNPM"
  [ -e "$t3/.fetched" ] && return
  # Only the pinned commit, by its hash: a moved tag or branch cannot change what is built.
  git init -q "$t3"
  git -C "$t3" fetch -q --depth 1 "$T3_REPO" "$T3_COMMIT"
  git -C "$t3" checkout -q FETCH_HEAD
  [ "$(git -C "$t3" rev-parse HEAD)" = "$T3_COMMIT" ] || die "got another commit"
  (cd "$t3" && "$cache/tools/node_modules/.bin/pnpm" install --frozen-lockfile --filter "@t3tools/client-runtime..." --filter "@t3tools/monorepo")
  touch "$t3/.fetched"
}

# A folder outside the repository that holds the core's sources and T3's packages side by side, so that imports resolve as they do inside T3.
workspace() {
  [ -d "$t3/packages/client-runtime/node_modules" ] || die "run: tools/core.sh fetch"
  mkdir -p "$work/node_modules/@t3tools"
  # Copied, not linked: a link leads back to the repository, where there are no packages.
  rm -rf "$work/core" "$work/fixtures"; mkdir "$work/core"
  cp -R "$here/core/src" "$here/core/test" "$work/core/"; cp -R "$here/fixtures" "$work/fixtures"
  local from=$t3/packages/client-runtime/node_modules p
  for p in "$from"/* "$from"/@t3tools/*; do
    case $p in */@t3tools) ;; */@t3tools/*) ln -sfn "$(readlink -f "$p")" "$work/node_modules/@t3tools/${p##*/}" ;; *) ln -sfn "$(readlink -f "$p")" "$work/node_modules/${p##*/}" ;; esac
  done
  ln -sfn "$t3/packages/client-runtime" "$work/node_modules/@t3tools/client-runtime"
  echo '{"type":"module"}' > "$work/package.json"
}

bundle() { # bundle ENTRY OUTFILE [options]
  local entry=$1 file=$2; shift 2
  (cd "$work" && "$esbuild" "$entry" --bundle --platform=node --format=esm --target=node24 --outfile="$file" \
    --log-level=warning --keep-names --define:T3_COMMIT="\"$T3_COMMIT\"" --define:CORE_VERSION="\"$(node -p "require('$here/core/package.json').version")\"" \
    --banner:js='import{createRequire as _cr}from"node:module";const require=_cr(import.meta.url);' "$@")
}

build() {
  workspace; mkdir -p "$out"
  bundle core/src/main.ts "$out/core.mjs" --minify-syntax --minify-whitespace --metafile="$work/meta.json"
  # The way out for web pages, a program of its own: see core/src/proxy.ts.
  bundle core/src/proxy-main.ts "$out/proxy.mjs"
  node "$here/core/licences.mjs" "$work/meta.json" "$work" "$t3" "$T3_COMMIT" > "$out/THIRD_PARTY_LICENCES.txt"
  ls -l "$out"
}
check() {
  workspace
  cat > "$work/tsconfig.json" <<J
{ "extends": "$t3/tsconfig.base.json", "include": ["core/src", "core/test"], "compilerOptions": { "types": ["node"], "typeRoots": ["$t3/node_modules/@types"], "noUnusedLocals": true } }
J
  (cd "$work" && "$t3/node_modules/.bin/effect-tsgo" tsc -p tsconfig.json --pretty false > check.txt) || true
  # T3 checks its packages with settings of their own; only what is ours counts.
  if grep -E "^core/" "$work/check.txt"; then die "type errors"; fi
  grep -q . "$work/check.txt" && ! grep -qE "error TS" "$work/check.txt" && { cat "$work/check.txt"; die "the type checker did not run"; }
  echo "types: ok"
}
test_() {
  # Everything that does not touch T3 runs as it is. The mappers need T3's packages and are bundled first.
  (cd "$here/core" && node --test 'test/*.test.ts')
  workspace
  local name
  for name in map pull; do bundle "core/test/t3/$name.test.ts" "$work/$name.test.mjs"; done
  FIXTURES=$work/fixtures node --test "$work/map.test.mjs" "$work/pull.test.mjs"
}
live() {
  [ -f "$out/core.mjs" ] || die "run: tools/core.sh build"
  (cd "$here/core" && CORE=$out/core.mjs node --test --test-concurrency=1 'test/live/*.test.ts')
}

case ${1:-} in
  fetch|build|check|live) "$1" ;;
  test) test_ ;;
  all) fetch; build; check; test_ ;;
  *) sed -n 2,12p "$0"; exit 2 ;;
esac
