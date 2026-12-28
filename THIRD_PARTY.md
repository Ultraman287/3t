# What 3T is built with

3T itself is under the [MIT licence](LICENSE). It is not made or endorsed by the makers of anything below.

## In the release archive
| Part | Where | Licence |
|---|---|---|
| [T3 Code](https://github.com/pingdotgg/t3code), its client library and types, Copyright (c) 2026 T3 Tools Inc. | inside `core/core.mjs` | MIT. The text, with those of every package that comes along, is in `core/THIRD_PARTY_LICENCES.txt` |
| [Node.js](https://nodejs.org) | `core/node`, the official program, unchanged | MIT and others, in `core/NODE_LICENCE` |
| [Blood](https://github.com/anomalyco/blood), its runtime and standard library, Copyright (c) 2026 Anomaly | inside the app | MIT, with notices of its own: `licences/blood` |
| [OpenXR](https://www.khronos.org/openxr/) headers, Copyright 2017-2025 The Khronos Group Inc. | compiled into the app; sources in `shim/include/openxr` | Apache-2.0 or MIT: `licences/openxr` |

T3's MIT licence covers its code, not its name or logo. This project uses the name only to say what it works with, and no logo.

## Used from the system, not shipped
The app links to the copies that SteamOS has: cairo (LGPL-2.1 or MPL-1.1), Pango and GLib (LGPL-2.1 or later), HarfBuzz (MIT), PipeWire (MIT), the Vulkan loader
(Apache-2.0), the C library (LGPL-2.1 or later). It loads zxing-cpp (Apache-2.0) to read QR codes, and starts bubblewrap, systemd and glycin's thumbnailer.

## Fetched only if you ask for it, from its maker, checked by hash
| Part | For | Licence |
|---|---|---|
| [Hex](https://github.com/anomalyco/hex) | dictation | MIT |
| [Parakeet Unified](https://huggingface.co/nvidia/parakeet-unified-en-0.6b) by NVIDIA, [converted](https://huggingface.co/handy-computer/parakeet-unified-en-0.6b-gguf) by handy-computer; Hex fetches it | dictation | NVIDIA Open Model License |
| Chrome Headless Shell by Google, from [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/) | pages | BSD-3-Clause and others, listed in its folder |
| [Tailscale](https://tailscale.com) | machines outside your network | BSD-3-Clause |
