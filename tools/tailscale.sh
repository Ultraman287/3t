#!/bin/bash
# Tailscale for 3t only, without root and without a change to the system.   tools/tailscale.sh install | status | remove
#   install   the official programs, checked by hash, into ~/3t/tailscale/bin. Starts nothing: the app does, once it is switched on there
#   status    how it stands, and the address at which its owner signs this headset in
#   remove    everything, the sign-in too. Take the machine off the list at login.tailscale.com/admin as well
# From the PC:  tools/fsh 'bash -s install' < tools/tailscale.sh
# To move to another version: change VERSION and the hashes (pkgs.tailscale.com/stable/, the archive's .sha256; the programs' by sha256sum).
set -euo pipefail
VERSION=1.106.6
case $(uname -m) in
  aarch64) arch=arm64; archive=76acc25127c51ea02241030e996e986144d8b9e1097140bba84bd37853ed0c28
    d=f0e9465e0ecf2fdc7a2761de795f2038f71c713042f070fc2051dde86f562174; c=d260234fea46a964294aa893207d5b1ad8c38e04f5a025a70487ffc3ad53967b ;;
  x86_64) arch=amd64; archive=c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7
    d=a1c0b6a83d5647bffb94b02f9a2532f19f82f7df47e728ba5242fb134efd21a5; c=874b57e573419c8500963bdb58e8e32b4da6bceb5495b1bd1e2bc05ee33d5db5 ;;
  *) echo "tailscale.sh: nothing for $(uname -m)" >&2; exit 1 ;;
esac
dir=${T3_TAILSCALE:-$HOME/3t/tailscale}; umask 077
is_right() { printf '%s  %s\n' "$d" "$1/tailscaled" "$c" "$1/tailscale" | sha256sum -c --quiet >/dev/null 2>&1; }
ts() { HOME=$dir timeout 10 "$dir/bin/tailscale" --socket="$dir/sock" "$@"; }
case ${1:-} in
  install)
    mkdir -p "$dir/bin"; is_right "$dir/bin" && { echo "Tailscale $VERSION is installed"; exit; }
    t=$(mktemp -d "$dir/.get.XXXX"); trap 'rm -rf "$t"' EXIT
    curl -fsSL --retry 3 -m 240 -o "$t/a.tgz" "https://pkgs.tailscale.com/stable/tailscale_${VERSION}_$arch.tgz"
    echo "$archive  $t/a.tgz" | sha256sum -c --quiet
    tar -xzf "$t/a.tgz" -C "$t" --strip-components=1 --no-same-owner "tailscale_${VERSION}_$arch/tailscaled" "tailscale_${VERSION}_$arch/tailscale"
    is_right "$t" || { echo "tailscale.sh: the programs have the wrong hash" >&2; exit 1; }
    # By rename: one that runs keeps its own file until it is switched off and on.
    chmod 700 "$t/tailscaled" "$t/tailscale"; mv "$t/tailscaled" "$t/tailscale" "$dir/bin/"
    echo "Tailscale $VERSION installed. In the headset: restart the app, then Pair a machine, Tailscale" ;;
  status)
    [ -x "$dir/bin/tailscale" ] || { echo "not installed"; exit 1; }
    # Its own words: signed out, with the address to sign in at, or the machines it knows.
    ts status || true ;;
  remove)
    [ -x "$dir/bin/tailscale" ] && ts status --json >/dev/null 2>&1 && { echo "tailscale.sh: it runs. Switch it off in the app first" >&2; exit 1; }
    rm -rf "$dir"; echo "removed" ;;
  *) sed -n 2,7p "$0"; exit 2 ;;
esac
