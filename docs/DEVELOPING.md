# Developing

| Read | For |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | the map: which file does what, and which test covers it |
| [../SPEC.md](../SPEC.md) | the rules and limits that must stay true |
| [PROTOCOL.md](PROTOCOL.md) | the line between app and core |
| [DECISIONS.md](DECISIONS.md) | why it is built this way |
| [NAVIGATION.md](NAVIGATION.md), [PAGES.md](PAGES.md), [T3_REQUESTS.md](T3_REQUESTS.md) | groups, list and agents; pages; every way T3 asks for something |
| [../core/README.md](../core/README.md) | the core |

## Without a headset
You need Linux on x86-64, or Windows with WSL. On Ubuntu 24.04:
```
sudo apt install clang lld libglib2.0-dev libcairo2-dev libpango1.0-dev libpipewire-0.3-dev libvulkan-dev rsync
tools/sim.sh unit          the app's unit tests with the real C library
tools/sim.sh               the real app with invented threads, a scripted eye and hand; pictures in ./sim-out
tools/sim.sh do fixtures/sim/gallery/run.sh      a picture of every state of the interface
tools/core.sh fetch        once: T3's sources and packages at the pinned commit (2 GB)
tools/core.sh build|check|test       the core
tools/public_check.sh      nothing private in the tree
```
`tools/sim.sh` fetches Blood 0.0.22, headers and the headset's fonts once, checked by hash, into `~/3t-core`. The core needs Node 24: `tools/node.sh DIR` puts the
right one into a folder, for your PATH. `tools/test.sh` runs the app's tests with stubs in place of the C library, anywhere Blood runs.

Not covered without a headset: OpenXR, the compositor, real eyes, a microphone.

## With a headset
You need a headset in developer mode with SSH, and Blood 0.0.22 for arm64 as `~/3t/blood/tc/blood` on it. `tools/fsh` uses the host `frame` of your
SSH configuration; `tools/fsh.local` can name another way in. The app is compiled on the headset, the core on your computer.
```
tools/dev build      the core on your machine, the app on the headset (the first time fetches T3's packages, 2 GB)
tools/dev test       types and unit tests of the core, unit tests of the app
tools/dev demo       the real app and core on the headset, without an XR session, against two T3 servers it starts there with a
                     scripted agent: pairing, two machines, streaming, an approval, restarts, kills. About 4 minutes, with pictures
tools/dev gallery    a picture of every state of the interface
tools/deploy.sh [--no-xr]    build, check, install as ~/3t/current: the app, the core and Node, each by hash
```
More: `tools/test.sh` runs the app's unit tests without a headset. `tests/whole/run.sh OUT recordings` opens every recorded
session in the real app. `tools/sim.sh` runs the real app on your Linux or WSL and draws pictures, and
`tools/sim.sh do SCRIPT` runs the scripts under `tests` there, so most work needs no headset. `tools/score.sh` scores recorded gaze.
`tests/whole/run.sh OUT voice` speaks from a file, through Hex and a real T3 server, to the answer. `tests/web`, `tests/way`, `tests/routing`,
`tests/nav`, `tests/stability` and `tests/hostile` have a `run.sh` each, with what it does at its top. `tools/core.sh live` tests the core alone (`core/README.md`).

`tools/steam.sh` puts the app into the Steam library; words after it, such as `--act all`, are what it starts with. The extras can be installed from the computer too:
`tools/fsh 'bash -s install' < tools/hex.sh`, and the same with `tools/tailscale.sh` and `tools/web.sh`. If scanning a code fails, `tools/qr_probe.sh` builds a small program that tells why.
`--seconds N` ends the app by itself. `--no-mic "words"` never opens the microphone and "hears" those words instead.

Only one program may hold an XR session: `run.sh` takes `~/3t/xr.lock`. Builds happen in `~/3t/work`; only `tools/deploy.sh` and the installer change `~/3t/current`.

## A release
1. Raise the version in `core/package.json`. `tools/core.sh all`, `tools/build.sh --test`, and wear it.
2. `tools/release.sh 0.1.0` makes the archive, `install.sh` with the archive's hash inside, and `SHA256SUMS`, in `build/release`. It uploads nothing.
3. On a headset: `bash install.sh --archive 3t-0.1.0-linux-arm64.tar.xz`.
4. Make the release `v0.1.0` on GitHub and attach the three files. `install.sh update` looks at the newest one that is not a pre-release.

`tools/readme_pictures.sh` draws the pictures of the README, `tools/steam_art.sh` those for Steam.

## How well dictation knows names
`tools/voice` has the sentences; with 138 clips of three synthetic voices:

| | names right, before | after | word errors, before | after |
|---|---|---|---|---|
| technical sentences (`code.tsv`) | 26 of 72 | 65 of 72 | 31.6 % | 7.1 % |
| other sentences, kept back | 40 of 57 | 53 of 57 | 8.2 % | 5.8 % |
| everyday work (`corpus.tsv`) | 64 of 75 | 71 of 75 | 3.6 % | 2.9 % |
| ordinary sentences with words that sound alike | | | 1.9 % | 1.9 % |
