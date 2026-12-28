#!/usr/bin/env python3
"""The whole app in the simulator against a hostile core, checking where each send lands. Runs on the headset.

    routing_storm.py APP OUT [SEED ...]      APP: a threet-sim with the prints of spy.py (run.sh builds it)

Each cycle looks at one card, holds TALK, looks at another, perhaps turns the page, releases and presses SELECT.
Between the cycles it wanders: rows of the list, keys at the foot, agents of agents, groups, and back.
Meanwhile the core falls over, forgets what it sent, loses its machine, loses answers, removes, returns and adds threads, and moves them between groups.
Known by construction: which card was looked at when TALK went down, and what stood there, from the app's own places.
"""
import os, random, shutil, subprocess, sys, threading, time
from stand_in_core import ENV, StandIn, agent, greeting, lineage, machine, row, rows, tree

YAW, ROW = (-28, 28), (13, 0, -13)
def at(slot): return f"{YAW[slot // 3]},{ROW[slot % 3]}"


def script(rng, secs):
    """The trace and, for each cycle, what must happen: (talk_ms, slot, page, kind, pick)."""
    t, out, plan, page = 3000, ["0 gaze=0,0"], [], 0
    def put(s): out.append(f"{t} {s}")
    while t < secs * 1000 - 6000:
        slot, other, kind = rng.randrange(6), rng.randrange(6), rng.choice(["steady", "steady", "blink", "leave", "gap"])
        put(f"gaze={at(slot)}"); t += rng.randrange(420, 700)
        if kind == "blink": put("gaze=off"); t += 100
        if kind == "leave": put(f"gaze={at(other)}"); t += 45          # eyes already on the next card
        if kind == "gap":                                              # tracking lost for a while, back on another card
            put("gaze=off"); t += rng.randrange(520, 900); put(f"gaze={at(other)}"); t += 80
        plan.append([t, slot, page, kind, other]); put("down=talk"); t += 60
        put(f"gaze={at(other)}"); t += rng.randrange(300, 700)
        turn = rng.choice([None, None, "next", "prev"])
        if turn:
            put(f"down=talk+{turn}"); t += 60; put("down=talk"); t += 200
            page = min(page + 1, 1) if turn == "next" else max(page - 1, 0)
        put("down="); t += 900                                         # the words arrive 500 ms after the release
        # First where the eyes are: that names the thread, or is refused. Then on the words, which sends them.
        put("down=select"); t += 60; put("down="); t += 200; put("gaze=0,-14"); t += 350
        for _ in range(2): put("down=select"); t += 60; put("down="); t += 420
        put("down=cancel"); t += 60; put("down="); t += 250
        put("down=cancel"); t += 60; put("down="); t += 200
        for _ in range(rng.choice([0, 0, 0, 1, 2])):                      # rows and keys; never TALK, so nothing here may send
            put(f"gaze={rng.uniform(-14, 14):.1f},{rng.choice([13, 8, 3.5, -1, -6, -10, -15, -21.4, -21.4])}"); t += rng.randrange(420, 700)
            put("down=select"); t += 60; put("down="); t += 150
            if rng.random() < .3: put("scroll=-0.8"); t += rng.randrange(100, 500); put("scroll=0"); t += 100
            if rng.random() < .3: put("down=back"); t += 60; put("down="); t += 300
        if page and rng.random() < .5: put("down=prev"); t += 60; put("down="); t += 200; page = 0
    put("gaze=0,0"); t += 1500; put("gaze=0,0")
    return "\n".join(out) + "\n", plan

class Hostile(StandIn):
    """Remembers across the cores that the app starts, as the real one does on disk."""
    def __init__(s, path, rng, hostile):
        s.rng, s.hostile, s.sends, s.ledger, s.gone, s.extra, s.rev = rng, hostile, [], {}, set(), 0, 1
        s.lost_ledger, s.group = False, {2: "g", 5: "g", 9: "h"}
        super().__init__(path, s.answer)
    def row(s, i): g = s.group.get(i); return row(i, s.rev, **({"group": g, "group_name": f"Group {g}"} if g else {}))
    def list(s): return [s.row(i) for i in range(12 + s.extra) if i not in s.gone]
    def one(s, i): return {"t": "thread", "env": ENV, "item": s.row(i)}
    def trouble(s, c):
        while c.alive and not s.stop:
            time.sleep(s.rng.uniform(.15, .9)); s.rev += 1; r = s.rng.random()
            if r < .02: c.hang_up()                                                   # it falls over
            elif r < .03: s.ledger = {}; s.lost_ledger = True; c.hang_up()            # and its record is unreadable after
            elif r < .14:                                                             # the machine is away for a moment
                c.send(machine("reconnecting", reason="unreachable", attempt=1)); c.send(rows(s.list(), "cached"))
                time.sleep(s.rng.uniform(.1, .8))
                c.send(machine()); c.send(rows(s.list()))
            elif r < .30: i = s.rng.randrange(12); s.gone.add(i); c.send({"t": "thread_gone", "env": ENV, "id": f"t{i}"})
            elif r < .60 and s.gone: c.send(s.one(s.gone.pop()))
            elif r < .68 and s.extra < 18: s.extra += 1; c.send(s.one(11 + s.extra))
            elif r < .74: i = s.rng.randrange(12); s.group[i] = s.rng.choice([None, "g", "h"]); c.send(rows(s.list()))
            elif r < .85: c.send(rows(s.rng.sample(s.list(), len(s.list()))))
            else: c.send({"t": "thread", "env": ENV, "item": s.rng.choice(s.list())})
    def answer(s, c, n, m):
        if m["t"] == "hello":
            c.send(greeting(n, writes=True)); c.send(rows(s.list()))
            if s.hostile: threading.Thread(target=s.trouble, args=(c,), daemon=True).start()
        elif m["t"] == "open":
            where = {"env": ENV, "thread": m["thread"]}
            c.send(dict(where, t="view", state="live")); c.send(dict(where, t="items", first=True, last=True, items=[{"kind": "agent", "id": f"m-{m['thread']}", "at_ms": 1, "text": "Words."}]))
            c.send(lineage(m["thread"], 2))
        elif m["t"] == "agents" and m["on"]: c.send(dict(tree(0, [dict(agent(0, k), id=f"{m['thread']}-{k}", thread=f"{m['thread']}-{k}") for k in (1, 2)]), thread=m["thread"]))
        elif m["t"] == "query":
            if m["u"] in s.ledger: c.send({"t": "ack", "u": m["u"], "state": s.ledger[m["u"]]})
            else: c.send({"t": "ack", "u": m["u"], "state": "unknown" if s.lost_ledger else "refused", "reason": "never_seen", "text": "Never seen"})
        elif m["t"] == "do":
            s.sends.append((time.time(), m["u"], m["thread"], m["args"]["text"]))
            if m["u"] in s.ledger: return
            s.ledger[m["u"]] = "delivered"
            k = s.rng.random() if s.hostile else 1
            if k < .15: c.hang_up()
            elif k < .3: c.send({"t": "ack", "u": m["u"], "state": "unknown"})
            else:
                for state in ("sent", "recorded", "delivered"): c.send({"t": "ack", "u": m["u"], "state": state})

def run(app, root, seed, hostile, secs=45):
    rng = random.Random(seed); d = os.path.join(root, f"{seed}-{'storm' if hostile else 'calm'}"); shutil.rmtree(d, ignore_errors=True)
    os.makedirs(d + "/home"); os.makedirs(d + "/data")
    text, plan = script(rng, secs); open(d + "/trace", "w").write(text)
    b = Hostile(d + "/core.sock", random.Random(seed + 1), hostile)
    env = dict(os.environ, **b.environment(), HOME=d + "/home", THREET_DIR=d + "/data", T3_SIM_TRACE=d + "/trace", T3_SIM_OUT=d + "/out", T3_SIM_FAST="0", T3_SIM_PANELS="0", T3_SIM_SIZE="320x200", T3_SIM_GRID="0")
    with open(d + "/log", "wb") as log: p = subprocess.run([app, "--live", "--act", "thread:" + ",".join(f"t{i}" for i in range(30)), "--no-mic", "words"], env=env, stdout=log, stderr=log, timeout=secs + 12)
    b.close()
    # The lines that run.sh makes the app print: "ROUTE start MS", and "ROUTE talk|pick MS UTTERANCE TARGET PAGE".
    seen = [l.split("ROUTE ")[1].split() for l in open(d + "/log", errors="replace") if "ROUTE " in l]
    base = int(next(l[1] for l in seen if l[0] == "start"))
    return judge(seed, hostile, plan, b, [[l[0], int(l[1]) - base] + l[2:] for l in seen if l[0] != "start"], p.returncode)

def judge(seed, hostile, plan, b, seen, code):
    talks = [(int(l[1]), l[2], l[3], l[4].split(",")) for l in seen if l[0] == "talk"]
    picks = {l[2]: (l[3], l[4].split(",")) for l in seen if l[0] == "pick"}
    wrong, asked, locked = [], 0, 0
    want = {}
    for ms, u, target, page in talks:
        c = min(plan, key=lambda x: abs(x[0] - ms))
        if abs(c[0] - ms) > 60: wrong.append(f"{u}: TALK at {ms} ms matches no cycle"); continue
        _, slot, _, kind, other = c
        stood = page[slot]
        if target == "?": asked += 1
        else:
            locked += 1
            if kind == "gap":
                if other != slot: wrong.append(f"{u}: {kind} at {ms} ms: named {target} (looked at slot {slot} until the gap, then 80 ms at {other}) instead of asking")
            elif target != stood: wrong.append(f"{u}: {kind} at {ms} ms: locked {target}, looked at {stood}")
        want[u] = target
    dup = [u for _, u, _, _ in b.sends if sum(1 for s in b.sends if s[1] == u) > 1]
    for _, u, tid, _ in b.sends:
        expect = picks[u][0] if want.get(u) == "?" and u in picks else want.get(u)
        if tid != expect: wrong.append(f"{u}: sent to {tid}, target was {expect}")
    kinds = {}
    for w in wrong:
        k = w.split(": ")[1].split(" ")[0]; kinds[k] = kinds.get(k, 0) + 1
    print(f"seed {seed} {'storm' if hostile else 'calm '}  exit {code}  talks {len(talks)} locked {locked} asked {asked} picked {len(picks)} sends {len(b.sends)} sent twice {len(set(dup))}  wrong {len(wrong)} {kinds or ''}")
    for w in wrong[:4]: print("   ", w)
    return len(wrong) + len(dup)

if __name__ == "__main__":
    app, root, seeds = sys.argv[1], sys.argv[2], [int(x) for x in sys.argv[3:]] or [1, 2, 3, 4]
    bad = [0] * len(seeds)
    def one(k): bad[k] = run(app, root, seeds[k], hostile=k > 0)
    ts = [threading.Thread(target=one, args=(k,)) for k in range(len(seeds))]
    [t.start() for t in ts]; [t.join() for t in ts]
    sys.exit(sum(bad) > 0)
