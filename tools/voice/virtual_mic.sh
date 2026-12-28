# Sourced by the tests. Makes a private source node, so tests hear generated speech and never the room.
# Sets TX_MIC_TARGET and $T (a RAM scratch folder); both go away with the script. Needs mic.c's no-fallback rule.
T=$(mktemp -d /dev/shm/t3f-mic.XXXX); mkfifo $T/in
pw-cli <$T/in >/dev/null 2>&1 & VMIC=$!
exec 9>$T/in
trap 'kill $VMIC 2>/dev/null || true; python3 -c "import shutil,sys;shutil.rmtree(sys.argv[1])" $T' EXIT
echo 'create-node adapter { factory.name=support.null-audio-sink node.name=t3f-test-mic media.class=Audio/Source/Virtual audio.position=[MONO] audio.rate=48000 priority.session=1 priority.driver=1 }' >&9
for i in $(seq 30); do pw-cli ls Node </dev/null | grep -q t3f-test-mic && break; sleep 0.1; done
pw-cli ls Node </dev/null | grep -q t3f-test-mic || { echo "no virtual source: stopping, so the room is never recorded"; exit 1; }
export TX_MIC_TARGET=t3f-test-mic
play() { # play WAV into the virtual source; returns once it is connected
  pw-cat -p --target 0 -P node.name=t3f-player "$1" &
  for i in $(seq 40); do pw-link t3f-player:output_MONO t3f-test-mic:input_MONO 2>/dev/null && return; sleep 0.05; done; return 1
}
export -f play
