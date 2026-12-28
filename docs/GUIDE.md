# Using 3T

The [README](../README.md) has the installation and the buttons. This is the rest.

## Reading, or sending too
By default the headset can only read: pairing asks T3 for the right to read, and the app's own core refuses everything else. The installer asks whether
it may also send. To change your mind later, run `~/3t/install.sh may send` or `may read`, or start the app yourself:
```
~/3t/run.sh live                 your threads, to read
~/3t/run.sh live --act all       the same, and you may send
~/3t/run.sh live --act thread:ID only that thread; --act new allows starting threads
~/3t/run.sh fake                 invented threads, no server; --fake-sends tries the whole dictation flow
~/3t/run.sh trial --blocks 1     the cued gaze test, about a minute; it writes a recording of your gaze and says where
~/3t/run.sh stop | log | status
```
A login keeps what it was given when it was made. If the app says "This login may only read", pair the same machine again with a link that allows
sending: the new login replaces the old one. The other way round, a login that may send is harmless in an app that was started to read.

`--act thread:ID` allows that thread and no other. The agents that work for it are threads of their own: name them too to answer or stop them.

`--no-cue` keeps quiet about threads that are not open.

**To show the app to others**, `bash ~/3t/steam/tools/steam.sh --demo --only PROJECT` adds a second entry to the Steam library. It shows one project and no machine's name.

## Pairing
On the computer with T3 Code, make a link: Settings, Clients, Create link, or in a terminal `t3 pair`. Both show a QR code. The link carries one address, and the
headset must be able to reach it: choose the one of your network, or that of your tailnet (below). `127.0.0.1` will not do. To send as well as read, the link has
to allow it: `t3 pair --scope orchestration:read --scope orchestration:operate --scope filesystem:read`.
The last one is for pictures that an agent shows from a file; a link from Settings has it already.

On the headset look at **Pair a machine** and pull the trigger, then **Scan the code**. Look at the code from close by until its address appears, check the
address, and press **Pair**. Or **Type the address**, then the twelve letters of the code, by looking and pressing.

Scanning reads SteamVR's own picture of what you see, only while the scan page is open and for a minute at most. No picture is kept, and the text of a
code is not logged. The room has to be visible; if the app cannot show it, switch on the headset's view of it.

**Pair another machine**, the last row of the list, adds more. To paste a link instead: `~/3t/run.sh -f live --pair`, then the link and Enter. To sign the
headset out, end its session in T3.

A plain `http` address is not encrypted, and the app says so. Use it only on a network you trust.

## Tailscale
To reach a computer outside your network, `~/3t/install.sh tailscale` fetches the official programs. They run without root and without changing the headset's
network, only while the app runs, and only for this app. Restart the app, then **Pair a machine**, **Tailscale**, **Switch on**. It shows an address:
open it on your phone or computer and sign in. A phone cannot see into the headset, so type the address, or read it from
`~/3t/current/tailscale.sh status`. From then on, links with a `100.x` or `.ts.net` address work from any network. Nothing in your tailnet can connect to the headset.
`~/3t/current/tailscale.sh remove` deletes it.

## Finding your way
**Around you, six cards**: threads, and each group of threads as one card with its most urgent members. Press a group to have its threads
around you. Cards stay where they are; only turning the page, opening, going back and laying out anew move them.

**In the centre, the list** of everything, in the order and sections of T3 Code, while no thread is open. The stick scrolls it. It also names
machines that need you, says which may only be read, and pairs another.

**Search** is the left key under the list. Hold the grip and say a few words: titles, projects and messages of every machine are searched, and what
was found stands where the list was. Press a row to open the thread; B / Y goes back to what was found, and once more to the list as it was. What
you say there is never sent to an agent.

**Below it, up to three keys.** Left: **Search** beside the list, else back, and where that leads. Middle: **New thread** beside the list; in a thread **Agents** if it has
some, with how many are at work, else **This thread**. For ten seconds after you settled a thread or put it aside, one of the two is **Undo**. Right: what waits for you next,
wherever it is; press it to go there. Under a web page or picture the keys belong to it: zoom, writing, and adding it to a message.

**Agents** opens a page with the thread's agents as a tree, side chats and forks, and where the thread itself comes from. An agent opens like a thread, and
what you say, answer or stop there goes to that agent. One that the provider made can only be read ("Read only"): talk to the thread it works for.

## Speaking and sending
Dictation has to be installed once: `~/3t/install.sh dictation`. It fetches Hex, a speech program, and a speech model. The app starts it and takes it down again,
even when the app is killed. If it is missing, the grip says so and what to do.

**It knows the words.** Before each recording the app collects names from what you look at: titles, projects, files, identifiers and tools in the
open thread. Up to 127 rare ones go to Hex; after it, a small pass on the headset puts right what only sounds like one of them, and writes
"session dot t s", "dash dash watch" and "src slash app" as `session.ts`, `--watch` and `src/app`. Nothing leaves the headset. Words of your own:
one per line in `~/3t/hex/vocab.txt`.

**The microphone is open only while you hold the grip**, plus 40 ms for the last sound, and the app shows it the whole time. There is no
recording ahead of the press. Opening takes about 0.1 s, so start talking when the strip says "Listening": what you say before is lost. That is on
purpose: a buffer would hold the microphone open whenever you look at a card.

Nothing is sent by speaking or by looking. Words wait as a draft that names its thread and machine. The trigger sends them while you look at the
words, at the card of their own thread, or at that thread open in the reader. Anywhere else it sends nothing, and says so. If you talk again before the last words are written down, those become a draft of their own thread.

| It says | It means |
|---|---|
| T3 has it | stored by T3; the agent has not answered yet |
| The agent has it | delivered |
| Not sent | certainly not sent; the words are a draft again |
| No answer yet | it may have arrived. It is looked up, never sent twice |

A login that may only read shows everything and offers nothing: pair again with a link that allows sending. Secrets, links to other machines
and choices for a whole project are answered on another device.

## Asking, stopping, starting
Look at the reader and pull the trigger. If the agent asked something, its choices come up: look at one, pull the trigger, then hold the trigger on
the bar for approvals and plans. If it is working, the same place offers to stop it. A new thread: go back to the list, press **New thread** below
it, look at a project and pull the trigger, hold the grip and speak, and send. While a group is open the key says so, and the thread joins that group. It opens by itself as soon as T3 has it.
The project's own model is set already; its button at the bottom of that page offers up to five, the last used first, and then how hard it thinks.

## Steering a thread
**Its model and effort** stand at the top of the reader. Press them, or the key **This thread** below, for what can be done with the thread as a whole:

- **Ask on the side**: speak, and send. A side chat opens that knows this thread and changes nothing in it.
- **Later** puts it aside for an hour, four hours, a day or a week; **Settle** says that it is finished. Its card goes at once, and for ten seconds a key brings it back.
- **Model** and **Effort**: they count from your next message on.
- **All changes**: everything the thread changed, file by file.

**Words that wait in the queue** stand under the last message, with keys to send them now (into the running turn, if there is one) and to remove them. Removed words
stay with you as a draft. **Threads that a message names** are rows of their own: press one to go there, B / Y comes back. **T3's idea of what to say next** is one line at the end
of an idle thread; a press makes it a draft, and only another press sends it.

When another thread starts to need you, fails or finishes, you feel one soft tick and its name stands above the centre for a while. Nothing moves. The same line says when a provider's
plan is more than 70 percent used, and when it starts afresh. A thread you open is marked as seen in T3 if you may send there.

## Reading changes
A turn that changed files ends with a card, "6 files changed +120 -30". Look at it and pull the trigger: the files, then one of them at a time.
**All changes**, a key below the files and on the page **This thread**, shows what the thread changed from its beginning. A line in the colour of your words marks the stretch you look at. Hold the
grip there and speak: the words go to the thread as always, with "(about src/index.ts, lines 40-62)" behind them, which you see before you send. If T3
knows a pull request of the thread, the top of the thread says how it stands; look there, left of the model, and pull the trigger for checks and remarks. Merging,
answering reviewers and changes that no turn has recorded need rights this app does not ask for.

## Pages and pictures
A page or picture that an agent made stands in its thread as a card. Look at it and pull the trigger to open it, **B / Y** closes it. A page reacts
to your eyes or the controller like a mouse, and the stick scrolls.

- **Links** in a page open in the same place, with the site's host as the title. Up to three links of a message stand below it as cards.
  **B / Y** goes back through the pages you were on, then closes. Addresses of your own machines and network cannot be opened.
- **Typing**: look at a text field, pull the trigger, hold the grip and speak. The strip says "Typing into the page, to no agent". **Enter** and
  **Delete a word** are keys below the page. Fields for passwords take nothing.
- **Zoom** goes through 100, 150 and 200 %; the stick then moves the page or picture both ways.
- **The agent's browser**: when an agent works with a browser tab on T3's server, its card opens that tab live. You only watch; nothing you do reaches it.
- **Add to message** puts a picture of what is on show with your next message to that thread. The review says "with a picture"; a stick click
  takes it out, and so does the same key. Nothing is added by itself. It needs a login that may send.

The first page offers to fetch a browser (130 MB, checked by hash, into `~/3t/web`). It runs in a sandbox without your files, your logins or
your network: a page can load things from the public internet, but not from the headset, your home network or your tailnet.
A page is still somebody else's program. It is drawn on a panel of its own, below a title and a Close button that are always the app's.

## Files
Everything lies in `~/3t`: `state` (card order, drafts, pointing correction), `state/core` (logins, cached rows, fetched pictures, and `acts.jsonl`, the record of
what was sent), `traces` (gaze recordings of the trial), `log`, `cache`, `versions`, and `hex`, `web`, `tailscale` if you installed them.
