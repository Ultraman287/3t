#!/bin/bash
# On the headset, from a slot's src after tools/build.sh: the real voice path inside the whole app, with generated speech.
# WAV -> virtual source -> mic.c -> threet-sim -> hex.sh serve -> Hex -> the words under review. The room is never recorded.
#   app_test.sh ONE.wav TWO.wav [scenario ...]     each scenario says what the app heard, how long it took and what it missed
set -e
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
here=$(cd "$(dirname "$0")" && pwd); . "$here/virtual_mic.sh"
python3 "$here/app_test.py" "$T" "$(cd "$here/../../../out" && pwd)" "$@"
