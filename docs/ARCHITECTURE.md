# Architecture

Six cards, threads and groups of them, surround a list of everything, or the thread that is open. You look at a card, row or key and press to open it, or hold a button and speak to a thread. On the headset run two processes, the app and its core:

```
 T3 servers --T3's own protocol--> core (Node) --one JSON object per line, socket pair--> app (Blood) --tx.h--> shim (C)
                                   core/src        docs/PROTOCOL.md                        app/src               |- xr.c   the headset
                                   holds logins    starts, watches, restarts the core <----'  |                  |- sim.c  no headset
                                                                                              `--HTTP--> Hex     `- core.c starts the core
```

**The core** runs T3's own `client-runtime`, pinned to a commit, and maps what it knows to the protocol. It keeps logins and cached
rows, bounds everything, and slows down when the app does. It asks T3 for reading only,
unless it was started with `--act`: then it also writes, each action recorded on disk before it leaves (`core/src/acts.ts`).

**Pages** that agents publish run in a browser of their own, in a sandbox that holds one page and nothing of ours. Its only way out is a second
Node process (`core/src/proxy.ts`), started by the shim, that connects to public addresses and refuses the rest: `docs/PAGES.md`.

**The app** starts `core/run`, which lies beside its own program, with one end of a socket pair as descriptor 3. If the core ends, hangs for 15 s
or breaks the protocol, the app starts another. If the app ends, even by `kill -9`, the core ends with it.

**One frame.** `app/src/app/app.blood` runs these steps in order:

1. Read input, head and gaze from the shim (`tx`).
2. Messages of the core and results of speech arrive as `Event`s.
3. `targeting` turns gaze into a highlight and, on a press, a lock or a question.
4. A press is offered to `ui` first, which owns what the centre and the foot hold: rows, keys, a sheet, a page. What it leaves goes to the model.
5. `model/reduce.blood` takes the state and an event, changes the state, and returns `Effect`s. It does no I/O.
6. The app carries out the effects: messages to the core, recording, saving.
7. `ui` draws the panels whose content changed. The shim submits the frame.

| If you want to change | Look in | Try it with |
|---|---|---|
| What a press or a message does | `app/src/model/` (its `README.md` lists the parts) | `tools/test.sh -k model` |
| Which card a look picks | `app/src/targeting/engine.blood` | `tools/score.sh` on `fixtures/gaze` |
| Which cards there are, groups, going back, what needs you next | `app/src/model/nav.blood`, `places.blood` | `tests/nav/run.sh model` |
| The list, the agents page, the keys at the foot | `app/src/ui/overview.blood` (what is in the centre, and what a press there means), `list_lines`, `agent_lines`, `rows`, `foot` | `tests/nav/run.sh ui`, `tests/parity/run.sh app` |
| Agents, side chats, forks | `core/src/family.ts`, `core/src/t3/family.ts` (from T3), `app/src/model/tree.blood` | `tests/parity/run.sh lineage`, `core/test/live/lineage.test.ts` |
| How something looks | `app/src/ui/`: `card`, `group_card`, `reader`, `items`, `asks`, `center` (full screens), `entry` (pairing keys), `ways` (scan, Tailscale), `strip` | `tools/dev gallery` |
| Where panels sit | `app/src/ui/geometry.blood` **and** `app/src/targeting/geometry.blood` | `ui_tests.blood` checks they agree |
| Starting and watching the core | `app/src/net/client.blood`, `child.blood`, `shim/core.c`, `core/run` | `tools/dev demo` |
| What the app learns | `docs/PROTOCOL.md`, then `core/src/protocol.ts`, `core/src/map/`, `app/src/net/wire.blood`, `model/types.blood` | `fixtures/protocol`, which both sides test against |
| Talking to T3 | `core/src/t3/` | `tools/core.sh live` |
| What can be done to a thread | `core/src/t3/act.ts` (commands and what T3 holds afterwards), `core/src/acts.ts` (record, repeating, ends) | `core/test/acts.test.ts`, `core/test/live/act.test.ts` |
| Speech | `app/src/voice_hex/`, `app/src/speech/` (which names, and putting words right), `app/src/app/dictation.blood`, `shim/mic.c` | `tools/voice/app_test.sh` on a headset |
| Words, answers, stops, new threads | `app/src/model/words.blood`, `sheet.blood`; drawn by `app/src/ui/strip.blood`, `sheet.blood` | `tests/routing/run.sh act` |
| Reading changes and pull requests | `core/src/diff.ts`, `core/src/map/pull.ts`, `app/src/model/review.blood`, `app/src/ui/diff.blood`, `pull`; colours of code: `colour` | `core/test/diff.test.ts`, `review_tests.blood`, `tools/dev gallery` |
| Pages: what is drawn round them, pointing | `app/src/ui/viewer.blood`, `app/src/app/pages.blood` | `tests/web/app.sh` |
| Pages: the browser, its sandbox, its way out | `shim/web.c`, `core/src/proxy.ts` | `tests/web/run.sh`, `attack.sh` |
| Pictures | `shim/image.c`, `Ui.follow_pictures` | `tests/web/run.sh image` |
| Scanning a code | `shim/qr.c` (one function is the camera), `scanned_link` in `app/src/ui/ways.blood` | `tests/way/run.sh qr`, `scan` |
| Tailscale | `core/src/tailnet.ts`, `tools/tailscale.sh` | `tests/way/run.sh tailnet` |
| Text drawing | `shim/raster.c` (both backends use it) | `tools/sim.sh raster` |
| OpenXR, Vulkan, buttons | `shim/xr.c` | a headset |

**Rules the code depends on**

- An id is only unique within its machine: everything is addressed by machine and id.
- A message goes only to the thread locked when recording began. Anything that weakens this is a security bug.
- The reducer is pure. If it needs the time, it is passed in.
- The frame loop never waits for the core, speech or disk.
- What the centre shows is one value, `Middle`. A press means what that value and the row under the eyes say, and is refused if the row changed.
- What is drawn as a button and what can be aimed at come from the same rectangle (`Ui.regions`).
- Text from a server, an agent or a web page is untrusted. It is drawn, never run.
- An unknown item, request or word is shown with its name and content.
- `shim/tx.h` is the only way from the app to the hardware. `xr.c` and `sim.c` both implement all of it.

**The simulator** is the real app on ordinary Linux: `tools/sim.sh`, with the headset's own fonts, so that its pictures are the same as there. It draws panels to PNG and plays a trace of gaze and buttons from a text file.
It does not test OpenXR, the compositor, real eye tracking or controllers.

**Tests, from small to whole**

| | What is real |
|---|---|
| `tools/test.sh`, `tools/core.sh test` | one part, with fixtures |
| `tests/routing`, `tests/stability`, `tests/nav` | the app; the core is a hostile stand-in |
| `tools/core.sh live` | the core and T3 servers |
| `tests/parity` | the core's mapping beside T3's own selectors, on invented data and on servers of any version |
| `tests/hostile` | the core and app against servers, disks and files that misbehave |
| `tests/web`, `tests/way` | the browser and its sandbox against hostile pages; the scanner on drawn codes; Tailscale against a private control server |
| `tests/whole` | app, core, Node and T3 servers. Only the display, the eyes and the agent are pretended. `family` has groups and an agent that delegates. Its part `voice` adds speech from a file and the real recogniser |

**The 14 layers.** Six cards, the centre, the foot, the light on a row or key, a page, the strip, the rail and the marks (target, highlight, two "This one?", microphone,
head) would already be more than there are. Whatever is added has to take the place of something: a sheet closes the page and hides the foot and the strip, the foot goes while words or a page are on show, and the rail goes while a page is open and words need a card.

**Known rough edge.** Where cards and reader sit is stated twice; a test keeps the two equal.
