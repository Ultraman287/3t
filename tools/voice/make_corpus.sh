#!/bin/bash
# On the headset: synthesise corpus.tsv with offline voices into $1 (16 kHz mono s16). No microphone is used.
set -e
V=~/3t/voice; RT=$(echo $V/tts/rt/*-linux-*); OUT=${1:?out dir}; C=${2:-$(dirname "$0")/corpus.tsv}
K=$V/tts/kokoro-int8-en-v0_19; P=$V/tts/vits-piper-en_GB-vctk-medium; mkdir -p "$OUT"
say() { # voice sid id text
  local f="$OUT/$3.$1$2.wav"; [ -s "$f" ] && return
  if [ $1 = k ]; then a="--kokoro-model=$K/model.int8.onnx --kokoro-voices=$K/voices.bin --kokoro-tokens=$K/tokens.txt --kokoro-data-dir=$K/espeak-ng-data"
  else a="--vits-model=$P/en_GB-vctk-medium.onnx --vits-tokens=$P/tokens.txt --vits-data-dir=$P/espeak-ng-data"; fi
  $RT/bin/sherpa-onnx-offline-tts $a --num-threads=4 --sid=$2 --output-filename="$f.24k.wav" "$4" >/dev/null 2>&1
  ffmpeg -nostdin -loglevel error -y -i "$f.24k.wav" -ar 16000 -ac 1 -c:a pcm_s16le "$f"; rm "$f.24k.wav"
}
while IFS=$'\t' read -r id spoken ref terms; do
  for v in "k 1" "k 6" "k 9" "p 20"; do say $v $id "$spoken" </dev/null; done
done < <(tr -d '\r' < "$C")
