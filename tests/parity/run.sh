#!/bin/bash
# Does the core show what T3's own clients show?   tests/parity/run.sh [list|requests|lineage|live|app]   (default: all but live)
#
#   list, requests, lineage   T3's selectors and the core's mappers over the same invented server data
#   live             the built core against an isolated server; T3_SERVER is its `t3` program, of any version
#   app              what the interface makes of it (Blood; BLOOD names the compiler)
#
# A failing case is a difference from T3. Linux or WSL, except `app`.
# Needs T3's packages: tools/core.sh fetch. Everything is built in a folder of its own, beside the one of tools/core.sh.
set -uo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
cache=${THREET_CACHE:-$HOME/.cache/3t}
t3=${THREET_T3:-$cache/t3-$(sed -n 's/^T3_COMMIT=//p' "$root/tools/core.sh")}
[ -x "$cache/node/node" ] && export PATH=$cache/node:$PATH
fail=0

bundled() { # bundled NAME: one test file, with T3's own test data and selectors
  local w; w=$(mktemp -d); mkdir -p "$w/node_modules/@t3tools" "$w/core"
  cp -R "$root/core/src" "$w/core/"; cp -R "$root/tests/parity" "$w/parity"
  local from=$t3/packages/client-runtime/node_modules p
  for p in "$from"/* "$from"/@t3tools/*; do
    case $p in */@t3tools) ;; */@t3tools/*) ln -s "$(readlink -f "$p")" "$w/node_modules/@t3tools/${p##*/}" ;; *) ln -s "$(readlink -f "$p")" "$w/node_modules/${p##*/}" ;; esac
  done
  ln -s "$t3/packages/client-runtime" "$w/node_modules/@t3tools/client-runtime"
  # T3's test data is not one of its exports.
  (cd "$w" && "$cache/tools/node_modules/.bin/esbuild" "parity/$1.test.ts" --bundle --platform=node --format=esm --target=node24 --log-level=warning \
    --alias:t3-test-data="$t3/packages/client-runtime/src/state/orchestrationV2TestFixtures.ts" --outfile="$w/test.mjs" \
    --banner:js='import{createRequire as _cr}from"node:module";const require=_cr(import.meta.url);') && node --test "$w/test.mjs" || fail=1
  rm -rf "$w"
}
app() { # The cases stand in the app's own namespaces, so they are added to a copy of it.
  local w; w=$(mktemp -d); mkdir "$w/tools"
  cp -R "$root/app" "$root/fixtures" "$root/shim" "$w/"; cp "$root/tools/test.sh" "$w/tools/"
  cp "$root/tests/parity/app_parity.blood" "$w/app/src/ui/app_parity.blood"
  THREET_TEST_DIR=$w/out bash "$w/tools/test.sh" -k parity || fail=1
  rm -rf "$w"
}
for what in "${@:-all}"; do
  case $what in
    list|requests|lineage) bundled "$what" ;;
    live) CORE=${CORE:-$root/build/core/core.mjs} node --test "$root/tests/parity/live.test.ts" || fail=1 ;;
    app) app ;;
    all) bundled list; bundled requests; bundled lineage; [ -z "${BLOOD:-}" ] || app ;;
    *) sed -n 2,10p "$0"; exit 2 ;;
  esac
done
exit $fail
