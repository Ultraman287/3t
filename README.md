# 3T

**3T (sounds like 3D) is an unofficial, eye-tracked T3 Code client for the Steam Frame.** Your coding agents stand around you: look at one and
pull the trigger to read it, hold the grip and talk to answer it.

**The entire UI is written in [Blood](https://github.com/anomalyco/blood)**: every card, thread, key and page of text, and the eye targeting behind them.

*3T is a community project. It is not made or endorsed by T3 Tools or Valve.*

[![Play the demo: a thread is open in VR, with the eyes that steer it at the top left](docs/img/demo.jpg)](docs/video/3t-demo.mp4)

*Watch the demo (1:43, with sound). Those are my eyes, filmed by the headset, choosing what lights up.*

![Six cards around a list of threads. The card being looked at is lit.](docs/img/list.png)

| ![A thread is open in the centre: code, a table, a to-do list and a working subagent](docs/img/thread.png) | ![The grip is held: the card says "Your words go here", a strip says "Listening"](docs/img/talk.png) |
|---|---|
| Open a thread and follow it as it is written | Hold the grip and talk to the card you look at |

*Pictures from the simulator, with invented threads. The yellow ring marks where the eyes are; you do not see it in the headset.*

## What you can do
- **See what needs you.** Groups and threads from all your machines, in T3's order. What waits for an answer is marked, and one key takes you there.
- **Read** threads as they stream: code, tables, plans, steps, pictures, and the agents that work for a thread.
- **Talk.** Speech becomes text on the headset itself. You see the words before you send them.
- **Answer** questions, approvals and plans, stop a run, start a thread, ask on the side, change the model.
- **Read what changed**, file by file, and talk about the lines you look at. See how the pull request stands.
- **Search** all your threads by voice.
- **Open pages** that your agents made, and websites, in a sandbox. Watch the browser an agent works with, live.

Looking never does anything by itself. Every action takes a press, and what cannot be taken back takes a long one.

## Install
You need a Steam Frame and a computer that runs [T3 Code](https://github.com/pingdotgg/t3code), on the same network. No other machine, no root, no developer tools.

1. On the headset, switch to the desktop and open a terminal (Konsole).
2. Run
   ```
   curl -fLO https://github.com/Ultraman287/3t/releases/latest/download/install.sh
   bash install.sh
   ```
   It fetches one archive, checks its hash, unpacks it into `~/3t` and adds **3T** to your Steam library.
3. It asks three things: whether the headset may also send, or only read; whether you want dictation (870 MB); and whether you want the browser for pages (130 MB). You can
   add both later with `~/3t/install.sh dictation` and `~/3t/install.sh browser`.
4. Start **3T** from the library.

`~/3t/install.sh update` fetches the newest version. `~/3t/install.sh uninstall` removes everything, after showing you what.

The installer is new and has not been tried on a headset fresh from the box. If it fails for you, please [say so](https://github.com/Ultraman287/3t/issues).

## Pair it with T3 Code
1. On the computer, run
   ```
   t3 pair --scope orchestration:read --scope orchestration:operate --scope filesystem:read
   ```
   or use Settings, Clients, Create link. For reading only, plain `t3 pair` is enough. It shows a QR code.
   `filesystem:read` is for pictures that agents show from a file. T3 has no smaller right for that: it covers every file that T3 can read.
   Leave it out if you do not want that; everything else works without it.
2. In the headset, look at **Pair a machine**, pull the trigger, and choose **Scan the code**.
3. Look at the code from close by. Check the address that appears, and press **Pair**.

You can also type the address and code by looking at keys. For a computer on another network there is Tailscale: see [the guide](docs/GUIDE.md#tailscale).

## Controls
| Button | Does | While your words are on show |
|---|---|---|
| Trigger | press what you look at: a card, a row, a key, a button in the text; on the text itself, answer or stop | send |
| Trigger, held on the bar | confirm what cannot be taken back: approvals, plans, stopping a run | |
| Grip, held | speak: to the card, thread or question you look at; on the search page, what you look for; with the cursor in a field of a web page, into that field | say more |
| B / Y | one step back | keep them as a draft |
| D-pad left, right, or bumpers | the page of cards before and after; in a changed file or pull request, the one before and after | left: take back the last sentence; right: join the agent's run, or wait for its end |
| Stick | scroll what is in the centre; sideways too while a page is zoomed | |
| Stick click | close the keys, a page or the search; end a pairing | discard them; with a picture, first only the picture |
| A / X | switch between eyes and head | |
| D-pad left, held 1 s on page 1 | lay the cards out anew, in T3's order | |
| Right stick click, held 1 s | recentre | |

The strip at the foot of the text names what the buttons do at that moment, and says to whom you are speaking.

[The guide](docs/GUIDE.md) has the rest: groups, agents, what each message means, steering, changes, pages, Tailscale.

## How it works
Two programs run on the headset. The **core** is Node with T3's own client library inside, so it follows T3 instead of imitating it. It holds your logins and talks to
your T3 servers directly. The **app** is written in [Blood](https://github.com/anomalyco/blood): it turns gaze and buttons into actions and draws every panel, with a thin
layer of C for OpenXR, Vulkan and the microphone. The two speak a small protocol of their own, and the app never sees a login.

[Architecture](docs/ARCHITECTURE.md) · [Developing](docs/DEVELOPING.md) (most of it needs no headset) · [Decisions](docs/DECISIONS.md)

## Privacy
Your gaze and your voice stay on the headset. Gaze is used in the moment and not recorded, unless you start the gaze test yourself. The microphone is open only while you hold the
grip. There is no account, no telemetry and no server of ours. What is stored, and who is contacted, is in [docs/PRIVACY.md](docs/PRIVACY.md).

## Limits
- One person has used it so far, on one headset. How well eyes hit rows and keys has not been measured on others.
- It works with T3 servers that speak the same protocol version. When T3 changes that, one of the two needs an update, and the app says which.
- T3 Connect does not work: it has no way in for other clients yet. Use your network or Tailscale.
- Dictation is English only.
- Merging pull requests, answering reviewers and changes that no turn has recorded need rights this app does not ask for.
- Pages cannot reach your own machines or network, and password fields take nothing.
- Secrets, sign-ins and links between machines are answered on another device.
- A login that may send can make agents run commands on your computer. Everything on the headset runs as one user, so another program there could read that login.
- Blood is young, and so is this.

## Licence
[MIT](LICENSE). What it is built with: [THIRD_PARTY.md](THIRD_PARTY.md). T3 Code is a trademark of T3 Tools, Inc., Steam Frame one of Valve Corporation; both names are used
here only to say what 3T works with.
