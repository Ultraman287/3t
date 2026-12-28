#!/bin/bash
# Films what the wearer sees, for a demo, into ./recordings on this PC.   tools/record.sh start [--eyes lines|point] [--voice] | stop
#   --eyes   SteamVR's own drawing of where the eyes look, as in its developer settings. It is switched off again at the end.
#   --voice  the microphone too, on a track of its own, for the whole time. Without it only the headset's sound is recorded.
# The film shows the room as well when the headset does. It stops by itself after ten minutes. Nothing is kept on the headset.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd); D='$HOME/3t/work/film'
node_say() { # sends one message to SteamVR's compositor
  cat <<J
const ws = new WebSocket("ws://127.0.0.1:27062", { headers: { origin: "http://127.0.0.1:27062" } });
ws.onopen = () => { ws.send("mailbox_open threet_film"); ws.send('mailbox_send vrcompositor_mailbox {"type":"set_eye_tracking_debug_mode","mode":"$1"}'); setTimeout(() => process.exit(), 500); };
ws.onerror = () => { console.error("SteamVR does not answer"); process.exit(1); };
J
}
case ${1:-} in
start)
  shift; eyes= voice=
  while [ $# -gt 0 ]; do case $1 in --eyes) case ${2:-} in lines) eyes=1 ;; point) eyes=2 ;; *) sed -n 2,5p "$0"; exit 2 ;; esac; shift ;; --voice) voice=1 ;; *) sed -n 2,5p "$0"; exit 2 ;; esac; shift; done
  [ -z "$eyes" ] || node_say "$eyes" | "$here/tools/fsh" '~/3t/current/core/node -'
  "$here/tools/fsh" "D=$D VOICE=$voice bash -s" <<'S'
mkdir -p "$D"; chmod 700 "$D"; cd "$D"
[ ! -f pid ] || ! kill -0 "$(cat pid)" 2>/dev/null || { echo "already filming"; exit 1; }
rm -f film.mkv film.log; export XDG_RUNTIME_DIR=/run/user/$(id -u)
sound=(-thread_queue_size 1024 -f pulse -i "$(pactl get-default-sink).monitor"); map=(-map 0:v -map 1:a)
[ -z "$VOICE" ] || { sound+=(-thread_queue_size 1024 -f pulse -i "$(pactl get-default-source)"); map+=(-map 2:a); }
setsid nohup nice -n 5 taskset -c 5-7 ffmpeg -hide_banner -y -thread_queue_size 64 -f v4l2 -use_wallclock_as_timestamps 1 -i /dev/video99 "${sound[@]}" "${map[@]}" \
  -t 600 -r 60 -c:v libx264 -preset ultrafast -crf 18 -pix_fmt yuv420p -c:a aac -b:a 192k film.mkv >film.log 2>&1 </dev/null &
echo $! >pid; sleep 2; kill -0 "$(cat pid)" 2>/dev/null && echo "filming" || { tail -5 film.log; rm -f pid; exit 1; }
S
  ;;
stop)
  "$here/tools/fsh" "cd $D && p=\$(cat pid) && { kill -INT \$p 2>/dev/null; for i in \$(seq 40); do kill -0 \$p 2>/dev/null || break; sleep 0.25; done; rm -f pid; grep -E '^frame=' film.log | tr '\r' '\n' | tail -1; }"
  node_say 0 | "$here/tools/fsh" '~/3t/current/core/node -' || true
  mkdir -p "$here/recordings"; to=$here/recordings/$(date +%Y%m%d-%H%M%S).mkv
  "$here/tools/fsh" "cat $D/film.mkv" >"$to.part"
  [ "$("$here/tools/fsh" "stat -c %s $D/film.mkv")" = "$(stat -c %s "$to.part")" ] || { echo "the copy is not whole; the film is still on the headset" >&2; exit 1; }
  mv "$to.part" "$to"; "$here/tools/fsh" "rm -f $D/film.mkv"; echo "$to" ;;
*) sed -n 2,5p "$0"; exit 2 ;;
esac
