#!/bin/bash
# Films what the wearer sees, for a demo, into ./recordings on this PC.   tools/record.sh start [--eye-cameras] [--eyes lines|point] [--voice] | stop
#   --eye-cameras   a second film, of your eyes, from the cameras that follow them (tools/eye_film.py). It starts with the first one.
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
  shift; eyes= voice= cams=
  while [ $# -gt 0 ]; do case $1 in --eyes) case ${2:-} in lines) eyes=1 ;; point) eyes=2 ;; *) sed -n 2,6p "$0"; exit 2 ;; esac; shift ;; --voice) voice=1 ;; --eye-cameras) cams=1 ;; *) sed -n 2,6p "$0"; exit 2 ;; esac; shift; done
  [ -z "$eyes" ] || node_say "$eyes" | "$here/tools/fsh" '~/3t/current/core/node -'
  [ -z "$cams" ] || "$here/tools/fsh" "mkdir -p $D && cat > $D/eye_film.py" <"$here/tools/eye_film.py"
  "$here/tools/fsh" "D=$D VOICE=$voice CAMS=$cams bash -s" <<'S'
mkdir -p "$D"; chmod 700 "$D"; cd "$D"
export XDG_RUNTIME_DIR=/run/user/$(id -u)
! systemctl --user -q is-active threet-film || { echo "already filming"; exit 1; }
rm -f film.mkv film.log sound.mka sound.log eyes.mkv eyes.log times
run() { n=$1; shift; systemd-run --user --quiet --collect --unit "threet-$n" -p WorkingDirectory="$PWD" -p StandardOutput="file:$PWD/$n.log" -p StandardError="file:$PWD/$n.log" nice -n 5 taskset -c 5-7 "$@"; }
sound=(-f pulse -i "$(pactl get-default-sink).monitor"); map=(-map 0:a)
[ -z "$VOICE" ] || { sound+=(-thread_queue_size 1024 -f pulse -i "$(pactl get-default-source)"); map+=(-map 1:a); }
# Two programs: in one, ffmpeg lets the picture wait for the sound, which comes in ten pieces a second, and so do the pictures then.
run film ffmpeg -hide_banner -y -thread_queue_size 64 -f v4l2 -use_wallclock_as_timestamps 1 -i /dev/video99 \
  -t 600 -r 60 -c:v libx264 -preset ultrafast -crf 18 -pix_fmt yuv420p film.mkv
run sound ffmpeg -hide_banner -y -thread_queue_size 1024 "${sound[@]}" "${map[@]}" -t 600 -c:a aac -b:a 192k sound.mka
[ -z "$CAMS" ] || run eyes python3 -I eye_film.py eyes.mkv 600
sleep 4; [ -z "$CAMS" ] || cat eyes.log
tr '\r' '\n' <film.log | grep -E '^frame=' | tail -1 | awk '{ gsub(/= */, "="); for (i = 1; i <= NF; i++) { split($i, a, "="); v[a[1]] = a[2] } if (v["frame"]) printf "%.0f new pictures a second (few while nothing moves or nobody wears it)\n", 60 * (v["frame"] - v["dup"]) / v["frame"] }'
systemctl --user -q is-active threet-film && echo "filming" || { tail -5 film.log; exit 1; }
S
  ;;
stop)
  said=$("$here/tools/fsh" "D=$D bash -s" <<'S'
cd "$D"; export XDG_RUNTIME_DIR=/run/user/$(id -u)
for n in eyes film sound; do systemctl --user kill --kill-whom=main -s INT threet-$n 2>/dev/null || true; done
for i in $(seq 80); do systemctl --user -q is-active threet-film || systemctl --user -q is-active threet-eyes || systemctl --user -q is-active threet-sound || break; sleep 0.25; done
tr '\r' '\n' <film.log | grep -E '^frame=' | tail -1
start() { grep -oE 'start: [0-9.]+' "$1.log" | head -1 | cut -d' ' -f2; }
echo "film $(start film)"; echo "sound $(start sound)"; [ ! -f eyes.log ] || sed -n 's/^started /eyes /p;$p' eyes.log
S
  )
  echo "$said"
  node_say 0 | "$here/tools/fsh" '~/3t/current/core/node -' || true
  mkdir -p "$here/recordings"; to=$here/recordings/$(date +%Y%m%d-%H%M%S)
  for f in film sound eyes; do
    e=mkv; [ $f != sound ] || e=mka; size=$("$here/tools/fsh" "stat -c %s $D/$f.$e 2>/dev/null || true"); [ -n "$size" ] || continue
    "$here/tools/fsh" "cat $D/$f.$e" >"$to-$f.part"
    [ "$size" = "$(stat -c %s "$to-$f.part")" ] || { echo "the copy of $f is not whole; it is still on the headset" >&2; exit 1; }
    mv "$to-$f.part" "$to-$f.$e"; "$here/tools/fsh" "rm -f $D/$f.$e"
  done
  # Everything on the film's clock: the sound becomes part of it, and what the eyes are off by is in their name's text file.
  late() { awk -v n="$1" '$1 == "film" { f = $2 } $1 == n { x = $2 } END { printf "%.3f", x - f }' <<<"$said"; }
  ffmpeg -loglevel error -y -i "$to-film.mkv" -itsoffset "$(late sound)" -i "$to-sound.mka" -map 0:v -map 1:a -c copy "$to-both.mkv" && mv "$to-both.mkv" "$to-film.mkv" && rm -f "$to-sound.mka"
  echo "$to-film.mkv"; [ ! -f "$to-eyes.mkv" ] || { echo "the eyes start $(late eyes) s after the film" | tee "$to-eyes.txt"; echo "$to-eyes.mkv"; } ;;
*) sed -n 2,6p "$0"; exit 2 ;;
esac
