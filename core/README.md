# The core

A Node program that keeps T3's state for the headset. The app starts it and talks to it as docs/PROTOCOL.md says.
All of T3's own logic (connections, login, settling, groups, hidden tags) comes from T3's `client-runtime`; the core maps
it to the protocol and bounds it.

    node core.mjs --state DIR [--label NAME] [--act none|all|thread:ID[,ID]] [--tailscale DIR] [--dev-socket PATH]

Without `--act` it only reads: pairing asks for `orchestration:read` and `filesystem:read`, and every write is refused. With it, pairing asks for
`orchestration:operate` too. `thread:machine/ID` means a thread of one machine; `new` among the ids allows starting threads.
An agent is a thread of its own: naming its parent does not allow answering or stopping it.

It speaks over fd 3, a connected Unix stream socket. `--dev-socket` listens on a path instead and is for development only.
`DIR` holds the logins, the device key, the cached rows, the fetched files and `acts.jsonl`, the record of what was sent. It is made for this user only (700, files 600).
The log goes to stderr and holds states and names of errors, never text of threads, links or tokens.

## Layout

- `src/protocol.ts`: the messages, their limits and their checks
- `src/session.ts`: what the app has against what is true now; flow control. Knows nothing of T3, only `backend.ts`
- `src/family.ts`, `src/map/tree.ts`, `src/t3/family.ts`: where a thread comes from and its agents: to the app, from T3's overview, out of T3's state
- `src/map/held.ts`: keeps the list of threads as it was while a family is looked at, because T3 adds the family to its list
- `src/fit.ts`, `src/text.ts`: bring anything into the limits and count what was cut
- `src/t3/`: T3's client-runtime behind `backend.ts`. `wire.ts` bounds what servers send and finds entries that T3's decoder would drop
- `src/tailnet.ts`: Tailscale, started and stopped with the core, and the only way to its addresses
- `src/lock.ts`: one core for each folder
- `src/acts.ts`: the record of actions, repeating them, and their ends. Knows nothing of T3
- `src/t3/act.ts`: an action as T3's commands, checked against what was shown, and what T3 holds afterwards
- `src/diff.ts`, `src/map/pull.ts`: a patch as files and lines; what a pull request's host says
- `src/map/`: T3's data to protocol items, requests, rows, machines
- `src/proxy.ts`, `src/proxy-main.ts`: a program of its own, `proxy.mjs`, started by `shim/web.c`: the only way out for web pages
- `src/assets.ts`, `src/preview.ts`: fetched files; last words on cards
- `src/watch.ts`, `src/t3/tab.ts`: an agent's browser tab, looked at live
- `src/t3/picture.ts`: the picture that goes with a message

## Build and test

    tools/core.sh fetch     # once: T3 at the pinned commit, outside this repository
    tools/core.sh build     # build/core/core.mjs, proxy.mjs and THIRD_PARTY_LICENCES.txt; ship both
    tools/core.sh check
    tools/core.sh test

`tools/core.sh live` starts its own T3 servers on loopback with empty data folders, with a scripted agent instead of a
model, and stops them. It needs `T3_SERVER`, the path of a `t3` executable. The nightlies
20261225.6761 and 20261226.6846 were tried. It never uses a server
that already runs. Linux or WSL only. Real agents that start agents, side chats, forks and a second linked server are in
`core/test/live/lineage.test.ts`, which can also run alone: `CORE=build/core/core.mjs node --test core/test/live/lineage.test.ts`.
`core/test/live/pages.test.ts` sends a picture and watches a tab; for the tab set `PREVIEW_BROWSER`.
`tests/parity/run.sh lineage` compares random families with T3's agents panel.

## Rules

- Nothing is dropped in silence: a kind the core does not know becomes an `other` item with its name and content.
- State is never queued. A slow app gets the newest state later, not every state in between.
- T3's OK means that a command is stored. Whether it reached the agent is looked up afterwards (`look` in `src/t3/act.ts`).
- To add an action: its command in `prepare`, how to find it again in `look`, its name in `threadOps`, and a line in the live test.
  T3 checks little of an answer, so check it here against what was offered.
