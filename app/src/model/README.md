# The model: what the interface may ask

Pure data and functions, no I/O. `types.blood` has the protocol's types, `state.blood` State, Event and Effect, `query.blood` the
questions below, `reduce.blood` the buttons
and the clock, `nav.blood` (cards, groups, the trail back, what needs you next), `tree.blood` (agents), `sheet.blood` (answers, stops, new threads), `places.blood`, `words.blood` and `heard.blood` (what the core says) every other change, `save.blood` what survives a restart. Tests: `tools/test.sh -k model`.

Everything is addressed by `Key { env, id }`; an id alone is not unique. Ids, not names, make a group.

## Fields to read

| `State.` | |
|---|---|
| `core: CoreLink`, `core_detail` | the core process: Starting, Ready, Restarting, Broken |
| `envs: Vec<Env>` | machines: `phase`, `reason`, `fix`, `away_is_normal`, `insecure`, `hidden`, `over_limit` |
| `pairing: Option<PairingState>` | `step`, `code` to compare, `reason` and `text` after Failed |
| `places: Vec<Place>` | every listed thread: `env`, `row: ThreadRow`, `gone` |
| `nav: Nav` | what the six cards stand for (`entries`), the open group and its `members`, the trail. Use `entry(i)`; `slot(i)` gives a thread and never a group |
| `open: Option<Key>` | the thread in the reader. An agent is in no list: `row_of(key)` finds its row too |
| `view`, `view_text`, `loaded`, `has_older` | how its timeline stands; `cached` must look different from `live` |
| `items: Vec<Item>` | oldest first. `body` has what only one kind has. `cut > 0`: text is missing at its start |
| `drafts`, `utterances`, `notice`, `pointer`, `scroll`, `scroll_max`, `page` | as before; drafts and targets are `Key`s |
| `rev`, `reader_rev` | rise when something outside / inside the reader may look different |

## Questions

```blood
Place.key(p) -> Key                                Place.is(p, key) -> bool
State.pages(s) -> u64                              State.slot(s, index) -> Option<view Place>
State.place_of(s, key) -> Option<u64>              State.is_present(s, key) -> bool
State.env(s, id) -> Option<view Env>               State.env_name(s, id) -> str
State.is_live(s, env) -> bool                      // false: this machine's cards and reader show old data
State.recovery(s) -> Recovery                      // what the empty centre should say
State.is_pairing(s) -> bool
attention(row) -> Attention                        // NeedsYou | Failed | Done | None
State.tally(s) -> Tally                            // of live machines: needs_you, failed, done, working. needed_you: last known of absent ones
State.needs_you_elsewhere(s) -> (u64, u64)         // on live machines: pages before, pages after
State.group(s, id) -> Option<Group>                // name, icon, members, spans, tally
State.asks_of(s, key) -> Vec<Ask>                  // Key { env, id: "" } for a machine's own requests
State.asks_shown(s, key) -> Vec<Ask>               // for the reader: with its machine's requests that grew out of this thread
State.waiting_at_machines(s) -> Option<(Key, Ask, u64)>   // the first that no card counts, and how many
State.asset(s, env, ref) -> Option<view AssetFile> // Loading, Ready with `path`, Failed with `text`
State.draft_index(s, key) -> Option<u64>
State.live_index(s) -> Option<u64>                 State.live(s) -> Option<view Utterance>
```

## Rules the interface can count on

- Places change only on Next, Prev and Arrange. A thread that appears is put where nobody is looking or at the end, and
  cannot be aimed at for `SETTLE_MS`. Before `laid_out`, `slot` is always None.
- Cards are laid out in T3's order, on Arrange and on the first start only. Attention is a count, a mark, and the key at the foot.
- Offer an answer only when the request's `can` has it. Otherwise `why` and `why_text` say why not. A launched thread opens by itself (`open_started`).
- `SELECT` with nothing open, looking at nothing, tries every machine again. `CANCEL` ends a pairing.
- `ThreadRow.rev` starts anew with each run of the core. A drawing's key needs `core_run` besides it.
- `needs_you_min` on a row: write "1 or more".

## What the app calls on the interface

`Ui.new`, `Ui.show`, `Ui.show_trial`, `Ui.take_extent` and `Ui.drawings` keep their signatures.
Pictures of the open thread are fetched by the model (the newest `AUTO_ASSETS`) and older items when the reader is scrolled to its top.
`FetchFile { ref }` fetches one that is older, or again after a failure: the interface sends it when a card is pressed.
