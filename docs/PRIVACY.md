# Privacy

3T has no account, no telemetry and no server of its own.

**Gaze.** Used in the moment to know what you look at, and then gone. It is written to a file only by the gaze test (`run.sh trial`), which you start yourself; the
file stays in `~/3t/traces`. Such a recording says a lot about a person: do not share it.

**Voice.** The microphone is open only while you hold the grip, and 40 ms longer. The recording lies in memory and is deleted once it is text. Hex turns it into text on the
headset, without a history. The text goes to T3 only when you send it.

**Camera.** Only while the page for scanning a code is open, a minute at most, the app reads the picture that SteamVR shows you. Nothing of it is kept.

**What is stored**, in `~/3t` on the headset, readable by your user only:

| Folder | Holds |
|---|---|
| `state` | order of the cards, drafts, correction of the pointing |
| `state/core` | logins to your T3 servers, the last known list of threads, fetched pictures and pages, and a record of what was sent, with its text |
| `log` | states and names of errors; no text of threads, links or logins |
| `traces` | recordings of the gaze test |
| `hex`, `web`, `tailscale` | the extras, if you installed them; `tailscale` holds its sign-in |

**Who is contacted**
- your own T3 servers. What you send there goes on to the AI providers you use in T3
- GitHub, when you install or update; GitHub and Hugging Face for dictation; Google for the browser; Tailscale, if you switch it on
- whatever a page that you open loads from the public internet

`~/3t/install.sh uninstall` deletes all of it. End the headset's session in T3 too.
