#!/bin/bash
# web.sh install|status|verify|path|remove     The browser that draws web pages, for 3t only.
# On the headset; from the PC:  tools/fsh 'bash -s install' < tools/web.sh
#
# The same version, address and SHA-256 as T3's server (apps/server/src/preview/PreviewBrowser.ts): move them together.
# It lands in ~/3t/web/<version> in one step, after the check. A stopped download resumes. No package, no sudo.
# This file is also built into the app (shim/web.c), which reads VERSION and BYTES from it. Environment, for tests:
# T3_WEB_DIR another folder, T3_WEB_URL another source (the SHA-256 still has to match).
set -u
VERSION=159.0.8154.112
BYTES=130065932
SHA=c9133d3f2ab193c266b6b5611e65d30813c8168896e15d00440df4030757bd00
TREE=d4bb534ac4ecddf2a71f1f75b187c32573e6ac0d52e68a55935a92dc5537453b   # of the unpacked files, see tree()
P=chrome-headless-shell-linux-arm64
URL=${T3_WEB_URL:-https://storage.googleapis.com/chrome-for-testing-public/$VERSION/linux-arm64/$P.zip}
ROOT=${T3_WEB_DIR:-$HOME/3t/web}; DIR=$ROOT/$VERSION; EXE=$DIR/chrome-headless-shell; PART=$ROOT/$VERSION.part
umask 077
die() { echo "$1" >&2; exit 1; }
size() { stat -c %s "$PART" 2>/dev/null || echo 0; }
tree() { (cd "$1/" && export LC_ALL=C && find . ! -type d -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-64); }
whole() { [ "$(tree "$1")" = "$TREE" ]; }
install() {
  [ "$(uname -m)" = aarch64 ] || die "this browser is for aarch64"
  mkdir -p "$ROOT" || die "cannot write to $ROOT"
  exec 9>"$ROOT/lock"; flock -w 1200 9 || die "another install is busy"
  [ -x "$EXE" ] && whole "$DIR" && return 0
  rm -rf "$ROOT"/new.*
  [ "$(df -Pk "$ROOT" | awk 'NR==2{print $4}')" -gt 700000 ] || die "needs 700 MB of free space"
  local proto='=https' try resumed; [ -z "${T3_WEB_URL:-}" ] || proto='=https,file'
  [ -f "$PART" ] && [ ! -L "$PART" ] || rm -rf "$PART"
  for try in 1 2; do
    resumed=$(size); [ "$resumed" -le "$BYTES" ] || { rm -f "$PART"; resumed=0; }
    if [ "$resumed" -lt "$BYTES" ]; then
      curl -qfsSL --proto "$proto" --proto-redir "$proto" --connect-timeout 20 --speed-limit 1000 --speed-time 60 \
        --retry 3 --max-filesize "$BYTES" -C - -o "$PART" "$URL" 9>&- || die "the download stopped at $(($(size) / 1000000)) MB; start it again to go on"
    fi
    [ "$(size)" = "$BYTES" ] && echo "$SHA  $PART" | sha256sum -c --status && break
    rm -f "$PART"                                  # never keep bytes that failed the check
    [ "$resumed" -gt 0 ] && [ $try = 1 ] || die "the download failed its size or SHA-256 check; nothing was installed"
  done
  local new; new=$(mktemp -d "$ROOT/new.XXXXXX") || die "cannot write to $ROOT"
  bsdtar -xf "$PART" -C "$new" --no-same-owner && chmod 700 "$new/$P/chrome-headless-shell" || { rm -rf "$new"; die "could not unpack"; }
  whole "$new/$P" || { rm -rf "$new"; die "the unpacked files are not the expected ones; nothing was installed"; }
  local lacks; lacks=$(ldd "$new/$P/chrome-headless-shell" 2>&1 | awk '/not found/{print $1}' | sort -u | tr '\n' ' ')
  [ -z "$lacks" ] || { rm -rf "$new"; die "this system lacks: $lacks"; }
  command -v bwrap >/dev/null || { rm -rf "$new"; die "this system lacks: bwrap"; }
  rm -rf "$DIR"; mv -T "$new/$P" "$DIR" || { rm -rf "$new"; die "could not move it into place"; }
  rm -rf "$new" "$PART"
  local old; for old in "$ROOT"/[0-9]*; do [ "$old" = "$DIR" ] || rm -rf "$old"; done     # an old browser is a risk
}
case ${1:-} in
  install) install && echo "$EXE" ;;
  path) [ -x "$EXE" ] && echo "$EXE" ;;
  verify) [ ! -x "$EXE" ] || whole "$DIR" || { rm -rf "$DIR"; die "the installed browser was changed, and is removed"; } ;;
  status) if [ -x "$EXE" ]; then whole "$DIR" || die "the installed browser was changed: run install"; echo "installed $VERSION, $(du -sm "$DIR" | cut -f1) MB"; else echo "not installed: $(($(size) / 1000000)) of $((BYTES / 1000000)) MB"; exit 3; fi ;;
  remove) rm -rf "$DIR" "$PART" "$ROOT"/new.*; echo removed ;;
  *) echo "web.sh install|status|verify|path|remove" >&2; exit 2 ;;
esac
