# Navigation: groups, the list, agents

How threads, groups and agents are laid out, and why. Messages and types: `PROTOCOL.md` sections 4 and 5, `types.blood`,
`app/src/ui/lines.blood`, `fixtures/protocol/lineage.jsonl` and `overview.jsonl`. The tests are `tests/nav` and `tests/parity`.

## 1. In short

| | Shows | Changes |
|---|---|---|
| **Six places** left and right | what is alive: threads without a group, and groups as one card each | never under a look |
| **The list** in the centre, while nothing is open | everything, in T3's order and sections, groups fold in place | scrolls by the stick only |
| **The foot**: three keys under the centre | back, the agents, what needs you next | see section 5 |
| **The agents page** of an open thread | where it comes from, its agents as a tree | as the list |

Places are for looking up from work: few, large, where they were yesterday. The list is for finding: complete, in the order known
from the desktop. They show the same entries from the same rows, a press opens the same thing, and neither reorders the other. So
a place may be third while its row is first.

    all  --press a group-->  group  --press a thread-->  reader  --press an agent-->  reader (child) ...
     ^------ B/Y -----------'  ^------ B/Y ------------'  ^------------- B/Y --------'

Departures from the lead's direction, each with its reason below: **seven rows, not ten** (3); **sections are written in the first
row they have, not headings of their own**, which cost a row each (3); **the cue at the edge becomes a key** that goes there (5).

## 2. Places and groups

`Entry` is `Group { id }` or `Thread { key }`. The first arrangement holds, in T3's order, every thread without a group and every
group with a member that is pinned, active or working. Snoozed and settled ones are only in the list; a settled entry that is in a
place stays until Arrange. `State.slot(i)` gives a `Place` only where a thread stands, as now, so nothing that sends can take a
group for a thread.

**A group card**, 17 x 11 degrees like any other, has a second and third edge behind its top so that it differs in outline, and
from the top:

1. icon and name, up to two lines; right: the number of its live members. An emoji is drawn, a T3 icon name becomes the
   stacked-cards mark.
2. the mark and word of its most urgent member, `theme.urgency` as now, with the count: "2 need you", "3 working".
3. the four most urgent members, mark and title, one line each. Equal urgency: T3's order. "+3" if there are more.
4. foot: "5 agents working"; the machines if it spans two or more ("Workstation, Server"); "4 set aside" for snoozed and settled.

Requests and work count on live machines only. Members on a machine that is away are grey with "as last seen"; if all are, the
card is grey and says "Away".

**Opening one** puts its live members in the six places, in T3's order at that moment, paged as now. The name stands in the bands
above both columns, and the list in the centre scrolls to the group, unfolded. While it is open the order is fixed; a new member
goes to the end. A group of one still opens as a group. The page, and the list's scroll and folds, come back on the way out.

**What a thread card says of its agents**: "3 agents working" from `agents`. With `waiter_title` the status line names the child:
"Reviewer 2 needs approval" (`input`: "asks", `action`: "needs you elsewhere", `request`: "has a request"). The same words go in
rows and group cards.

**TALK on a group** sends nothing: "Which thread? Open the group first". SELECT with words waiting and the aim on a group opens
nothing and says the same.

## 3. The list

34 x 36 degrees, the reader's panel. A header of 3.1 degrees: the tally left, "8-14 of 41" right. Below, **seven rows of 34 x 4.7
degrees** (141 px):

    v  Release                 2 need you            5
          Reviewer 2 needs approval
       |  Fix the index                       12 min
          Working: reading 14 files      Workstation

- Two lines of text: title 26 px semibold, then 21 px. Left the mark; right the time and, below, the machine if it differs or
  titles repeat. Members are set in by 1.2 degrees.
- A section's name stands small in the first row it has. Pinned, Active, Working are open; Snoozed and Settled are one row each
  with their count, folded.
- A group has a row in each section it has members in, as in T3, and those rows fold apart. All begin folded except the one that
  is open in the places. A folded one still says how many need you. Pressing a **group's row folds or unfolds it in place**, with
  the row staying under the eye. Pressing its card opens it. That is the difference: the list opens *here*, the card opens *around
  you*.
- First, before Pinned: machines that need a person, and requests that belong to a machine and no thread. Last: the other
  machines, "12 older threads are only counted", "Pair another machine".

**Why seven.** A row spans the whole panel, so only the vertical error counts. A mean error of 1.3 degrees is about 1.04 per axis,
if normal and round:

| Row | Rows | Right row |
|---|---|---|
| pairing keys, 4.7 x 5.9 | | 97 % |
| **4.7** | **7** | **98 %** |
| 3.6 | 9 | 92 % |
| 3.1 | 10 | 86 % |

These are computed, not measured. The height is one constant. If wearing shows a vertical spread of 0.8 per axis (mean vertical
error 0.64) or less, nine rows give the same 98 %. Folding is what makes seven enough: 32 threads in six groups are about a dozen
rows.

**Aim.** The rows' places in the window are fixed; only what they hold moves, and only by the stick, by whole rows, at most 11 a
second.

- The engine locks on the centre as one region (`READER_SLOT`, now down to the foot of the keys), against the cards as today.
  Inside it the policy of the pairing keys decides: the row looked at is lit, a press takes the lit one, or the one before if that
  was left less than 110 ms ago. That is `Entry.meant`; move it out of `entry.blood`, unchanged, and use it for all three.
  `lock()` itself would refuse 2.15 degrees at each border and is wrong for rows that touch.
- Slots 100-106 are rows, 110-112 foot keys. Nothing is lit and a press does nothing for `SETTLE_MS` (225) after a step, a fold or
  anything that puts another thing in a lit row.
- The press carries the row's `LineOf`, not its number, and is refused if that row holds something else by then.
- **Looking never reorders.** The order is made when the list appears, on a stick step or a fold, or when the eyes have been off
  it for 1 s. In between rows change their words where they stand; one that is gone goes blank; one that would appear is counted
  in the header, "2 new". Every rebuild keeps the top row (or the pressed one) at its height, by `LineOf`.
- TALK over a row sends nothing, as over a group; on the agents page it says "Open an agent first" and records nothing. A row is
  where you go, a card or the reader is whom you speak to.

**Cost.** With 200 threads: building the rows under 0.7 ms or spread over frames; the panel redrawn at most every 66 ms; the light
on a row is its own panel, drawn once, and only one is visible for rows and keys together. If the panel is too slow to draw on the
headset, split it in two. That is the first thing to measure.

## 4. In a thread

**The path** replaces the first line of the reader's header: "Release > Fix the index > Reviewer 2". Group first if there is one,
then `up`, then the title. Too long: the middle goes, "Release > ... > Reviewer 2". It is not a target; the foot does that. On the
right for a child: "Read only, made by the provider. Write to Fix the index." or nothing.

**The agents page** takes the centre in the reader's stead, with the same rows and aim as the list. Its first rows are where the
thread comes from, the outermost first: "Comes from Fix the index", "Forked from ...", "Delegated by ... on Workstation". Then the
agents:

- order: those that need you, then running and waiting, pending, each with its children below it, set in by 1.2 degrees a level up
  to five; deeper ones stay there and show their level ("6").
- a parent whose child is active counts as active. Below each parent one folded row for the finished: "9 done, 1 failed". Then
  side chats, then forks.
- a workflow is a row whose steps are its children, the phase as eyebrow. Sixty steps with eight at work are ten rows.
- a row: title; model and what it waits for or does ("Waits for approval: run the migration on a copy"); right: how long, and the
  machine if another.
- pressing opens it. "Read only" is written on those with `talks: false` that open. One that cannot open says why instead: "On
  Render box, which this headset does not know", "Has no thread of its own".
- an agent on another machine shows "2 agents" and no children; opening it shows them.

The app sends `agents on` when the page opens and `off` when it closes; the counts on the key come from `lineage` without asking.

**The trail** is how back works. Opening from a card, a row or the key for what needs you starts or extends it: a card or row in
the overview starts a new one, an agent, an ancestor or the key adds a step. A step keeps the thread, reader or agents page, the
first row shown, and the item at the reader's top with its offset. Back opens the thread again and puts that item at that offset
once `items` arrived; if it is gone, the nearest by time; if it is older than what was sent, `older` is asked up to three times.
The last two steps keep their items, shown marked as old until the new ones come. The end of the trail is the overview as it was
left.

TALK and answers go to the thread in the reader, child or not, if `talks` and its rights allow. If not: "Read only. Write to Fix
the index", and nothing is recorded.

## 5. The foot

Under the centre, 34 x 5 degrees at elevation -21.4 (-18.9 to -23.9): three keys of 11 x 5 with 0.5 between. Larger than a row and
never moving.

| | Left | Middle | Right |
|---|---|---|---|
| All | "Search"; "Undo" for 10 s after Settle or Later (in the reader: middle) | New thread | what needs you |
| Group | "All threads" | New thread, "in Release": it joins the group | what needs you |
| Reader | where back leads: "Release", "Fix the index" | "Agents 3/12" at work / all, "12+" until complete; without agents and origin "This thread"; if nothing may be sent there, "All changes" if a turn changed files | what needs you |
| Page or picture | "Zoom"; "Enter" with the cursor in a field | "Delete a word" with the cursor in a field | "Add to message"; "Zoom" with the cursor in a field |
| Files of a turn or thread | "Back to the text" | "All changes" of the thread, from a turn's | what needs you |
| One file, a pull request | "Back to the files", or "to the text" if it is the only one | "Next file" with its name; the next pull request | what needs you |
| Agents page | "Back to the text" | nothing: it would do the same | what needs you |

**What needs you** reads "Approve, in Release / Fix the index", "+2" for more. It opens that thread; when a child waits, the
child. The open thread is left out. The order is T3's urgency, then the longest wait. On a page of six this replaces the cue at
the edge of the page, which said only the direction. It counts threads, not
rows, and leaves out what waits on a machine that is away. It takes a new meaning only while not lit or once its thread is open,
and is dead for `SETTLE_MS` after.

The foot is one panel, and its light the one that rows use. The key for a new thread is there only where one can be started: acting is on, the login allows it, and the machine has a project (in a group: one of the group's). It is hidden while someone speaks or a sheet or page is open: that is where
the 14 layers are nearly used up. Notices lie over the last rows of the list, which then cannot be pressed.

## 6. Buttons

| | Everywhere | |
|---|---|---|
| Trigger | what is lit or aimed at: card, row, key | words waiting to be sent come first, as now |
| B / Y | one step back | waiting words or a sheet; agents page; trail; group; else "Nothing to go back to" |
| Grip | speak | to a thread card or the reader only |
| D-pad, bumpers | next and previous six places, in the group if one is open; in a review the next and previous file or pull request | with words on show: previous takes back the last sentence, next joins or waits |
| Previous held 1 s on the first page | Arrange: T3's order now, settled entries out | in a group: its members |
| Stick | scrolls the centre: list, text or agents | |
| Stick click, A / X, recentre | as before | |

### Search

The left key of the list, if the core has `find`. The page stands in the place of the list (`Middle.Found`, `ui/found_lines.blood`) and has rows
of its own, so the list keeps its place and what was unfolded. Every grip there searches, wherever one looks, until the page is closed; its
utterance has the goal `.Find`, never comes under review, is never saved and has no way to `do` (`model/find.blood`). Back: thread, what was
found, list. Opening a group card closes the page. The query loses its small talk: "find the thread about the retry loop" asks for "retry loop".

## 7. States

| | |
|---|---|
| No machine, core broken, first load | the full screens of today, no list, no foot |
| Paired, no threads | list: "No threads yet", machines, "Pair another machine". Foot: New thread |
| Some machines loading | their rows as they come; the header says "Server is loading". No Arrange by itself |
| Cached, machine away | rows and members grey, "as last seen"; they open, from the cache. No request of theirs is offered by the key |
| 200 threads | section 3. Above that and older settled ones: counted in the last rows |
| Group on two machines | one card and row, by id. Members say their machine |
| Same names | ids decide. Where two visible entries share a name, each adds its machine, else its project, else its age. Two groups: the machines, else the first member |
| Group loses its last live member while open | it stays open, "Nothing live in Release", places as they were; back works; its card then says "Settled" until Arrange |
| Thread changes its group while open in the reader | the path changes, the trail does not |
| ... while its old group is open in the places | its card stays, with "Now in Search", until a page turn. The other group counts it at once |
| Group renamed member by member | the name last given, as `State.group` does now |
| Agents loading | origins and what the core holds at once, "Loading the finished ones" as last row |
| Agents failed | the same, "Finished ones could not be loaded", press tries again |
| Agents cached | grey, no running clocks |
| 60 agents, 5 deep, over 200 | section 4; "40 more finished" from `over_limit` |
| A lit agent finishes | it stays where it is and changes its mark; it moves under the fold at the next rebuild |
| Its thread was deleted | "This thread is gone"; back works; the step is skipped later |
| Restart of the app | `save.blood` gains optional entries and the open group. The trail is not kept |
