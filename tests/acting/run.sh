#!/bin/bash
# Attacks on acting: words, answers and stops that go to the wrong place, twice, without a clear press, or are shown wrongly.
# Each test says what must hold; a failing one is a defect. Nothing real is sent and no microphone is opened.
#   tests/acting/run.sh app [blood test options]   the reducer and the frame loop. On this machine; BLOOD names the compiler
#   tests/acting/run.sh core                       the core's rules against an invented T3. Linux or WSL
#   tests/acting/run.sh live [node test options]   the built core against real T3 servers on loopback. Linux or WSL, needs T3_SERVER
#   tests/acting/run.sh mic                        shim/mic.c closes the microphone by itself. Linux with libpipewire; no sound server, no microphone
#   tests/acting/run.sh kill                       the whole app in the simulator, ended around a send. APP: a threet-sim beside its core/
# `core` and `live` take THREET_CACHE and Node as tools/core.sh does, and build in a folder of their own.
# The repo is never changed: tools/test.sh runs in a copy that has these files too.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd); what=${1:-}; shift || true
w=${THREET_ACTING_DIR:-${TMPDIR:-/tmp}/threet-acting}; mkdir -p "$w"
build() {
  local cache=${THREET_CACHE:-$HOME/.cache/3t} all
  all=("$cache"/t3-*); ln -sfn "$cache/tools" "$w/tools"
  THREET_CACHE=$w THREET_T3=${THREET_T3:-${all[0]}} THREET_OUT=$w/core "$root/tools/core.sh" build > /dev/null
}
case $what in
app)
  rm -rf "$w/src"; mkdir -p "$w/src/shim" "$w/src/tools"
  cp -r "$root/app" "$root/fixtures" "$w/src/"; cp "$root/shim/core.c" "$root/shim/tx.h" "$w/src/shim/"; cp "$root/tools/test.sh" "$w/src/tools/"
  cp "$root/tests/acting/acting_model.blood" "$w/src/app/src/model/"; cp "$root/tests/acting/acting_app.blood" "$w/src/app/src/app/"
  THREET_TEST_DIR=$w/run "$w/src/tools/test.sh" -k "ACTING " --show-output "$@" ;;
core)
  build; cp "$root/tests/acting/acting_core.test.ts" "$w/work/core/test/t3/"; cd "$w/work"
  "$w/tools/node_modules/.bin/esbuild" core/test/t3/acting_core.test.ts --bundle --platform=node --format=esm --target=node24 --outfile="$w/acting_core.mjs" --log-level=warning \
    --define:T3_COMMIT='"x"' --define:CORE_VERSION='"x"' --banner:js='import{createRequire as _cr}from"node:module";const require=_cr(import.meta.url);'
  node --test "$w/acting_core.mjs" ;;
live) build; CORE=$w/core/core.mjs node --test "$@" "$root/tests/acting/acting_live.test.ts" ;;
mic)
  gcc -O2 -std=gnu11 -D_GNU_SOURCE -w -I"$root/shim" "$root/tests/acting/mic_limit.c" -o "$w/mic_limit" $(pkg-config --cflags --libs libpipewire-0.3) -lm -lpthread
  timeout 30 "$w/mic_limit" "$w/mic.wav"; rm -f "$w/mic.wav" ;;
kill)
  export PICTURES=${PICTURES:-$w/pictures}; mkdir -p "$PICTURES"
  : "${APP:?which app}"; node --test "$root/tests/acting/acting_kill.test.ts" ;;
*) sed -n 2,10p "$0"; exit 2 ;;
esac
