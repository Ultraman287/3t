#!/bin/bash
# Builds tools/qr_probe.c on the headset, as ~/3t/work/way/qr_probe. It never runs it: the program opens a camera, so it needs the
# consent of the wearer. What it prints is described at the top of the source.   tools/qr_probe.sh
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
tar -C "$here" -cf - tools/qr_probe.c shim/qr.c shim/tx.h | "$here/tools/fsh" 'set -e; W=$HOME/3t/work/way; mkdir -p $W/probe; tar -C $W/probe -xf -
nice -n 19 gcc -O2 -std=gnu11 -D_GNU_SOURCE -Wall -Wextra $W/probe/tools/qr_probe.c -o $W/qr_probe.new -ldl -lpthread -lm; mv $W/qr_probe.new $W/qr_probe; ls -l $W/qr_probe'
