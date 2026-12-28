#!/bin/bash
# The real app without a headset: builds it with shim/sim.c on Linux x86_64 (on Windows: in WSL) and replays a trace.
#
#   tools/sim.sh [TRACE] [app options]   pictures, timing.csv, summary.txt and app.log in ./sim-out (OUT=dir puts them elsewhere)
#                                        no TRACE: fixtures/sim/smoke.trace; no options: --fake --fake-sends --no-mic "some words"
#   tools/sim.sh unit [test options]     the app's unit tests with the real C library, such as  unit -k model
#   tools/sim.sh raster                  self-tests of raster.c and sim.c: plain, ASan, a demo with pictures
#   tools/sim.sh do SCRIPT [args]        runs a script made for the headset here: `tools/fsh` in it opens a shell on this machine.
#                                        do tests/whole/run.sh | do tests/routing/run.sh storm | do tests/stability/run.sh APP |
#                                        do fixtures/sim/gallery/run.sh. APP is '~/3t/work/next/out/threet-sim'
#   tools/sim.sh core                    only builds the core. An app with --live uses it
#
# Trace format: top of shim/sim.c. FAST=1 replays as fast as possible (repeatable, but threads and the core cannot keep up).
# SIZE=1600x1000 is the view, GRID=0 hides the grid, PANELS=1 adds a picture of each panel, LIMIT=50 the time limit in seconds.
# DATA=keep lets the app keep its state from one run to the next. MODE=--release builds optimised.
#
# Everything lies in $T3_SIM_HOME (default ~/3t-core): sysroot/ is fetched once, checked by hash, without root: Blood, C headers,
# the headset's own fonts. sim/<checkout>/ belongs to one checkout, so several can work at once. What this cannot show: OpenXR,
# the compositor, real eyes, a microphone, and time as the headset takes it.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
if [ "$(uname -s)" != Linux ]; then
  args=(); for a in "$@"; do case $a in /[a-zA-Z]/*) a=/mnt/${a:1} ;; esac; args+=("$a"); done
  export WSLENV="${WSLENV:-}:OUT:FAST:SIZE:GRID:PANELS:LIMIT:DATA:MODE:T3_SIM_HOME:THREET_CACHE:MINUTES:TX_DEBUG" MSYS_NO_PATHCONV=1
  exec wsl.exe -e bash "/mnt${root}/tools/sim.sh" "${args[@]}"
fi
[ "$(uname -m)" = x86_64 ] || { echo "sim.sh: for x86_64; on the headset use tools/build.sh" >&2; exit 1; }
H=${T3_SIM_HOME:-$HOME/3t-core}; S=$H/sysroot
D=$H/sim/$(basename "$root"); src=$D/src   # short: tests put sockets below it, and their names must stay under 108 bytes
SYSROOT=2   # raise it when setup changes

get() { # get SHA256 URL: into $S/dl
  local f; f=$S/dl/$(basename "$2")
  echo "$1  $f" | sha256sum -c --quiet >/dev/null 2>&1 && return
  curl -fsSL --retry 3 -m 600 -o "$f.part" "$2" && echo "$1  $f.part" | sha256sum -c --quiet && mv "$f.part" "$f"
}
# The headset's fonts: the same packages in the same version. Unpacked by Node, because zstd may be missing.
fonts() {
  local sum path f
  while read -r sum path; do
    f=$(basename "$path"); [ -e "$S/fonts/$f.ok" ] && continue
    mkdir -p "$S/dl" "$S/fonts"; get "$sum" "https://archive.archlinux.org/packages/$path"
    "$S/node/node" -e 'require("fs").createReadStream(process.argv[1]).pipe(require("zlib").createZstdDecompress()).pipe(process.stdout)' "$S/dl/$f" | tar -xf - -C "$S/fonts" usr
    touch "$S/fonts/$f.ok"
  done <<'P'
cef4521ee967c23d6bfcd3407bacc2c0c9d8bdc3ebe61b9872ae7f3f792207e5 n/noto-fonts/noto-fonts-1%3A2026.03.01-1-any.pkg.tar.zst
34db08b3f09570154158648b81304bbdb9991178d8da22de096d95968e836d65 n/noto-fonts-emoji/noto-fonts-emoji-1%3A2.051-1-any.pkg.tar.zst
bab25db69704a9055a7b5f608a6ec921ea0b15aa54e1e35ae4d83aa1c0970662 n/noto-fonts-cjk/noto-fonts-cjk-20240730-1-any.pkg.tar.zst
904cbccfe62034a1d4f399915ac9a4f0ac7f450a32529facbaf69d1e36e3698f a/adwaita-fonts/adwaita-fonts-50.0-1-any.pkg.tar.zst
1759282d1f019812c70b5ce6929efa05f0654b99a7244a1518d84d6b6dd09a39 t/ttf-hack/ttf-hack-3.003-7-any.pkg.tar.zst
P
}
setup() {
  [ "$(cat "$S/ready" 2>/dev/null)" = $SYSROOT ] && return
  mkdir -p "$S/dl"; exec 8>"$S/lock"; flock 8
  [ "$(cat "$S/ready" 2>/dev/null)" = $SYSROOT ] && return
  echo "fetching the toolchain and fonts, once" >&2
  rm -rf "${S:?}"/{blood,usr,lib,pc,bin,fonts,etc}
  mkdir -p "$S"/{blood,usr,lib,pc,bin,fonts,etc,cache}
  bash "$root/tools/node.sh" "$S/node"
  get f2189452575967f00d754e8a9c67dc6a915f9d8e8110b65514dcf52547e20b7b https://github.com/anomalyco/blood/releases/download/v0.0.22/blood-0.0.22-linux-x86_64.tar.gz
  tar -xzf "$S/dl/blood-0.0.22-linux-x86_64.tar.gz" -C "$S/blood"
  local u=https://snapshot.ubuntu.com/ubuntu/20261220T000000Z/pool/main sum path
  while read -r sum path; do get "$sum" "$u/$path"; dpkg-deb -x "$S/dl/$(basename "$path")" "$S/usr"; done <<'P'
c4c8316f63164997794fa3adf446421c5b4401d1d24aa662e35d9d25888838f0 p/pango1.0/libpango1.0-dev_1.52.1+ds-1ubuntu0.24.04.1_amd64.deb
05d0ccb271a557d30a665d9f5f1420e9e60df02f49cfe4f8917674e218e5bb3c c/cairo/libcairo2-dev_1.18.0-3build1_amd64.deb
01b6127c34e4282d3db0fdaef8cf26f98d722a6ca5c2725b980c4f93b6befa1a h/harfbuzz/libharfbuzz-dev_8.3.0-2ubuntu0.1_amd64.deb
dd512109d33b182387be40cfe2b68b912b14f0753ba2a0769ca1950de0713a28 f/freetype/libfreetype-dev_2.13.2+dfsg-1ubuntu0.2_amd64.deb
7948f3037b39d8bc751dc6104ff490c2d2f1b145d2969227ba591ceb917f9f05 f/fontconfig/libfontconfig-dev_2.15.0-1.1ubuntu2_amd64.deb
c6d3e5f737f56d86d441ed466db4ec78bee319e685024a624629a14470d5f4f3 f/fribidi/libfribidi-dev_1.0.13-3build1_amd64.deb
1a0267989f02a8729cdb4df36d9acf3a5ac1a525200d428baffe8961ccb0e0ba p/pipewire/libpipewire-0.3-dev_1.0.5-1ubuntu3.3_amd64.deb
93a60e7656fb35c97a78159fd0556842c62c2d8b9aff096009f9a20c64c1f272 p/pipewire/libspa-0.2-dev_1.0.5-1ubuntu3.3_amd64.deb
225786f83ecb81075b820652038e20f38ae8f72a9787b766c4e0aa1bd7dfead8 p/pipewire/libpipewire-0.3-0t64_1.0.5-1ubuntu3.3_amd64.deb
9577a2c5379372ca8231e700728390fa7d4991a0d8c6484ad83da849c728e76e v/vulkan-loader/libvulkan-dev_1.3.275.0-1build1_amd64.deb
P
  # Libraries: this machine's own, under the names a linker wants. PipeWire comes along, because mic.c is part of the program.
  local l=/usr/lib/x86_64-linux-gnu n
  cp -P "$S/usr$l"/libpipewire-0.3.so.0* "$S/lib/"; ln -s libpipewire-0.3.so.0 "$S/lib/libpipewire-0.3.so"
  for n in pangocairo-1.0.so.0 pango-1.0.so.0 cairo.so.2 harfbuzz.so.0 gobject-2.0.so.0 glib-2.0.so.0 vulkan.so.1; do
    [ -e "$l/lib$n" ] || { echo "sim.sh: this Linux has no lib$n" >&2; exit 1; }
    ln -s "$l/lib$n" "$S/lib/lib${n%.so*}.so"
  done
  # pkg-config files of our own: the real ones want the headers of everything below them.
  [ -e "$l/glib-2.0/include/glibconfig.h" ] || { echo "sim.sh: needs the package libglib2.0-dev" >&2; exit 1; }
  local i=$S/usr/usr/include
  local c="-I$i/pango-1.0 -I$i/cairo -I$i/harfbuzz -I$i/freetype2 -I$i/fribidi -I$i -I/usr/include/glib-2.0 -I$l/glib-2.0/include"
  pc() { printf 'Name: %s\nDescription: %s\nVersion: 1\nCflags: %s\nLibs: -L%s -Wl,-rpath,%s %s\n' "$1" "$1" "$2" "$S/lib" "$S/lib" "$3" > "$S/pc/$1.pc"; }
  pc pangocairo "$c" "-lpangocairo-1.0 -lpango-1.0 -lharfbuzz -lgobject-2.0 -lglib-2.0 -lcairo"
  pc cairo "$c" -lcairo
  pc libpipewire-0.3 "-I$i/pipewire-0.3 -I$i/spa-0.2" -lpipewire-0.3
  fonts
  mkdir "$S/etc/conf.d"
  cp /usr/share/fontconfig/conf.avail/{10-hinting-slight,10-scale-bitmap-fonts,10-yes-antialias,11-lcdfilter-default,30-metric-aliases,40-nonlatin,45-generic,45-latin,48-spacing,49-sansserif,60-generic,60-latin,65-nonlatin,80-delicious,90-synthetic}.conf "$S/etc/conf.d/"
  cp "$S"/fonts/usr/share/fontconfig/conf.avail/*noto-{sans,serif}.conf "$S/etc/conf.d/"
  cat > "$S/etc/fonts.conf" <<X
<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig><dir>$S/fonts/usr/share/fonts</dir><include>$S/etc/conf.d</include><cachedir>$S/cache/fonts</cachedir></fontconfig>
X
  # Clang: Blood compiles with it. The library folder is named here, so that every manifest links as it is.
  local cl cb; cl=$(command -v clang || ls "$HOME"/.local/opt/blood-clang/usr/bin/clang-[0-9]* 2>/dev/null | head -1) || true
  [ -n "$cl" ] || { echo "sim.sh: needs clang 16 or later in PATH" >&2; exit 1; }
  cb=$(dirname "$cl")
  printf '#!/bin/sh\nexport LD_LIBRARY_PATH="%s/../lib/x86_64-linux-gnu"\nexec "%s" -Wno-unused-command-line-argument "-L%s" "-Wl,-rpath,%s" "$@"\n' "$cb" "$cl" "$S/lib" "$S/lib" > "$S/bin/cc-blood"
  printf '#!/bin/sh\nexport BLOOD_CC="%s/bin/cc-blood" BLOOD_LD=lld PATH="%s:$PATH"\nexec "%s/blood/blood" "$@"\n' "$S" "$cb" "$S" > "$S/bin/blood"
  chmod +x "$S"/bin/*
  echo $SYSROOT > "$S/ready"; flock -u 8
}
# The checkout is copied: Linux builds much faster on its own disk, and the checkout stays clean.
mirror() {
  mkdir -p "$src" "$D"/{out/core,build,cache,state,tmp,h/3t/blood/tc,h/3t/work/next,h/3t/work/core}
  [ "$(cat "$D/from" 2>/dev/null || echo "$root")" = "$root" ] || { echo "sim.sh: $D belongs to $(cat "$D/from"); rename this checkout" >&2; exit 1; }
  echo "$root" > "$D/from"
  rsync -a --delete --exclude=/shim/build --exclude=/tools/fsh --exclude=/tools/fsh.local --exclude=node_modules \
    "$root"/{package.blood,app,shim,tools,core,tests,fixtures} "$src/"
  # The headset's folders, as scripts written for it expect them.
  cat > "$src/tools/fsh" <<X
#!/bin/bash
# Written by tools/sim.sh: "the headset" is this machine, with a home of its own.
export HOME='$D/h' PATH='$D/h/bin':"\$PATH"; cd
if [ \$# -eq 0 ]; then exec bash -s; else exec bash -c "\$*"; fi
X
  # Those scripts keep to three of the headset's cores. Here several checkouts would crowd onto the same three.
  mkdir -p "$D/h/bin" "$H/server"; printf '#!/bin/sh\nshift 2; exec "$@"\n' > "$D/h/bin/taskset"
  chmod +x "$src/tools/fsh" "$D/h/bin/taskset"
  ln -sfn "$S/bin/blood" "$D/h/3t/blood/tc/blood"; ln -sfn "$D/out" "$D/h/3t/work/next/out"; ln -sfn "$H/server" "$D/h/3t/work/core/server"
}
library() { # the same sources with the other backend, without Vulkan
  make -s -C "$src/shim" -j8 build/libtx_sim.a
  rsync -a --delete "$src"/{app,shim,fixtures} "$D/build/"
  sed 's/"tx_xr"/"tx_sim"/; s/"vulkan", //' "$src/package.blood" > "$D/build/package.blood"
}
build() {
  library
  (cd "$D/build" && "$S/bin/blood" build ${MODE:---dev} -o "$D/out/threet-sim.bin") >&2
  # Tests start the program with an empty environment; it still has to find the fonts.
  printf '#!/bin/sh\nexport FONTCONFIG_FILE="${FONTCONFIG_FILE:-%s}"\nexec "%s" "$@"\n' "$S/etc/fonts.conf" "$D/out/threet-sim.bin" > "$D/out/threet-sim"
  chmod +x "$D/out/threet-sim"
}
core() {
  [ -s "$D/out/core/core.mjs" ] && [ -z "$(find "$src/core" "$src/tools/core.sh" -newer "$D/out/core/core.mjs" -print -quit)" ] && return
  # T3's packages are shared, the folder where the core is put together is not.
  local c=${THREET_CACHE:-$H/frame-cache} n; mkdir -p "$D/frame-cache" "$c"
  ls "$c"/t3-*/.fetched >/dev/null 2>&1 || PATH=$S/node:$PATH THREET_CACHE=$c bash "$src/tools/core.sh" fetch >&2
  for n in "$c"/{tools,t3-*}; do ln -sfn "$n" "$D/frame-cache/${n##*/}"; done
  PATH=$S/node:$PATH THREET_CACHE=$D/frame-cache THREET_OUT=$D/out/core bash "$src/tools/core.sh" build >&2
  cp -u "$S/node/node" "$S/node/NODE_LICENCE" "$D/out/core/"; install -m 755 "$src/core/run" "$D/out/core/run"; touch "$D/out/core/core.mjs"
}

what=${1:-}; case $what in -h|--help|help) sed -n 2,21p "$0"; exit ;; esac
setup; fonts; mkdir -p "$D"; exec 9>"$D/lock"; flock 9   # one build or run at a time in one checkout
mirror
export PKG_CONFIG_PATH=$S/pc FONTCONFIG_FILE=$S/etc/fonts.conf XDG_CACHE_HOME=$D/cache XDG_STATE_HOME=$D/state TMPDIR=$D/tmp
case $what in
unit) shift; library; cd "$D/build"; exec "$S/bin/blood" test "$@" ;;
core) core; echo "$D/out/core/core.mjs" ;;
do)
  shift; build; core; script=${1:?which script}; shift
  [ -e "$src/$script" ] || { echo "sim.sh: no $script in this checkout" >&2; exit 2; }
  exec 9>&-; exec bash "$src/$script" "$@" ;;
raster)
  mkdir -p "$D/raster"; cd "$D/raster"
  F="-std=gnu11 -g -Wall -Wextra -DTX_SIM_TEST $src/shim/raster.c $src/shim/sim.c $(pkg-config --cflags --libs pangocairo) -lm -lpthread"
  gcc -O2 -o test $F & gcc -O1 -fsanitize=address,undefined -fno-omit-frame-pointer -o test-asan $F; wait $!
  cat > trace.txt <<'T'
0     gaze=0,0
200   shot=1-reader
300   gaze=-28,13 note=look
400   shot=2-look
420   down=select
460   down=
600   gaze=28,0 shot=3-opened
700   scroll=-1 gaze=0,0
1000  scroll=0 shot=4-scrolled
1100  fov=30 head=-20,5 shot=5-zoom
1200  fov=84 head=15,-5,0.2,0.1,0.3 aim_r=20,-10,0.2,-0.4,-0.1 gaze=off shot=6-moved
1300  down=recenter
1350  shot=7-recentred
T
  export T3_SIM_FAST=1 T3_SIM_TRACE=trace.txt T3_SIM_OUT=out
  echo "== plain"; timeout 50 ./test; echo "== asan"; ASAN_OPTIONS=detect_leaks=1 timeout 50 ./test-asan
  echo "== demo"; timeout 50 ./test demo; echo "== demo, real time"; T3_SIM_FAST=0 T3_SIM_OUT=out-rt timeout 50 ./test demo
  cd "$OLDPWD"; mkdir -p "${OUT:-sim-out}"; cp -r "$D/raster/out/." "${OUT:-sim-out}/"; echo "pictures in ${OUT:-sim-out}" ;;
*)
  trace=$src/fixtures/sim/smoke.trace
  if [ -f "$what" ]; then trace=$what; shift
  elif [ -n "$what" ] && [ "${what#-}" = "$what" ]; then echo "sim.sh: no trace $what" >&2; exit 2; fi
  [ $# -gt 0 ] || set -- --fake --fake-sends --no-mic "some words"
  build; case " $* " in *" --live "*) core ;; esac
  # A folder for each run, so that nothing old is mistaken for a new picture. The last one stays.
  out=${OUT:-sim-out}; mkdir -p "$out"; run=$D/run; rm -rf "${run:?}"; mkdir -p "$run/pictures"
  data=$run/data; [ "${DATA:-}" != keep ] || data=$D/data
  mkdir -p "$data"; cp "$trace" "$run/trace.txt"; code=0
  (cd "$run" && exec env HOME="$D/h" THREET_DIR="$data" T3_SIM_TRACE=trace.txt T3_SIM_OUT=pictures T3_SIM_FAST="${FAST:-0}" T3_SIM_SIZE="${SIZE:-1600x1000}" \
    T3_SIM_GRID="${GRID:-1}" T3_SIM_PANELS="${PANELS:-0}" timeout "${LIMIT:-50}" "$D/out/threet-sim" "$@") >"$run/app.log" 2>&1 || code=$?
  cp -r "$run/pictures/." "$run/app.log" "$out/"; cat "$run/app.log"; [ $code = 0 ] || echo "app exit code $code" >&2
  echo "pictures in $out"; exit $code ;;
esac
