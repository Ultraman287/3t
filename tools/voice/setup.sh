#!/bin/bash
# On the headset, once, for tests only: offline voices that say corpus.tsv, into ~/3t/voice (about 500 MB). The app does not need them.
# Nothing is installed system-wide. Every download is checked against a recorded SHA-256. Then: make_corpus.sh ~/3t/work/voice/wav
set -e
V=~/3t/voice; G=https://github.com/k2-fsa/sherpa-onnx/releases/download
mkdir -p $V/{dl,tts/rt}
get() { # url sha256 target-dir
  local f=$V/dl/${1##*/}
  echo "$2  $f" | sha256sum -c --quiet >/dev/null 2>&1 || { curl -fsSL -o "$f" "$1"; echo "$2  $f" | sha256sum -c --quiet; }
  case $f in *.tar.bz2) local d=$3/$(basename "$f" .tar.bz2); [ -d "$d" ] || tar xjf "$f" -C "$3" ;; *) cp "$f" "$3" ;; esac
}
# The 1.x runtime still bundles espeak-ng, which these voices need.
get $G/v1.13.8/sherpa-onnx-v1.13.8-linux-aarch64-shared-cpu.tar.bz2 4e3734f82bc1379fd91f219f5869c7e9d03b7a4f7561907d8abca4849c51a789 $V/tts/rt
get $G/tts-models/kokoro-int8-en-v0_19.tar.bz2 c9f0dd393615805b0bab050c340834d5e684e732aec91c0e860cd30e982c08bd $V/tts
get $G/tts-models/vits-piper-en_GB-vctk-medium.tar.bz2 abafd35bdab0a72a3c6b947228ae3cccdf3624db83313c77d1abb5cbc75e1f64 $V/tts
echo "ready: $V"
