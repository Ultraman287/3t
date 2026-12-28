#!/bin/bash
# See run.sh. Runs in a network namespace of its own: nothing here can reach any network, and nothing on it can reach this.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd); C=${WAY_CACHE:-$HOME/.cache/3t/way}; mkdir -p "$C"
: "${T3_SERVER:?the t3 program of a T3 release}" "${CORE:=$root/build/core/core.mjs}"
hs=$C/headscale; hash=b40becb5d94675a05fa7ec11a5ccd0c5c92ecaf03aee80afd3b0c05ef1cfe746
right() { echo "$hash  $hs" | sha256sum -c --quiet >/dev/null 2>&1; }
right || { curl -fsSL -m 100 -o "$hs" https://github.com/juanfont/headscale/releases/download/v0.29.9/headscale_0.29.9_linux_amd64; right; chmod +x "$hs"; }
T3_TAILSCALE=$C/tailscale "$root/tools/tailscale.sh" install
export T3_SERVER CORE HEADSCALE=$hs TAILSCALE=$C/tailscale/bin
# An address and a way out that leads nowhere: Tailscale does not start on a machine with loopback only.
exec unshare -rn --pid --fork --kill-child --mount-proc bash -c 'ip link set lo up; ip link add d0 type dummy; ip addr add 192.0.2.2/24 dev d0; ip link set d0 up; ip route add default via 192.0.2.1; exec timeout 110 node --test "$0"' "$root/tests/way/tailnet.test.ts"
