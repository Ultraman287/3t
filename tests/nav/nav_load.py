#!/usr/bin/env python3
"""Frame times and layers of groups, the list and the agents page under load. Runs on the headset; tools: run.sh in this folder.

    nav_load.py APP OUT [scenario ...]     PAGE=file.html  the page that "everything" opens; TALK=speech.wav  what it hears, through
                                           tools/voice/virtual_mic.sh and Hex. Without them it goes the same way with less to do.
    lines as tests/stability/storm.py prints them, then how many layers were on show
"""
import csv, os, random, subprocess, sys, threading, time
import storm
from stand_in_core import ENV, agent, greeting, j, lineage, row, rows, tree

N = 200
def grouped(i, rev=1, g=None):
    g = (None if i % 3 == 0 else f"g{i // 12}") if g is None else g
    state = ["working", "ready", "ready", "approval", "ready", "input", "failed"][(i + rev) % 7]
    return dict(row(i, rev, status=state, section="working" if state == "working" else "active", order=f"{1000 + i}"), **({"group": g, "group_name": f"Release {g}"} if g else {}))
def threads(rev=1): return j(rows([grouped(i, rev) for i in range(N)]))
def greet(period):
    """200 threads in 17 groups and by themselves; then one row changes, regroups, goes or comes every `period`."""
    def f(h, c, n):
        c.send(greeting(n) + threads()); r = random.Random(4); k = 1
        while period and c.alive and not h.stop:
            time.sleep(period); k += 1; i = r.randrange(N)
            if r.random() < .1: c.send({"t": "thread_gone", "env": ENV, "id": f"t{i}"})
            else: c.send({"t": "thread", "env": ENV, "item": grouped(i, k, f"g{r.randrange(17)}" if r.random() < .1 else None)})
    return f
def nodes(k): return [agent(0, i, ["running", "waiting", "done", "failed"][(i + (k if i < 20 else 0)) % 4], text=f"Step {k} of something longer", **({"under": f"n0-{i // 4}"} if i > 12 else {})) for i in range(1, 61)]
class Family:
    """Sixty agents, one of which changes every `period`."""
    def __init__(s, period): s.period = period
    def __call__(s, h, c, tid):
        where = {"env": ENV, "thread": tid}
        c.send(lineage(tid, 30, over=30, complete=True))
        c.send(storm.messages([storm.msg(i, storm.WORDS * 3) for i in range(40)], tid))
        c.send(dict(tree(0, nodes(0)), thread=tid)); k = 0
        while s.period and c.alive and not h.stop:
            time.sleep(s.period); k += 1; c.send(dict(where, t="node", item=nodes(k)[k % 20])); c.send(lineage(tid, 30 + k % 2, over=30))

def everything(h, c, tid):
    """A page at the end of a long thread, sixty agents, and every kind of change at once."""
    heard = h.heard
    def fetch(c, n, m):
        if m["t"] == "fetch": c.send({"t": "asset", "env": ENV, "ref": m["ref"], "state": "ready", "path": PAGE, "mime": "text/html", "bytes": os.path.getsize(PAGE)})
        else: heard(c, n, m)
    if PAGE: h.heard = fetch
    if TALK: threading.Thread(target=speak, args=(c,), daemon=True).start()
    c.send(lineage(tid, 30, over=30, complete=True))
    c.send(storm.messages([storm.msg(i, storm.WORDS * 3) for i in range(40)] + [{"kind": "visual", "id": "page", "title": "The page", "ref": "page", "height": 600}, storm.msg(99, "", streaming=True)], tid))
    c.send(dict(tree(0, nodes(0)), thread=tid)); k = at = 0; more = "Then the `reducer` takes **every** event. "
    while c.alive and not h.stop:
        time.sleep(0.05); k += 1; c.send(dict(env=ENV, thread=tid, t="node", item=nodes(k)[k % 20])); c.send(lineage(tid, 30 + k % 2, over=30))
        if 160 < k < 400: c.send(storm.append(tid, "m99", at, more)); at += len(more)
def speak(c):
    while c.alive: subprocess.run(["bash", "-c", 'play "$0"; wait', TALK])
PAGE, TALK = (os.path.abspath(os.environ[k]) if os.environ.get(k) else "" for k in ("PAGE", "TALK"))

GAZE = "".join(f"{t} gaze=5,{y}\n" for t, y in zip(range(1500, 9000, 300), [8, 3.5, -1, -6, -10] * 5))
# Everything folds open: rows of the list, the stick, a group card, its members, back.
WALK = "0 gaze=0,0\n1500 gaze=0,3.5\n2000 down=select\n2050 down=\n2600 scroll=-1\n4600 scroll=1\n5600 scroll=0 gaze=-28,0\n6200 down=select\n6250 down=\n7000 down=next\n7050 down=\n7600 down=back\n7650 down=\n8200 down=next\n8250 down=\n{end} gaze=0,0\n"
AGENTS = "0 gaze=0,0\n1500 gaze=-28,13\n2000 down=select\n2050 down=\n2600 gaze=0,-21.4\n3200 down=select\n3250 down=\n3800 gaze=0,3.5\n4400 scroll=-1\n5600 scroll=1\n6600 scroll=0\n7000 gaze=0,8\n7500 down=select\n7550 down=\n8200 down=back\n8250 down=\n{end} gaze=0,0\n"
# The page fills the reader's place, is scrolled and pressed; then words for the thread, and its agents. Hex has its model after 9 s.
ALL = ("0 gaze=0,0\n1500 gaze=-28,13\n2000 down=select\n2050 down=\n2600 gaze=0,-9\n3200 shot=card\n3300 down=select\n3350 down=\n6500 scroll=-1 gaze=0,-3\n7500 scroll=1\n8500 scroll=0 shot=page\n"
       "10000 down=talk\n12000 shot=talking\n14000 down=\n14500 shot=writing\n17000 shot=words\n17200 down=cancel\n17250 down=\n17600 down=back\n17650 down=\n18200 gaze=0,-21.4\n18700 down=select\n18750 down=\n"
       "19500 gaze=0,3 scroll=-1\n20500 scroll=0 shot=agents\n21000 down=back\n21050 down=\n{end} gaze=0,0\n")
storm.S = {
    "list-200": (greet(0), None, WALK, 10),
    "list-200-look": (greet(0.1), None, "0 gaze=0,0\n" + GAZE + "{end} gaze=0,0\n", 10),
    "list-200-storm": (greet(0.02), None, WALK, 10),
    "agents-60": (greet(0), Family(0), AGENTS, 10),
    "agents-60-storm": (greet(0.1), Family(0.05), AGENTS, 10),
    "everything": (greet(0.1), everything, ALL, 22),
}

if __name__ == "__main__":
    if len(sys.argv) < 3: sys.exit(__doc__)
    for n in sys.argv[3:] or storm.S:
        storm.run(sys.argv[1], sys.argv[2], n)
        seen = [r for r in csv.DictReader(open(f"{sys.argv[2]}/{n}/out/timing.csv")) if r.get("missed")]
        late = [float(r["app_cpu_ms"]) for r in seen if float(r["t_ms"]) > 1000]
        print(f"    layers at most {max(int(r['visible']) for r in seen)}, frames over 2 ms after the first second {sum(x > 2 for x in late)} of {len(late)}, p99 there {sorted(late)[int(len(late) * .99)]:.2f}")
