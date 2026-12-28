#!/bin/bash
# The cued gaze trial without a person: an eye that follows the dots perfectly, in the simulator, on the headset.
#   tools/trial_check.sh [OUT]    from the PC, after tools/build.sh. Pictures and the trace land in OUT.
# Two runs: the first shows where the cues are (same seed), the second looks and presses. Then the recorded trace is
# replayed by tools/score.sh, which must give the same answers as the app did live.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd); out=${1:-trial-out}; mkdir -p "$out"
timeout 100 "$here/tools/fsh" 'python3 - ' < "$here/tools/trial_eye.py"
"$here/tools/fsh" 'tar -C ~/3t/work/next/trial -cf - .' | tar -C "$out" -xf -
cat "$out/live.txt"
echo "== replay"; "$here/tools/score.sh" trace "$out/gaze.trace"
