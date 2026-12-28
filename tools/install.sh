#!/bin/bash
# Installs 3T on a Steam Frame, for this user only. No root, no system packages. Run it on the headset:
#
#   bash install.sh                 install, or update to the version of this script
#   bash install.sh update          fetch the newest version and install it
#   bash install.sh dictation       speech to text on the headset (870 MB)
#   bash install.sh browser         the browser that shows pages agents made (130 MB)
#   bash install.sh tailscale       a way to machines outside your network (40 MB)
#   bash install.sh may send|read   change whether the headset may send (and make the entry in the Steam library again)
#   bash install.sh use VERSION     go back to a version that is still here;   status   says which there are
#   bash install.sh uninstall       remove everything, after asking
#
# Options of install: --read-only or --send (may the headset send?), --no-steam, --yes (ask nothing, fetch no extras),
# --archive FILE (a downloaded or self-made archive instead of the one from GitHub).
# Everything lies in ~/3t. After the first time this script is there too: ~/3t/install.sh
set -euo pipefail
REPO=Ultraman287/3t
# tools/release.sh fills these in: each released script installs exactly one archive, known by its hash.
VERSION= BYTES= SHA=

R=${HOME:?}/3t
say() { printf '%s\n' "$*"; }
die() { printf 'install: %s\n' "$*" >&2; exit 1; }
# Questions go to the terminal, so that they also work when this script comes through a pipe.
ask() { [ -z "$yes" ] && { : </dev/tty; } 2>/dev/null || return 1; local a; read -r -p "$1 [y/N] " a </dev/tty; [[ $a = [yY]* ]]; }
running() { [ -x "$R/run.sh" ] && "$R/run.sh" status 2>/dev/null | grep -q '^running'; }
new= tmp=; trap '[ -z "$new" ] || rm -rf "${new:?}"; [ -z "$tmp" ] || rm -f "$tmp"' EXIT

# The folder had another name once. It is moved, and the old name stays as a link, so that nothing which still uses it breaks.
adopt() {
  local was=$HOME/t3''xr
  [ "$was" != "$R" ] && [ -d "$was" ] && [ ! -L "$was" ] || return 0
  [ ! -e "$R" ] || die "both $was and $R exist: move one away"
  ! "$was/run.sh" status 2>/dev/null | grep -q '^running' || die "stop the app first: $was/run.sh stop"
  mv -T "$was" "$R"; ln -s "$R" "$was"; say "moved $was to $R; the old name is a link to it"
}

check_machine() {
  [ "$(id -u)" != 0 ] || die "run it as yourself, not as root"
  [ "$(uname -s) $(uname -m)" = "Linux aarch64" ] || die "this is for the Steam Frame (Linux on arm64), not for $(uname -s) on $(uname -m)"
  local c lacks=; for c in curl tar xz sha256sum flock python3; do command -v $c >/dev/null || lacks+=" $c"; done
  [ -z "$lacks" ] || die "this system lacks:$lacks"
  [ "$(df -Pk "$HOME" | awk 'NR==2{print $4}')" -gt 600000 ] || die "needs 600 MB of free space"
}

fetch() { # the archive of this version, checked; prints its path
  local f=$R/dl/3t-$VERSION-linux-arm64.tar.xz
  mkdir -p "$R/dl"
  if ! echo "$SHA  $f" | sha256sum -c --status 2>/dev/null; then
    say "downloading version $VERSION, $((BYTES / 1000000)) MB" >&2
    curl -fL --progress-bar --proto '=https' --proto-redir '=https' --retry 3 --max-filesize "$BYTES" -o "$f.part" \
      "https://github.com/$REPO/releases/download/v$VERSION/${f##*/}" || die "the download failed"
    echo "$SHA  $f.part" | sha256sum -c --status || { rm -f "$f.part"; die "the download has the wrong hash; nothing was installed"; }
    mv "$f.part" "$f"
  fi
  printf '%s\n' "$f"
}

install() {
  local archive= steam=1 act= args=("$@") v old lacks d
  while [ $# -gt 0 ]; do case $1 in
    --archive) archive=${2:?--archive needs a file}; shift ;; --no-steam) steam= ;; --yes) yes=1 ;;
    --read-only) act=read ;; --send) act=all ;; *) die "unknown option $1" ;;
  esac; shift; done
  # The copy in ~/3t knows no hash. The one of the newest release does.
  if [ -z "$archive$SHA" ]; then update "${args[@]}"; return; fi
  check_machine; adopt; mkdir -p "$R/versions"; chmod 700 "$R"
  exec 8>>"$R/install.lock"; flock -n 8 || die "another install is running"
  [ -n "$archive" ] || archive=$(fetch)

  # Unpacked beside the others and checked, file by file, before anything points to it.
  new=$(mktemp -d "$R/versions/.new.XXXXXX")
  tar -xJf "$archive" -C "$new" --strip-components=1 --no-same-owner || die "could not unpack"
  (cd "$new" && sha256sum -c --quiet SUMS) || die "the archive is damaged; nothing was installed"
  v=$(cat "$new/VERSION"); [[ $v =~ ^[0-9][0-9A-Za-z.-]*$ ]] || die "the archive names no version"
  lacks=$({ ldd "$new/threet" 2>&1 || true; } | awk '/not found/{print $1}' | sort -u | tr '\n' ' ')
  [ -z "$lacks" ] || die "this SteamOS lacks: $lacks"
  old=$(readlink -f "$R/current" 2>/dev/null || true)
  # The same version again, such as after a damaged disk: the old folder makes room, a running app keeps its open files.
  [ ! -e "$R/versions/$v" ] || mv -T "$R/versions/$v" "$R/versions/.old.$$"
  mv -T "$new" "$R/versions/$v"; new=; chmod 755 "$R/versions/$v"; touch "$R/versions/$v"; switch "$v"
  rm -rf "${R:?}/versions/.old.$$" "${R:?}/dl"

  if [ -n "$act" ] || [ ! -e "$R/options" ]; then
    if [ "$act" = all ] || { [ -z "$act" ] && ask "May the headset also send: messages, answers, stops, new threads? Without it, it only reads."; }
    then echo "--act all"; else echo; fi >"$R/options"
  fi
  [ -z "$steam" ] || steam
  # The last three stay, and the one in use whatever its age.
  ls -dt "$R"/versions/*/ | tail -n +4 | while read -r d; do [ "${d%/}" = "$(readlink -f "$R/current")" ] || rm -rf "${d:?}"; done
  say "version $v is installed"

  # Extras that are here already follow the version; new ones are offered once.
  if [ -x "$R/hex/bin/hex" ]; then
    cmp -s "$old/hex.sh" "$R/current/hex.sh" || dictation
  elif ask "Dictation: speech to text on the headset, so that you can talk to your agents. Downloads 870 MB. Install it?"; then dictation; fi
  if [ ! -d "$R/web" ] && ask "Pages: the browser that shows pages your agents made. Downloads 130 MB, 280 MB on disk. Install it?"; then browser; fi
  if running; then say "The app is still running the version before. Close it and start it again."
  elif [ -n "$steam" ]; then say "Start 3T from your Steam library, look at Pair a machine and pull the trigger."
  else say "Start it with: $R/run.sh live"; fi
}
switch() { # make VERSION the one that starts
  local d=$R/versions/$1; [ -f "$d/VERSION" ] || die "there is no version $1 here"
  mkdir -p "$R/steam"; cp -r "$d/steam/." "$R/steam/"
  cp "$d/steam/tools/run.sh" "$R/run.sh.new"; cp "$d/install.sh" "$R/install.sh.new"; chmod 755 "$R/run.sh.new" "$R/install.sh.new"
  ln -sfn "$d" "$R/current.new"; mv -T "$R/current.new" "$R/current"
  mv "$R/run.sh.new" "$R/run.sh"; mv "$R/install.sh.new" "$R/install.sh"
}
here() { [ -x "$R/current/threet" ] || die "install the app first"; }
# 8>&-: what these start must not hold the lock of the install.
steam() {
  here; local o=(); read -ra o <"$R/options" || true
  bash "$R/steam/tools/steam.sh" "${o[@]}" 8>&- || say "Steam did not take the entry. Start Steam and run: $R/install.sh may $([ ${#o[@]} -gt 0 ] && echo send || echo read)"
}
dictation() {
  here
  if bash "$R/current/hex.sh" install 8>&-; then bash "$R/current/hex.sh" stop >/dev/null || true; say "dictation is installed"
  else say "dictation is not installed; try again with: $R/install.sh dictation"; fi
}
browser() {
  here
  if T3_WEB_DIR=$R/web bash "$R/current/web.sh" install >/dev/null 8>&-; then say "the browser is installed"
  else say "the browser is not installed; try again with: $R/install.sh browser"; fi
}
may() {
  here; case ${1:-} in send) echo "--act all" >"$R/options" ;; read) echo >"$R/options" ;; *) die "may send, or may read" ;; esac
  steam; say "from its next start the headset may $1"
}
tailscale() { here; bash "$R/current/tailscale.sh" install; }

update() {
  tmp=$(mktemp)
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 -o "$tmp" "https://github.com/$REPO/releases/latest/download/install.sh" || die "could not ask GitHub"
  local v; v=$(sed -n 's/^VERSION=\([^ ]*\) BYTES=[0-9]* SHA=[0-9a-f]\{64\}$/\1/p' "$tmp"); [ -n "$v" ] || die "the newest release has no installer"
  [ "$v" != "$(cat "$R/current/VERSION" 2>/dev/null)" ] || { say "$v is the newest version, and it is installed"; return; }
  bash "$tmp" install "$@"
}
status() {
  [ -e "$R/current" ] || { say "not installed"; return; }
  has() { [ -e "$1" ] && echo yes || echo no; }
  say "in use:    $(basename "$(readlink -f "$R/current")")"; say "here:      $(cd "$R/versions" && ls -t | tr '\n' ' ')"
  say "may send:  $(grep -s -- --act "$R/options" || echo no)"
  say "dictation: $(has "$R/hex/bin/hex")"; say "browser:   $(has "$R/web")"; say "tailscale: $(has "$R/tailscale/bin/tailscale")"
}
uninstall() {
  [ -d "$R" ] || die "there is nothing in $R"
  local d gone=() left sure=; [ "${1:-}" != --yes ] || sure=1
  # Only what this app made, by name. Anything else in the folder stays.
  for d in versions current run.sh install.sh install.lock steam hex web tailscale cache log dl options options.demo xr.lock state traces; do
    [ ! -e "$R/$d" ] && [ ! -L "$R/$d" ] || gone+=("$R/$d")
  done
  [ ${#gone[@]} -gt 0 ] || die "there is nothing of this app in $R"
  say "This deletes, with your logins, drafts and gaze recordings:"; printf '  %s\n' "${gone[@]}"
  [ -n "$sure" ] || ask "Delete it all?" || die "nothing was deleted"
  ! running || "$R/run.sh" stop
  [ ! -x "$R/hex/bin/hex" ] || bash "$R/current/hex.sh" stop >/dev/null 2>&1 || true
  rm -rf "${gone[@]}"; rm -f "$HOME/.local/share/applications/3t.desktop" "$HOME/.local/share/applications/3t-demo.desktop"
  left=$(ls -A "$R" | tr '\n' ' '); if [ -n "$left" ]; then say "still in $R, not made by the installer: $left"; else rmdir "$R"; fi
  say "Removed. What is left for you:"
  say "  in Steam, remove 3T from the library"
  say "  in T3 Code on each computer, end this headset's session: Settings, Clients"
  say "  if you used Tailscale, remove the headset at login.tailscale.com"
}

yes=; what=${1:-install}
case $what in
  --*) install "$@" ;;
  install|update|status|uninstall|dictation|browser|tailscale|may|adopt) [ $# -eq 0 ] || shift; "$what" "$@" ;;
  use) here; switch "${2:?use needs a version}"; say "$2 starts from now on" ;;
  *) sed -n 2,16p "$0"; exit 2 ;;
esac
