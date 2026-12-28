#!/bin/bash
# T3 Code on the headset. Installed as ~/3t/run.sh by tools/deploy.sh.
#   run.sh fake [args]     invented threads, no server          run.sh live [args]    your threads; --act all lets you send
#   run.sh trial [args]    the cued gaze test (--blocks N)      run.sh sim TRACE [args]   no headset: pictures in ./sim-out
#   run.sh stop | log | status                                  run.sh library [demo]   what Steam starts: live, with the words in ~/3t/options[.demo]
# The app keeps running after the SSH session ends. -f before the mode keeps it in the foreground.
# Useful args: --seconds N, --no-mic "words" (never opens the microphone).
# THREET_BIN picks another build. It holds ~/3t/xr.lock while it runs: one XR program at a time.
R=$HOME/3t; BIN=${THREET_BIN:-$R/current}; LOG=$R/log; PID=$LOG/app.pid
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)} DISPLAY=${DISPLAY:-:0}
mkdir -p "$LOG"; chmod 700 "$LOG"
running() { [ -s "$PID" ] && p=$(cat "$PID") && [ "$(cat "/proc/$p/comm" 2>/dev/null)" = threet ]; }
fg=; [ "$1" = -f ] && { fg=1; shift; }
mode=$1; [ $# -gt 0 ] && shift
if [ "$mode" = library ]; then
  # Steam's own libraries and overlay are for games. The app stays in the foreground, so Steam knows that it runs and can end it.
  unset LD_PRELOAD LD_LIBRARY_PATH; export DBUS_SESSION_BUS_ADDRESS=${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}
  exec >"$LOG/app.log" 2>&1 </dev/null
  "$0" stop
  mode=live fg=1 f=$R/options${1:+.$1}; set --; [ -s "$f" ] && read -ra o <"$f" && set -- "${o[@]}"
fi
case $mode in
fake|live|trial)
  running && { echo "already running (pid $p); run.sh stop ends it"; exit 1; }
  # The app inherits the lock as an open file, so the lock ends with the app and never outlives it.
  exec 9>>"$R/xr.lock"
  flock -w 5 9 || { echo "another XR program holds $R/xr.lock"; exit 1; }
  if [ -n "$fg" ]; then echo $$ >"$PID"; exec "$BIN/threet" --$mode "$@"; fi
  setsid nohup "$BIN/threet" --$mode "$@" >"$LOG/app.log" 2>&1 </dev/null &
  echo $! >"$PID"; exec 9>&-; sleep 1.5
  running && echo "running (pid $p), log in $LOG/app.log" || { cat "$LOG/app.log"; exit 1; } ;;
sim)
  t=$1; [ -f "$t" ] || { echo "usage: run.sh sim TRACE [--fake|--live|--trial ...]"; exit 2; }; shift; [ $# -gt 0 ] || set -- --fake --no-mic
  T3_SIM_TRACE=$t T3_SIM_OUT=${T3_SIM_OUT:-sim-out} THREET_DIR=${THREET_DIR:-$(mktemp -d)} exec "$BIN/threet-sim" "$@" ;;
stop)
  running || { echo "not running"; exit 0; }
  kill "$p"; for i in $(seq 60); do running || break; sleep 0.1; done
  if running; then echo "it did not leave within 6 s: ending it"; kill -9 "$p"; fi; tail -4 "$LOG/app.log" ;;
log) tail -n "${1:-40}" "$LOG/app.log" ;;
status) running && echo "running (pid $p)" || echo "not running"; readlink "$R/current" ;;
*) sed -n 2,9p "$0"; exit 2 ;;
esac
