#!/bin/bash
# Called by on_headset.sh: the Blood wrapper against the real library, simulator and browser.
echo "== blood"; B=$HOME/3t/blood/tc/blood
D=$HOME/3t/work/web; W=$D/blood; rm -rf "$W/app"; mkdir -p "$W"/{app,lib,cache,state,tmp}
export XDG_CACHE_HOME=$W/cache XDG_STATE_HOME=$W/state TMPDIR=$W/tmp T3_SIM_FAST=0
cp "$D"/src/app/src/{web/web,tx/tx}.blood "$D"/src/tests/web/panel.blood "$W/app/"; cp "$D/build/libtx_sim.a" "$W/lib/"
cat > "$W/package.blood" <<'E'
Package {
    name: "webpanel"
    src: "app"
    entry: "threet.webpanel.main"
    ffi: Ffi { symbols: ["tx_*"], common: Link { lib_dirs: ["lib"], libs: ["tx_sim", "pangocairo-1.0", "cairo", "pango-1.0", "harfbuzz", "gobject-2.0", "glib-2.0", "pipewire-0.3", "vulkan", "dl", "m", "pthread"] } }
}
E
cd "$W" && timeout 50 "$B" build --dev -o panel 2>&1 | tail -20 && cp "$FIXTURES/controls.html" "$FIXTURES/theme.json" . && timeout 30 ./panel
