# Decisions that last

Why things are as they are. The rules themselves are in [SPEC.md](../SPEC.md).

**T3's own client library, not a rewrite.** The core runs T3's `client-runtime` in Node, pinned to a commit. Writing T3's protocol again in Blood would save a process and about 160 MB, and cost
a rewrite each time T3 changes, which is often. Client and server must have the same `orchestrationProtocolVersion`; T3's library checks it. Before a release, try the
current stable and nightly T3 (`tools/core.sh live`).

**No second machine.** The headset talks to each T3 server itself and holds its own login. An earlier version went through a bridge on a computer that was always on.

**Two processes.** The core holds logins, T3's state and the record of what was sent. The app holds display, aiming and confirmation. They speak over an inherited pair of
sockets, so there is no name or port that something else could open.

**Reading is the default.** Sending is switched on by the person, and the core refuses everything else. T3 has no smaller right for sending than `orchestration:operate`.

**Three visible ends of a message:** sent, stored by T3, delivered to the agent. T3's OK means only the second.

**Looking never acts.** No dwell, no blink. A choice takes a press; what cannot be taken back takes a held press on a bar that says what it does.

**Secrets, sign-ins and links between machines** go to another device: speech goes through a recogniser, and what is on show may be recorded.

**Speech by Hex.** It runs on the headset, is made elsewhere, and hears only the files the app hands it. The app keeps the microphone.

**Pages in a real browser, in a sandbox,** with the public internet and nothing else: [PAGES.md](PAGES.md). They load without asking for each page.

**T3 Connect waits.** Its relay accepts only T3's own clients, and this app will not pose as one.

**Not planned:** settings, terminals, a file tree, merging, deleting, MCP apps, office viewers.
