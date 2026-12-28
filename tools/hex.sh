#!/bin/bash
# hex.sh install|serve|start|stop|restart|status     Hex speech to text on the headset, for 3t only.
# serve is what the app runs: Hex lives exactly as long as this script's standard input stays open. When the app ends, even by
# kill -9, the input ends and Hex is stopped. It prints "running", or "missing engine|model|busy" and leaves.
# On the headset:  ~/3t/current/hex.sh start     From the PC:  tools/fsh 'bash -s start' < tools/hex.sh
#
# Hex runs with no window, no shortcut listener, no clipboard, no updater, no history, and no way to reach a
# microphone: it gets an empty ALSA config and no PipeWire, PulseAudio, D-Bus, Wayland or X11 address.
# Everything it writes stays under ~/3t/hex. No systemd unit, no autostart entry.
# Options (environment): T3_HEX_MODEL, T3_HEX_DEVICE (cpu, gpu, auto; cpu leaves the GPU to the headset), T3_HEX_BOOST (off, light, normal, strong).
set -u
ROOT=$HOME/3t/hex; BIN=$ROOT/bin/hex; PIDF=$ROOT/hex.pid
VERSION=3.9.1
case $(uname -m) in x86_64) ARCH=x64 SHA=c954afdfa9cc596fe56c4b8cd4f7c48a72544ff62c453c1ab85669a2d8a5889e ;;
  *) ARCH=arm64 SHA=9fafffd0b1da47dcc01deed822cfe00ee8a965f15560e1e282091ac8fbdb6ff1 ;; esac
# On the headset Hex gets cores 5 to 7 and gives way there too: the frame loop of the XR runtime runs on 0 to 3, the compositor
# on 0 to 4. A machine without a core 7 has no headset to disturb.
CORES=(); [ -e /sys/devices/system/cpu/cpu7 ] && CORES=(taskset -c 5-7)
MODEL=${T3_HEX_MODEL:-parakeet_unified_en}; DEVICE=${T3_HEX_DEVICE:-cpu}; BOOST=${T3_HEX_BOOST:-normal}
umask 077
mkdir -p "$ROOT"/{bin,data,run,tmp,xdg/config,xdg/data,xdg/cache,xdg/state}
[ -e "$ROOT/no-audio.conf" ] || : > "$ROOT/no-audio.conf"

ENV=(env -i PATH=/usr/bin LANG=C.UTF-8 HOME="$ROOT/xdg" TMPDIR="$ROOT/tmp" HEX_APPLICATION_SUPPORT_DIR="$ROOT/data" \
    XDG_CONFIG_HOME="$ROOT/xdg/config" XDG_DATA_HOME="$ROOT/xdg/data" XDG_CACHE_HOME="$ROOT/xdg/cache" \
    XDG_STATE_HOME="$ROOT/xdg/state" XDG_RUNTIME_DIR="$ROOT/run" DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent \
    ALSA_CONFIG_PATH="$ROOT/no-audio.conf" PIPEWIRE_REMOTE=/nonexistent PULSE_SERVER=unix:/nonexistent \
    WAYLAND_DISPLAY=t3-none XDG_SESSION_TYPE=wayland HEX_DISABLE_UPDATES=1 HEX_NO_OPENCODE=1)
DEATH=()   # serve: Hex dies with this script even when it is killed
hexenv() { "${ENV[@]}" "$@"; }
# Prints the process id if our Hex runs. A reused id never matches, because the executable is checked too.
running() {
  local p; p=$(cat "$PIDF" 2>/dev/null) || return 1
  [ -n "$p" ] && [ "$(readlink "/proc/$p/exe" 2>/dev/null)" = "$BIN" ] && echo "$p"
}
settings() {
  T3M=$MODEL T3D=$DEVICE T3B=$BOOST python3 - "$ROOT/data/settings.json" "$ROOT/vocab.txt" <<'PY'
import json, os, sys
out, vocab = sys.argv[1:]
terms = []
if os.path.exists(vocab):
    for l in open(vocab, encoding="utf-8"):
        l = l.rstrip("\r\n")
        if not l or l.startswith("#"): continue
        term, _, alias = l.partition("\t")
        a = [x for x in alias.split("|") if x and x != "-"]
        terms.append({"term": term, "sounds_like": a} if a else term)
s = {"transcription": {"model": os.environ["T3M"], "language": "en"}, "transcription_device": os.environ["T3D"],
     "vocabulary": terms, "vocabulary_boost": os.environ["T3B"], "history_retention": "off",
     "release_microphone_while_idle": True, "sound_effects": False, "enable_on_launch": True,
     "indicator_position": "hidden", "recording_audio_behavior": "do_nothing", "meetings": {"enabled": False},
     "capture": {"enabled": False}, "clean_up_what_i_say": False, "screen_vocabulary": False, "learn_from_corrections": False}
json.dump(s, open(out + ".new", "w"), indent=1); os.replace(out + ".new", out)
PY
}
start() {
  local p; if p=$(running); then echo "already running, pid $p"; return 0; fi
  [ -x "$BIN" ] || { echo "not installed: run hex.sh install" >&2; return 1; }
  [ -e "$ROOT/vocab.txt" ] || cp "$HOME/3t/voice/vocab.txt" "$ROOT/vocab.txt" 2>/dev/null
  settings || return 1
  # The lock is closed for Hex itself, or it would be held for as long as Hex runs.
  # Not through hexenv: $! must be Hex, not a subshell.
  "${ENV[@]}" setsid "${DEATH[@]}" nice -n 10 "${CORES[@]}" "$BIN" app --hidden </dev/null >"$ROOT/hex.log" 2>&1 9>&- &
  echo $! > "$PIDF"
  for _ in $(seq 100); do
    running >/dev/null || sleep 0.2; running >/dev/null || { echo "Hex ended at once:" >&2; tail -5 "$ROOT/hex.log" >&2; rm -f "$PIDF"; return 1; }
    hexenv timeout 5 "$BIN" status >/dev/null 2>&1 && { echo "running, pid $(running)"; return 0; }
    sleep 0.1
  done
  echo "Hex did not answer in time" >&2; stop; return 1
}
stop() {
  local p; if ! p=$(running); then rm -f "$PIDF"; echo "not running"; return 0; fi
  hexenv timeout 5 "$BIN" quit --force >/dev/null 2>&1
  for i in $(seq 80); do
    running >/dev/null || break
    [ "$i" = 30 ] && kill "$p" 2>/dev/null
    [ "$i" = 60 ] && kill -9 -- "-$p" 2>/dev/null
    sleep 0.1
  done
  if running >/dev/null; then echo "could not stop pid $p" >&2; return 1; fi
  rm -f "$PIDF"; echo stopped
}
install() {
  if ! echo "$SHA  $BIN" | sha256sum -c --quiet >/dev/null 2>&1; then
    curl -fsSL -o "$BIN.new" "https://github.com/anomalyco/hex/releases/download/v$VERSION/hex-$VERSION-linux-$ARCH" &&
      echo "$SHA  $BIN.new" | sha256sum -c --quiet && mv "$BIN.new" "$BIN" || { rm -f "$BIN.new"; echo "download failed" >&2; return 1; }
  fi
  chmod 700 "$BIN"; start || return 1
  # Hex downloads in the background, and a second install would cancel the first: wait for it.
  hexenv "$BIN" model install "$MODEL" || return 1
  for _ in $(seq 600); do
    ready && { echo "$MODEL is ready"; return 0; }
    sleep 1
  done
  echo "the model is not ready after 10 minutes; see hex.sh status" >&2; return 1
}
# Is the model loaded and the engine listening? Only then does Hex take streams.
ready() { hexenv timeout 5 "$BIN" status --json 2>/dev/null | python3 -c 'import json,sys; s=json.load(sys.stdin); sys.exit(not (s["listener"]["running"] and s["model"]["id"]==sys.argv[1] and s["model"]["installed"]))' "$MODEL"; }
# Another app's serve, or the last one's, which may still be stopping its Hex.
owned() { local o; o=$(cat "$ROOT/owner" 2>/dev/null) && [ -n "$o" ] && grep -qsz '^serve$' "/proc/$o/cmdline"; }
serve() {
  local p mine= i r
  for i in $(seq 100); do
    flock -w 60 9 && ! owned && break
    [ "$i" = 100 ] && { echo "missing busy"; return 1; }
    flock -u 9; sleep 0.1
  done
  [ -x "$BIN" ] || { echo "missing engine"; return 1; }
  echo $$ > "$ROOT/owner"
  trap : HUP INT TERM   # not '', which Hex would inherit
  # One that was started by hand is used and left alone.
  if ! running >/dev/null; then
    DEATH=(setpriv --pdeathsig TERM)
    start >/dev/null || { rm -f "$ROOT/owner"; return 1; }
    mine=1
  fi
  p=$(running)
  hexenv timeout 5 "$BIN" status --json | python3 -c 'import json,sys; sys.exit(not json.load(sys.stdin)["model"]["installed"])' || { [ -z "$mine" ] || stop >/dev/null; rm -f "$ROOT/owner"; echo "missing model"; return 1; }
  flock -u 9; echo running
  while :; do
    IFS= read -r -t 0.5 _; r=$?
    [ $r = 0 ] || [ $r -gt 128 ] || break
    [ -e "/proc/$p" ] || break
  done
  flock -w 60 9
  [ -z "$mine" ] || stop >/dev/null
  rm -f "$ROOT/owner"
}
case ${1:-} in
  _status) hexenv "$BIN" status --json; exit ;;
  _cli) shift; hexenv "$BIN" "$@"; exit ;;
esac
# A session of its own: whatever ends the app's must not end this before Hex.
[ "${1:-}" = serve ] && [ "${2:-}" != in ] && exec setsid -w "$0" serve in
exec 9>"$ROOT/lock"
[ "${1:-}" != serve ] || { serve; exit; }
flock -w 60 9 || { echo "another hex.sh is busy" >&2; exit 1; }
case ${1:-} in
  install) install ;; start) start ;; stop) stop ;; restart) stop && start ;;
  status) if p=$(running); then echo "running, pid $p"; hexenv timeout 5 "$BIN" status; else echo "not running"; exit 3; fi ;;
  *) sed -n 2,6p "$0"; exit 2 ;;
esac
