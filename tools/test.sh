#!/bin/bash
# The app's unit tests on this machine, without a headset, OpenXR or a drawing library.   tools/test.sh [blood test options]
# BLOOD names the compiler (0.0.22), else `blood`. The C library is replaced by stubs, made from shim/tx.h, that do nothing;
# what they stand for is tested on the headset or in the simulator (tools/build.sh --test, tools/sim.sh).
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd); w=${THREET_TEST_DIR:-${TMPDIR:-/tmp}/threet-test}
mkdir -p "$w"; rm -rf "$w/app" "$w/fixtures"; cp -r "$root/app" "$root/fixtures" "$root/shim/core.c" "$w/"
{ echo '#include <stdint.h>'
  sed -nE 's/^(int32_t|float|void|const char \*) *(tx_[a-z_]+)\(.*/\1 \2() { return X_\1; }/p' "$root/shim/tx.h" |
    sed -E 's/return X_void;//; s/X_const char \*|X_int32_t|X_float/0/'; } > "$w/stub.c"
cat > "$w/package.blood" <<'P'
Package {
    name: "threet"
    src: "app/src"
    entry: "threet.main"
    ffi: Ffi { symbols: ["tx_*", "core_*"], common: Link { c_sources: ["stub.c", "core.c"] } }
}
P
cd "$w"; ${BLOOD:-blood} test "$@"
