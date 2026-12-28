#!/bin/bash
# The whole app on the headset, without an XR session: real app, core and Node of the last tools/build.sh.
#   tests/whole/run.sh [out] [whole|acting|family|pages|recordings|voice] [name of one test]     default: all but voice, pictures in ./whole-out
# "whole" starts two T3 servers of its own on the headset's loopback, with empty data folders and a scripted agent, and ends
# them. T3 comes from its release, checked by hash, into ~/3t/work/core/server. No other machine takes part.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd); out=${1:-whole-out}; what=${2:-}; name=${3:-}
"$root/tools/fsh" 'mkdir -p ~/3t/work/next/src && cd ~/3t/work/next/src && rm -rf tests core fixtures && tar -xf -' < <(tar -C "$root" -cf - tests core fixtures tools/web.sh)
code=0
"$root/tools/fsh" <<EOF || code=$?
set -euo pipefail
W=\$HOME/3t/work/next; S=\$HOME/3t/work/core/server; V=0.1.19-nightly.20261226.6846
case \$(uname -m) in x86_64) A=x64 SUM=70f1ce47f5992679adf6ea3b98bf2f9fa499a24ad7480cea436f9e4cedec9cca ;; *) A=arm64 SUM=66ceaa7515238059a74db86bb95ecba22ad1021908006f35976183f5105f770e ;; esac
A=t3-\$V-linux-\$A.tar.gz
if [ ! -x \$S/versions/\$V/t3 ]; then
  mkdir -p \$S/versions/\$V; cd \$S
  curl -fsSLO https://github.com/pingdotgg/t3code/releases/download/v\$V/\$A
  echo "\$SUM  \$A" | sha256sum -c --quiet && tar -xzf \$A -C versions/\$V --strip-components=1; rm \$A
fi
# A test that is cut off leaves its programs behind. They are ours if they were started with a folder of this test.
sweep() { for p in \$(grep -lszE "(HOME|TMPDIR|THREET_DIR)=\$W/whole/" /proc/[0-9]*/environ | cut -d/ -f3); do [ \$p = \$\$ ] || kill -9 \$p 2>/dev/null || true; done; }
sweep; rm -rf \$W/whole; mkdir -p \$W/whole/tmp; cd \$W/src/tests/whole
case " $what " in *" voice "*)   # generated speech, and never the real microphone
  export XDG_RUNTIME_DIR=/run/user/\$(id -u) ONE=\${ONE:-\$HOME/3t/work/voice/wav/t01.k1.wav} TWO=\${TWO:-\$HOME/3t/work/voice/wav/t07.k1.wav} LAST1=\${LAST1:-again} LAST2=\${LAST2:-file}
  . \$W/src/tools/voice/virtual_mic.sh ;;
esac
export APP=\$W/out/threet-sim PICTURES=\$W/whole T3_SERVER=\$S/versions/\$V/t3 TMPDIR=\$W/whole/tmp
# Pages need the browser. It is not fetched here: without it the pictures show the offer to do so.
B=\$HOME/3t/work/html/arm64/chrome-headless-shell-linux-arm64
if [ -d \$B ]; then export T3_WEB_DIR=\$W/whole/web; mkdir -p \$T3_WEB_DIR; ln -s \$B \$T3_WEB_DIR/\$(sed -n 's/^VERSION=//p' \$W/src/tools/web.sh); fi
files=; for f in ${what:-whole acting family pages recordings}; do files="\$files \$f.test.ts"; done
code=0
timeout ${LIMIT:-900} nice -n 19 taskset -c 0-2 \$W/out/core/node --test --test-concurrency=1 --test-reporter=spec ${name:+--test-name-pattern $(printf %q "$name")} \$files || code=\$?
export -n TMPDIR; sweep; exit \$code
EOF
mkdir -p "$out"; "$root/tools/fsh" 'cd ~/3t/work/next/whole && rm -rf tmp web && tar -cf - .' | tar -C "$out" -xf -
echo "pictures in $out"; exit $code
