# Rules and limits

What must stay true, and the numbers a change is measured against. The map is `docs/ARCHITECTURE.md`, the reasons are in `docs/DECISIONS.md`.

## The experience
- Six stable slots on a shallow arc: three left of centre, three right, each a thread or a group of threads. In the centre the list of everything,
  or the open thread, and up to three keys below it. Nothing moves while you look around. A thread keeps its slot; only a deliberate
  press reorders, pages or opens. The list and the cards show the same rows and never reorder each other (`docs/NAVIGATION.md`).
- Looking at a card shows a soft outline within two frames. A glance never opens, sends, fetches or reflows anything.
- SELECT opens the looked-at card or row: latest messages, streaming, thumbstick scroll. BACK undoes one step, and says where it leads.
- Agents are looked for only while their page is open, and looking at them changes no list.
- Words, answers and stops belong to the thread in the reader, an agent too. A group, a row and an agent that the provider made take none, and say so.
- Hold TALK to dictate. The target locks at the moment TALK goes down, using the gaze from just before the press, and is named at
  once. Looking elsewhere never changes a locked target. If the target is unclear, keep the draft and ask. Never guess.
- States use text and shape as well as colour. What cannot be shown or answered here says so; nothing is dropped silently.
- Old data looks old: cards of a machine that is away, or of a core that restarts, are marked and offer nothing.
- MODE switches gaze and head pointing. Head pointing takes over by itself when gaze is invalid for over 700 ms.
- Words are sent only by a press on themselves, on the card of their own thread, or on that thread open in the reader. With the eyes anywhere else, or nowhere, nothing leaves.
- Approvals and destructive actions never come from dictation.
- An answer is a choice and then a separate press; approvals, plans and stops need a press held 0.6 s on a bar that says what it does. Declining comes
  first, nothing is chosen beforehand, and presses are dead for 0.5 s after the page changes. A request that changes voids every choice.

## Acting is off unless switched on
- The core's option `--act none|all|thread:ID[,ID]` decides, and the default is `none`: pairing asks for `orchestration:read` and `filesystem:read` (only to
  show pictures that an agent names by path; the link may leave it out), and the core
  answers every action with `refused`, `read_only`. `machine/ID` names a thread of one machine, `new` allows starting threads.
  An agent is a thread of its own and has to be named itself, whoever started it.
- With acting on, pairing asks for `orchestration:operate` as well and never for more. A login that may only read stays usable for
  reading, says `scope`, and can be replaced by pairing again.
- A thread begun in an open group joins it, and only projects that the group has are offered there, as in T3's own client.
- Nothing leaves before its record is on the disk. The same bytes may be repeated, for 2 minutes after the press, or 30 s for a stop and
  for settings. After that the core only looks, also when a clock is set back. What was called refused is never sent afterwards.
- The core alone holds logins, in `state/core`: folder 700, files 600. A login never crosses to the app; a pairing link crosses once,
  towards the core, and is not logged or kept.
- A scanned code is only text from anybody. It counts if it is a T3 pairing link, its address is shown, and a press sends it.
- Codes are read in a process of their own, which is killed when one picture takes over 2 s. T3's links go before any other code in view.
- The camera is SteamVR's virtual one, and nothing else is ever opened: tracking depends on the real ones. Open on the scan page only.

## Pages and pictures
- A page is hostile. Its browser runs in a sandbox with an empty network, no files and no login of ours, and is frozen while hidden. The one way out
  is `core/src/proxy.ts`, which refuses a name if any of its addresses is not public. That includes the headset itself, the LAN and the tailnet.
  Names that only mean something at home or in a tailnet are not looked up at all. What one page used up or left open is no burden for the next.
- One page at a time, on its own panel. Title, thread and Close are the app's and are never covered.
- A page never starts anything by itself: a link opens only on a press. Nothing in a page can send, answer or stop.
- Pictures are decoded by a program of their own, without network, with limits on time and memory.

## Tailscale
- Userspace networking, shields up, no SSH, no routes, no exit node, no DNS, no logs to its makers. It dies with the core. It opens no
  proxy port: the core dials through tailscaled's own socket, in a folder for this user (700). Its one TCP port is on loopback and turns
  away all but tailnet machines; WireGuard needs UDP ports on every interface, which answer only machines of the tailnet.
- **Another program of the same user** can use that socket: reach the tailnet, change these settings, read the sign-in. A web page cannot
  open a Unix socket. To take the sign-in back, remove the headset at login.tailscale.com.
- Where it is installed, tailnet addresses never go out directly, not even while it is off.
- 41 MiB signed in (PC); idle without a network on the headset 34 MiB and 0.25 % of one core.

## Geometry (starting values, tuned by measurement)
Distance 1.5 m. Cards 17 x 11 degrees, columns centred at -28 and +28 degrees, rows at +13, 0, -13. Reader and list 34 x 36 degrees at centre,
seven rows of 4.7 degrees. Keys at the foot 11 x 5 degrees at -21.4. Pairing keys 4.7 or 9.4 by 5.9 degrees; a press takes the key that is lit. Body text cap height at least 0.45 degrees. Cards are drawn at
about 28 px per degree or better. Every panel faces the head. At most 14 visible layers.
The gaze feed: 71 Hz, 18.5 ms mean sample age, no permission prompt. Accuracy not yet measured; expect about 1.3 degrees.

## Limits
| | |
|---|---|
| App work per frame, p99 | under 2 ms |
| Missed frames while worn | under 0.1 % |
| Memory of the app | under 256 MiB; the core comes on top |
| A silent wrong send | none, ever; one blocks sending |

The simulator counts a frame as missed only when it is more than a whole period late, so its zero is weaker than one while worn.

Measured 2026-12-24 on the headset in the simulator, at 72 Hz, app, core and two T3 servers sharing three cores at low priority:
no missed frame in any run (over 11,000 frames), except while a test had stopped the app; app work p99 0.1 to 0.9 ms, and 1.6 ms with every limit of the protocol
used at once; app 51 MiB, core 156 MiB (`Pss`). From start: cards as last known after 1.5 to 1.9 s, live cards after 1.8 to 2.4 s. A killed core and its open
thread were back in 2.0 to 2.2 s. A restarted server was back in 1 to 13 s, by the pauses of T3's own client. Not yet measured: anything while worn.

## Pinned
Blood 0.0.22, Node (`tools/node.sh`, by hash), T3 (`tools/core.sh`, by commit). App logic is Blood; C only in `shim/`.
`shim/tx.h`, `docs/PROTOCOL.md` and `app/src/model/types.blood` are contracts: change both sides together.

## Dictation
Hex (github.com/anomalyco/hex, MIT) turns speech into text on the headset; the app keeps the microphone and hands audio to Hex's local
API, so Hex never picks a target. Everything it needs lies under `~/3t/hex`. It runs as the app's child on cores 5 to 7, away from the display's.
- The microphone is open from the press of TALK to 40 ms after its release, never else, and never without the app showing it. No pre-roll.
  The app ends a recording after 120 s, and the microphone's own thread after 122 s, should the app hang.
- Words go to the thread, project or question locked at the press. If a request was replaced meanwhile, they become a draft.
- Words still being written down when the next are spoken end as a draft of their own thread. They are never put up for sending.

Measured with synthetic voices on the CPU: 5.3 % technical word
errors, 709 ms median wait, about 1.26 GB of memory.

## On the headset
- Only one program may hold an XR session: `run.sh` takes `~/3t/xr.lock`. Tests use the simulator.
- Builds happen in `~/3t/work`; only `tools/deploy.sh` writes `~/3t/current`.
- No root, no system packages, no units, no firewall changes.
