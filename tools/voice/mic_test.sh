#!/bin/bash
# On the headset: mic.c against a private virtual source fed with generated speech. The real microphone is never opened.
# usage: mic_test.sh SHIM_DIR SPEECH.wav
set -e
S=$1; W=$2; H=$(dirname "$0"); . $H/virtual_mic.sh
gcc -O1 -g -fsanitize=address,undefined -Wall -Wextra -Wno-missing-field-initializers -I$S $H/mic_test.c $S/mic.c -o $T/mt $(pkg-config --cflags --libs libpipewire-0.3) -lm -lpthread
export LSAN_OPTIONS=detect_leaks=0
$T/mt virtual $W $T/out.wav | tee $T/log || true
grep -q '^ok' $T/log
