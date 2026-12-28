# Protocol 2: core and interface

    T3 servers <- T3's client-runtime - core (Node) <- one JSON object per line -> interface (Blood)

This file holds meaning, order and rules. The exact fields, words and limits are the rules in `core/src/protocol.ts`, which
validates them; `app/src/model/types.blood` has the same types. `fixtures/protocol/` has a recorded session for each situation.

    cd core && node --test test/protocol.test.ts        # Node 24; checks every fixture

**Reading is the default.** Unless the core is started with `--act` (section 7), pairing asks T3 for `orchestration:read` and `filesystem:read` and nothing else, the core
answers every `do` with `refused`, `read_only`, and `welcome.writes` is false.

## 1. The line

- UTF-8 JSON, one object per line, ending in `\n`. `t` names the message. No name is used in both directions.
- The app starts the core and passes it one end of a socket pair as file descriptor 3. Nothing listens on a name or port.
  End of file on it means the other side is gone: the core stops, the app starts a new core.
- A key that is absent has its default: `""`, `0`, `false`, `[]`. **`null` is never sent.**
- Numbers are whole. Times end in `_ms`, milliseconds since 1970. Sizes and offsets of text are UTF-8 bytes.
- Text never holds NUL or half a surrogate pair; the core replaces them with U+FFFD. All other invisible characters arrive
  unchanged, and the interface must name them in anything that is approved.
- **An id is only unique within its machine.** Everything is addressed by `env` + `thread`, then `id`. Labels, titles and group
  names repeat and change. `u` is unique without a machine.

| Limit | |
|---|---|
| Line from the core / from the interface | 256 KiB / 64 KiB, newline included |
| Id; name, title or reason; address | 256; 1024; 2048 bytes |
| Text of an item; of a request; of a send | 48 KiB; 64 KiB; 20 KiB |
| Machines; threads per machine; items shown; page of older items | 16; 200; 200; 50 |
| Requests per thread; questions; options | 50; 32; 64 |
| Agents of a thread; threads named above it | 200; 16 |
| Threads open at once | 3 |

JSON escapes can make a line longer than its text. The core measures the finished line and cuts text further, or splits the
list, until it fits. An incoming line over the limit ends the connection, because its end cannot be found cheaply.

## 2. Start and versions

`hello {v, run, app}` is the first line from the interface; `welcome {v, core, version, t3_commit, writes, features}` the first
answer. `run` names this run of the app, `core` this run of the core. A new `core` means all earlier state is void.

- `v` is the whole version. If they differ, the core sends `bye {reason:"version", v}` and closes. They ship together, so this
  is a broken installation, and the app says so.
- After `welcome` the core sends `envs`, then for each machine `threads`. Nothing about a machine precedes its first mention.
- Additions do not change `v`: new messages, keys, words, item kinds, features. A change of meaning does.

| A receiver meets | It does |
|---|---|
| an unknown key | ignores it |
| an unknown word in a fixed list | uses the fallback named in `types.blood` (`other`, or the safe choice), and shows the text |
| an unknown item kind | shows `title` and `text`. Senders fill at least one for every kind added after today |
| an unknown message | the core answers with `notice`; the interface shows one line, "This version does not know: NAME" |
| an unknown key, word or op inside `do` | refuses it all: the key could be a condition |
| a broken known message | the interface keeps what it had, shows a notice and sends `open` or restarts the core; the core answers `notice`, or `refused` when there is a `u` |

`features` names optional abilities: `pairing`, `older`, `detail`, `assets`, `tailnet`, `find` (below), `lineage`, `diff`, `pull` (section 5), `watch`, and with acting
switched on `act`, `projects`, `models` and `pictures`. `writes` is true exactly then. Do not send what is not listed.
A strict check is for senders and tests. A receiver uses the tolerant one.

`ping {n}` is answered by `pong {n}`. The app pings after 5 s of silence and restarts a core silent for 15 s. The core never
leaves because of silence: a headset that is taken off stops the app for hours.
`wake {why}` tells the core that the headset is `worn`, has `resumed`, or that the `network` changed. It checks its connections.
`bye` announces a deliberate end. `crash` is best effort. A core that cannot start says `bye` with a `text` for people before any `welcome`: its
folder cannot be used, or another core holds it. Damaged logins are set aside as `catalog.json.damaged-*`, and a `notice` says so.
An id with blanks at an end is refused as a bad message. A machine or thread whose id is over 256 bytes cannot be paired or shown; a `notice` counts it.

## 3. Machines

`envs {items}` replaces the list; `env {item}` replaces or adds one; `env_gone {id}` removes it and all that belongs to it.
**An empty `envs` means that nothing is paired**: show pairing.

| `phase` | Meaning | Rows |
|---|---|---|
| `connecting`, `syncing` | first contact, then loading | cached, or none yet |
| `online` | live | live |
| `reconnecting` | lost, trying by itself; `attempt`, `retry_at_ms` | cached |
| `offline` | not trying now | cached |
| `blocked` | will not recover without a person | cached |

| `reason` | `phase` | `fix` |
|---|---|---|
| `headset_offline` | offline | `wait` |
| `unreachable`, `timeout`, `server_error` | reconnecting, offline | `wait` or `retry` |
| `approval_pending` | reconnecting | `approve_on_server` |
| `not_paired`: known, but its login is missing here | blocked | `pair` |
| `expired`, `revoked`, `permission`, `configuration` | blocked | `pair` |
| `server_too_old`, `server_too_new` | blocked | `update_server`, `update_app` |
| `other` | any | `retry`; `detail` has T3's words |

- `away_is_normal` is set for a machine that T3 knows is not always on. Show "Away" quietly, not an error.
- `offline` and `blocked` always carry a `reason`. `detail` is text for people and never holds an address with a credential.
- `scopes` is what T3 granted. `insecure` means plain HTTP. `hidden` counts threads the owner hides by tag, `over_limit` those
  past 200 and the older settled ones that T3 itself only counts: show both numbers.
- With acting on, `can` says what may be done on the machine itself now (`launch`), or `why` not: `not_allowed` (this start of the
  core may not), `scope` (the login may only read: pair again), `offline`. All three are absent while acting is off.
- `projects {env, first, last, items:[{id, title, provider, model}]}` lists where a thread can be started, the last used first. It is sent whenever it changes, and
  only with the feature `projects`. `provider` and `model` are what a new thread there gets if nobody chooses.
- `models {env, items:[{provider, provider_name, model, name, effort_id, effort, efforts:[{id, label}]}]}`, with the feature `models`: what threads can
  work with there, the last used first, whenever it changes. `effort_id` names the option that says how hard a model thinks, `effort` its usual choice.
- `limits:[{name, label, percent, resets_ms}]` on a machine: plans of its providers that are more than 70 percent used, the fullest first.
- `retry {env}` tries now, or all machines without `env`. It has no effect on `blocked` except to look again.
- `forget {u, env}` deletes the login and cache on the headset. Ends in `env_gone`, then `ack recorded`. It does not revoke the
  login at T3; say so.

### Pairing

`pair {u, url}` starts, `pair_cancel {u}` ends it. One at a time; another gets `failed`, `busy`. The core answers with
`pairing {u, step}`: `checking`, `reaching`, `redeeming`, `awaiting_approval` (with `code` to compare on the other device),
`saving`, then `done` with `env`, or `failed` with `reason` and `text`. Steps may be skipped. `insecure` can appear from
`reaching` on. After `done` come `env` and `threads` for that machine.

Failures: `bad_link`, `used`, `expired`, `denied`, `unreachable`, `timeout`, `server_too_old`, `server_too_new`, `no_read_scope`,
`already_paired`, `cannot_store`, `cancelled`, `busy`, `needs_tailnet`, `other`. Nothing is stored after a failure. Pairing a machine that is
`blocked` replaces its login and is not `already_paired`; the same holds for a login that may only read while acting is on. A link that
allows only reading gives such a login without a failure: the machine then says `scope`.

**The link crosses once.** Neither side logs, stores, repeats or quotes it; validator errors name the place, not the value.
A login never crosses at all.

### Tailscale

`tailnet {state}` says how Tailscale stands inside this app; `tailnet_set {on}` switches it, also for the next start. Until the first
`tailnet`, it is `missing`.

| `state` | Meaning |
|---|---|
| `missing` | not installed here. Tailnet addresses are tried directly, for a headset that has Tailscale of its own |
| `off`, `starting`, `on` | `on` has the headset's `name` in the tailnet |
| `sign_in` | its owner opens `url` on any device. `qr` is the same as a QR code, a row of `0` and `1` a line, without its quiet border |
| `approve` | signed in; an administrator of the tailnet must let it in |
| `failed` | `text` says why. Tried again after 30 s |

`100.64.0.0/10`, `fd7a:115c:a1e0::/48` and `*.ts.net` go through it, everything else goes directly. Where it is installed but not `on`, those
addresses are not tried at all, since whoever runs the Wi-Fi could answer for them: pairing fails with `needs_tailnet`.

## 4. Threads

`threads {env, sync, first, last, items}` replaces the rows of one machine; `thread {env, item}` replaces or adds one;
`thread_gone {env, id}` removes one. `sync` is `loading`, `live` or `cached`. Cached rows stay visible, marked, and nothing is
offered on them. When a machine comes back, a new `threads` arrives with `live`.

- `status` is T3's own: `approval input action request connecting reconnecting offline preparing working waiting failed limited
  ready`. Anything else is `other` with T3's word in `reason`. T3 shows **Done** for `ready` with `unread`.
- `group`, `group_name`, `group_icon`: only the id joins threads, across machines too. The core blanks them when the owner has
  groups switched off on that machine. Members may carry different names or lack the icon.
- `section`, `order` and `pinned` follow T3's list as shipped, with its Working shelf. A desktop where that is switched off differs. Subagents, side chats and workflow steps are not
  listed; they count in `agents` and `needs_you`.
- `woke`: came back from Snooze and was not looked at since.
- `model_name`, `effort`, `effort_name`: how the machine calls the thread's model and effort. Absent when it does not know them.
- `needs_you` counts what waits for a person, subagents and guests included. T3's row names only one request, so
  `needs_you_min` marks a lower bound. Write "1 or more".
  Plans count only in plan mode after their run, as in T3; a login that the server renews by itself never does. A snoozed or settled row may
  still carry a number, but calls for nobody.
- With acting on, `can` lists what may be sent to the thread now, by op: `send`, `steer` (a `send` in that mode), `stop`, `settle`, `visit`, `pin`,
  `snooze`, `access`, `plan_mode`, `model`, `aside`. If it is empty, `why` and `why_text` say why, in the words of section 3. `access` and `plan_mode` hold the
  present settings. What can be done about a request is in the request.
- `waiter_env`, `waiter_thread`, `waiter_title`, `waiter_status`: T3 shows this row as waiting because of a thread under it. They name
  that one, the most urgent if there are several, and what it waits for. Absent when the row's own thread waits.
- `pulls` (up to 4): the thread's pull requests as T3 lists them, what needs a look first: `repo`, `number`, `title`, `state` (`open`, `closed`,
  `merged`), `draft`, `checks` (`passing`, `failing`, `pending`), `review` (`approved`, `changes`, `wanted`).
- `rev` rises with each change of the row within one run of the core.

## 5. An open thread

`open {env, thread}` subscribes, `close` ends it. The answer is `view` (`loading`, `cached`, `live`, `failed` with `text`, `gone`,
`closed`), `items`, `asks`. T3 counts a subscription as a viewer, so open only what is being read. A fourth `open` closes the
oldest and says so with `view closed`. `open` again asks for everything again. `next` in a `view` is what T3 suggests to say next.

- `items {first, last, items}` replaces the timeline, oldest first. `item {after, item}` replaces the item with that id where it
  stands, or adds it behind `after` (empty: at the top). `item_gone` removes one.
- `older` fetches the page before the oldest item held: `items_before {before, items, has_older}`. If `before` is no longer the
  oldest, ignore it.
- **`append {id, at, text, streaming}`** adds to an item's `text`. `at` is the number of UTF-8 bytes already held, without `cut`.
  If it differs or the item is missing, change nothing and send `open` again. An append never splits a character.
- Text over 48 KiB keeps its end: `cut` says how many bytes are missing before it. When a streaming text outgrows 48 KiB the core
  sends the item again with its last 32 KiB, then goes on appending.
- `detail {item}` asks for text the core or T3 held back (`more`, `cut`). `detail_is` has `ok` and `text`, or a `reason`. It may be
  cut too.

### Changes and pull requests

Both are answered only for a thread that is open, and only read. With the feature `diff`:

- `diff {item}` asks what a turn changed; `item` is its `changes` item. Without `item`: everything the thread changed.
- `diff_is {item, ok, first, last, files, more, cut}` comes in parts like a list, or once with `ok` false and a `text`. `more` counts files
  not sent (200 at most are), `cut` says that T3 had left the end out.
- A file has `path`, `from` (its name before), `what` (`changed`, `added`, `deleted`, `renamed`), `binary`, `added`, `removed`, and `lines`: `@OLD NEW`
  begins a stretch with the numbers of its first lines, then each line stands after a blank, `+` or `-`. A file keeps 32 KiB, an answer 1 MiB.
  `cut` counts the lines missing at the end; 0: nobody knows how many.

With the feature `pull`: `pull {repo, number}` asks for one of the row's `pulls`. `pull_is` has `checks` that failed or wait (`name`, `state`, `text`),
how many `passed`, and `notes`, newest first, open ones on lines before the rest: `who`, `at_ms`, `text`, and `path`, `line`, `old` (the line has
changed since) or `verdict`. `text` with `ok` true: a part could not be read.

### Lineage and agents

With the feature `lineage`; the design is in `NAVIGATION.md`. An open thread need not be in a machine's list: any `opens` below names one
that `open` takes.

`lineage {env, thread, up, rel, from, by, talks, why, row, live, over, complete}` comes with every open thread, before its first `live` or
`cached` view, and again when it changes. It is made from what the core holds anyway and asks T3 nothing.

- `up` names the threads it lives inside, the outermost first, its parent last. Each has the `rel` by which it came from the one before,
  and the message's own `rel` is that of the open thread: `subagent`, `side_chat`, `delegated`, `step`, `other`. `up_cut` says that some are missing
  before the first. A thread is never above itself.
- `from` is what a thread of its own came from: `fork` or `moved`. It is not in `up`, because it does not live there.
- `opens: false` means the thread cannot be opened on this headset. Its name is still shown.
- `talks` says whether it takes messages by its nature, as T3 has it: yes for ordinary threads, side chats, forks and the agents T3 made; no for those
  the provider made (`why: "provider"`): write to its parent. What the login allows is separate.
- `row` is its thread row when no machine lists it, as for subagents, with `can` or `why` as in any row: words, answers and stops go to an agent by its own
  id. One that the provider made has an empty `can` and refuses every `do` with `not_allowed`. `rev` counts within `lineage` only.
- `live` counts agents under it at any depth that are pending, running or waiting; `needs_you` those waiting for a person; `over` the finished ones.
  Without `complete` there may be more finished ones than `over`: T3 leaves idle agents out of its list.

`agents {env, thread, on}` says that the agents of an open thread are looked at. Only then does the core ask T3 for finished ones. For a
thread that is not open it has no effect. `close`, `view closed`, `view gone` and `on: false` end it. `open` again does not end it: the
tree is sent again too. `on: true` again sends all again, and tries again after a failure.

`tree {env, thread, state, first, last, items, over_limit}` replaces the agents, in parts like `items`. `loading` may already hold
what is known. `cached`: the machine is away, these are the last known. `failed` has `text`, and may hold some. `node {item}` replaces or adds one, `node_gone {id}` removes one.

- `under` names the node above, and is absent for those directly under the open thread. Within one `tree`, children may precede parents. After its
  `last`, and after each `node`, every `under` is there: a parent is added before its children and removed after them. There are no circles.
- `order` sorts those with the same `under`, by bytes: T3's order, active ones first, then the latest.
- `state` is `pending`, `running`, `waiting`, `idle` (neither working nor over, as a side chat), `done`, `failed`, `cancelled`, `interrupted`. `waits`
  says for what; `approval`, `input`, `action` and `request` are a person. An unknown state is `idle`.
- `by` is `t3` or `provider`. `why` is given whenever `talks` is false: `provider`, `not_paired` (on a machine this headset does not know; `machine` has its
  name), `no_thread` (only an entry in its parent, so it cannot be opened either), `other`.
- An agent on another machine is one node without children. `agents` counts those at work under it; opening it shows its own tree.
- A node's `id` stays the same while the agent exists. It is not a thread's id.
- At most 200. The oldest finished ones without children are left out first, and counted in `over_limit`.

### Items

All have `kind`, `id`, `at_ms`, and optionally `turn` (its run; finished runs fold to the final answer), `parent`, `state`, `title`,
`text`, `cut`, `streaming`.

| `kind` | From T3 | Own fields |
|---|---|---|
| `user` | user message | `from`, `from_name`, `intent` |
| `agent` | assistant message | `phase`: commentary, partial, final |
| `reasoning` | reasoning, when T3 shows it | |
| `tool` | command, file change, searches, other tools, checkpoint (`changes`) | `tool`, `detail`, `more`, `exited`, `exit_code`, `files`, `added`, `removed`. `title` is the command, path or query |
| `plan` | proposed plan | `plan`, `plan_state`; Markdown in `text` |
| `todo` | to-do list | `steps` |
| `subagent` | subagent | `child_env`, `child_thread`, `model`, `result`; progress in `text` |
| `image` | attachment, tool picture, viewed image | `ref`, `mime`, `width`, `height` |
| `visual` | `html_render` | `ref`, `height`, `heights` |
| `browser` | server browser tab of the thread | `tab`, `url`, `ref`, `live` |
| `link` | thread created, fork, move, and a thread that a message names (`mentioned`; several give several items) | `rel`, `to_env`, `to_thread` |
| `notice` | error, system notice, notification, stop, compaction, model handoff | `level`, `what` |
| `sent` | `send_to_user` | |
| `ask` | place of a request | `ask`, its id in `asks` |
| `other` | everything else | `type`; at least a title or text |

One T3 item may become several, for example a message with pictures. The first keeps T3's id, the rest add `#1`, `#2` and
name the first as `parent`. A browser tab is not a timeline entry in T3; the core puts it where the thread stood when it opened.
T3's own decoder removes entries of a kind it does not know. The core reads the raw answers beside it and shows each of them as `other`,
placed by its time. Up to 100 a thread are kept.

### Files

`fetch {env, ref}` asks for a picture or page; `asset` answers `loading`, then `ready` with a local `path`, or `failed` with a
reason. Bytes never cross the socket. A `ref` is opaque and holds no address or token. The file is private to the user, is
complete when named, and is never changed. It may be deleted 60 s after a newer answer for the same `ref`, on `env_gone`, or when
the core stops, so open it at once. The core checks size and type; the reader must still treat the content as hostile.
Fetching a browser tab's `ref` again gives a new picture at a new path.

`watch {env, ref, on}` (feature `watch`) looks at such a tab live, one at a time: another one replaces it. `frame` answers `loading`, then `ready`
with a new `path` for each picture, at most about eight a second, or `failed` with a `text`, after which pictures may still come. A frame that
the interface had no room for is dropped, and only the last four files are kept. It needs `orchestration:read` and never touches the page.

## 6. Requests

`asks {env, thread, first, last, items}` replaces the list for an open thread, `ask` replaces or adds one. Resolved ones stay with
their result until the next `asks`. An empty `thread` holds what belongs to a machine, such as a workflow's question. For closed
threads there is only the row's `status` and `needs_you`.

| `kind` | T3 | Answered here | `why` while acting is off |
|---|---|---|---|
| `approval` (`what`: command, file-read, file-change, permission, mcp-elicitation, push-hooks) | runtime request | yes, `hold` | `read_only` |
| `question` (single, several, text, form; `what:"async"`) | runtime request | yes, `press` | `read_only` |
| `secret` | card | no | `other_device` |
| `link_machine` | card | no | `other_device` |
| `handoff`, `feedback` | card | not yet: `unsupported` | `read_only` |
| `sign_in`, `app` | not sent now: T3 never says when they are over, so they are entries in the timeline | | |
| `outside` | background task | nothing to send | `nothing_to_answer` |
| `plan`, `queued` | thread state | yes | `read_only` |
| `guest`, `workflow` | thread state | not yet: `unsupported` | `read_only` |
| `other` | anything new | no | `unsupported` |

- **`can` lists what may be done here now**: `answer`, and `dismiss` for a question that the agent does not wait for. While acting is off it is
  empty. Without `answer` in it, `why` is given; `why_text` is for people.
  A lasting reason wins over a passing one: `other_device`, `nothing_to_answer`, `unsupported`, `not_resumable`, `not_pending`, `incomplete`,
  `not_allowed`, `scope`, `offline`, `read_only`.
- `complete:false` means that not all of the question fits or is known yet. It can never be answered here.
- `digest` changes with anything shown. An answer returns it, and the core refuses one that no longer matches.
- `owner` is the thread an answer goes to when it is not the one shown: a subagent's or side chat's, named in `from`; `owner_env` is its machine when
  that is another one. `can` and `why` speak of that machine and of that thread: `--act` has to name the agent itself. Its request has
  `complete:false` until the core has read it; the first 8 such threads are read.
- At most 50 are sent: those that wait first, then the newest that are over. A `notice` counts any that wait and are left out. Queued
  messages come last, in the order in which T3 will run them. Cards of turns that were rolled back are not listed.
- `options[].id` is the exact value T3 offered. Labels, `warning` and `project_wide` are shown in full. Nothing is preselected.
- `state` is `pending`, `answered` (with `result`, `result_by`), `expired`, `cancelled` or `other`. `blocking` tells whether the agent waits.
- The other six request fixtures (attachment, mention, message, slash command, model, stop) are actions, not things that wait.

## 7. Actions

`do {u, env, thread, op, args}`. Fields are in `OPS`. There is no op for a secret's value, by design. `u` is `<run>.<number>`, made once per
action and never used for another; the core refuses a `do` whose `<run>` is not that of `hello`. Acting is off unless the core is started with
`--act` (SPEC.md); then `welcome.writes` is true, and `can` on machines, rows and requests says what is possible now.

| Op | Args | What happens |
|---|---|---|
| `send` | `text`, `mode`, `run`?, `plan`?, `picture`? | `auto`: T3 starts, joins or queues. `queue`: a turn of its own afterwards. `steer`: joins the running turn. With `run`, the turn the wearer saw, nothing is sent if another runs. With `plan`, leaves plan mode and builds that plan. `picture` (feature `pictures`) is the path of a local file, up to 10 MiB: it is uploaded first, and if that fails the message is not sent. Keep the file until the action has ended |
| `answer` | `ask`, `digest`, `option` or `answers`, `feedback`? | `option` for an approval and for a queued message, `answers` for a question. For a plan neither is needed; `feedback` then replaces "Implement the plan." With `decline`, `feedback` goes to agents that take it |
| `dismiss` | `ask`, `digest` | only what has `dismiss` in `can` |
| `stop` | `run` | ends that turn and holds the queue. Never a newer one |
| `queue` | `run`, `act` | `start`, `steer`, `cancel` for a waiting message; the same as answering its request |
| `launch` | `project`, `text`, `title`?, `group`?, `group_name`?, `provider`?, `model`?, `options`? | a new thread, `thread` is empty. Without `model` it gets, as with access and folder, what T3's own clients would take by default. `ack.thread` names it, from `recorded` on; the app opens it when its row arrives. With `group` it joins that group, as a thread that T3's own client starts there |
| `aside` | `text` | a side chat of the thread that starts with these words. `ack.thread` names it |
| `model` | `provider`, `model`, `options`? | what the thread works with from its next message on |
| `visit`, `pin`, `settle`, `snooze`, `access`, `plan_mode` | | the setting; `until_ms: 0` wakes. `access` takes T3's word: `approval-required`, `auto-accept-edits`, `auto`, `full-access` |
| `force_stop`, `group`; `send` with `guest` or `mode: restart` | | refused, `unsupported` |

`ack {u, state}` reports, and may come several times:

| `state` | Meaning | Final |
|---|---|---|
| `sent` | on the core's disk and handed to T3's client | no |
| `recorded` | T3 stored it. This is all that T3's OK means | no, except for ops with nothing to deliver |
| `delivered` | seen to have reached the agent; for `stop`, that the turn ended | yes |
| `refused` | **certainly not applied**, and never sent afterwards; `reason` and text | yes |
| `superseded` | something else decided first; `text` says what | yes |
| `unknown` | the answer was lost, or takes over 10 s; the core is looking | no |

States only move down this list from `sent` to `delivered`, or to one of the others; `unknown` may still become any of them. After
`recorded`, a failed delivery is `unknown` with `failed_delivery`, never `refused`, and nothing follows. That is also what a message gets whose turn was
ended before the agent began, or that joined a turn which was ended without a sign that the agent saw it. A state may be repeated with a better `text`, such as
"Waiting in the queue". The core looks for delivery for 15 minutes, then stays at `recorded`. Only a new press makes a new `u`.

| `reason` of `refused` | |
|---|---|
| `read_only`, `not_allowed`, `scope`, `offline` | nothing may be sent there now; as in `why` |
| `changed` | what the wearer saw is not so any more: another digest, another turn, no longer waiting |
| `already_sent` | another action about the same request, turn or plan has no answer yet |
| `bad_request` | it does not fit: an option that was not offered, a required answer missing, a number of another run |
| `unsupported`, `unknown_op` | not possible from here |
| `cannot_store` | the headset's disk refused the record, so nothing was sent |
| `not_applied` | it was sent or about to be, T3 does not have it, and it is too late to send it again |
| `t3` | T3 said no; `text` has its words |
| `never_seen` | answer to `query` only |

**The record.** One line per action in `state/core/acts.jsonl`, synced before anything leaves, with the exact commands. After a crash, a lost line or an
error of T3's database the core repeats identical bytes, which T3 does once: up to 2 minutes after the press, 30 s for `stop` and settings.
After that it only looks. That the time has passed is written down too, so a clock that is set back does not bring it back. An end is on the disk
before it is told.

`query {u}` asks for the latest state and sends nothing. For an id the record does not hold, the answer is `refused`,
`never_seen`. If part of the record cannot be read, it is `unknown`. After a restart of either side, ask for every `u` without an end.

## 7a. Search

With the feature `find`: `find {u, text}` (at most 200 characters) looks in titles, projects and branches of every machine's list, and has each connected machine
search its messages once. It only reads. A newer `find` replaces the one before.

`found {u, items, waiting, missed}` is always the whole answer so far, the best first, at most 50: `{env, thread, title, project_name, from: title |
user | assistant, snippet, at_ms}`. The first comes at once from the lists, another as machines answer; `waiting` counts those that have not.
`missed` names machines whose messages were not searched (away, failed, or longer than 10 s). `found` is coalesced per `u` like state.

## 8. Flow control

1. The core writes no state while more than 128 KiB waits unread in its buffer. One line may pass the mark, so at most
   128 + 256 KiB is held. State goes out at most 30 times a second.
2. **Latest value wins.** Waiting state is a set of keys, not of lines: one machine, one thread row, one item, one request, one list,
   one lineage, one agent, one `asset` ref. When there is room, the core writes the value as it is then. Waiting appends join into one.
3. Never coalesced or dropped: `welcome`, `bye`, `pong`, `detail_is`, `diff_is`, `pull_is`, `items_before`, `notice`. For `ack` and `pairing` the last state
   per `u` always arrives; steps between may be skipped. To bound these, the core reads no more commands while over the mark.
4. **Nothing is dropped in silence.** What does not fit is cut with `cut`, counted in `over_limit`, or named in a `notice`.
5. Order on the wire: a machine before its rows; `items` before `item` and `append` for that thread, `tree` before `node`; parts of one list in order, with
   nothing for the same list between them. A new `first` discards an unfinished list. Show a list only after `last`.
6. Turn order between keys: answers, machines, rows, then the open threads.

## 9. Decisions

| Choice | Why |
|---|---|
| Socket pair, not a named socket | No path to guard, and end of file is a reliable sign |
| Different names in each direction (`fetch`/`asset`, `hello`/`welcome`) | A recorded session is plain JSON lines, and replaying one needs no extra marking |
| Absent means default, never `null` | One case less in every reader, and it matches Blood's defaults |
| Flat items with a `kind` | Blood reads one struct with defaults; an unknown kind still has a title and text |
| Requests apart from the timeline | They change on their own, some have no item, and a question must stay reachable while its item scrolls away |
| `can` + `why` instead of one flag | Declining a secret is allowed later while answering is not, and a person needs the reason |
| `do` is strict, all else tolerant | Ignoring an unknown key is harmless in what is shown and dangerous in what is done |
| No `restart core` or log message | The app owns the process and its stderr |
| `lineage` apart from the thread's row | Agents and side chats have no row in any list, and a row is sent for 200 threads where this is wanted for one |
| The agents only after `agents` | Finished ones cost T3 a query of the whole family. The counts are free |
| `under` in flat nodes, not nested ones | One agent changes without sending its siblings, and Blood has no recursive struct to read |
| Requests of unopened threads are not fetched | Opening counts as viewing in T3 |

Checked by running: the validator and the fixtures on both sides, and the whole line between the real app, the real core and T3 servers
(`tests/whole`); `lineage` and `agents` also against T3's selectors (`tests/parity`) and real agents (`core/test/live/lineage.test.ts`).
