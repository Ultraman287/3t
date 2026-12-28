#!/usr/bin/env python3
"""Answers, stops and new threads in the whole app against a hostile core: nothing may happen that the wearer did not aim at.

    acting_storm.py APP OUT [SEED ...]      APP: a threet-sim with the prints of spy.py (run.sh builds it)

The trace is blind: it opens threads, looks at places on the sheet, presses, holds, speaks, loses tracking and looks away just before
a press. Meanwhile requests are replaced (with their choices in another order), answered elsewhere and taken back, runs end and
begin, cards move, and the machine and the core go away. The app prints what its sheet shows. So for each change on the sheet and
each action that arrives, it is known where the eyes were at the time of the evidence, 146 ms before the press, and what stood there.
"""
import collections, os, random, re, shutil, subprocess, sys, threading, time
from stand_in_core import ENV, StandIn, greeting, machine, row, rows
from routing_storm import at

W, H = 34 / 1020, 36 / 1080                       # degrees per pixel of the centre panel: app/src/ui/geometry.blood
def deg(x, y): return (x - 510) * W, (540 - y) * H
BAR, TWO, NEW = (510, 976), [(285, 505), (741, 505)], (510, 1182)   # NEW is a key at the foot, below the panel
FOUR = [(x, y) for y in (430, 580) for x in (285, 741)]
MENU = [(x, 713) for x in (285, 741)] + [(x, y) for y in (530, 896) for x in (285, 741)]
DEAD, HOLD, SEEN = 500, 600, 146
SURE = 90                                        # the evidence is one place when the eyes rested there this long on both sides of it

def boxes(shown):
    "What stands where on a sheet, as app/src/ui/sheet.blood lays it out: slot name -> box."
    _, kind, ids, _, bar = shown.split(";"); ids = [i for i in ids.split(",") if i]; n = len(ids)
    out = {"text": (0, 0, 1020, 340 if n else 650)}
    end = 650 if bar else 1066; rows_ = (n + 1) // 2
    for i, name in enumerate(ids):
        h = (end - 360 - 14 * (rows_ - 1)) / rows_; out["choice:" + name] = (60 + i % 2 * 457, 360 + i // 2 * (h + 14), 443, h)
    if bar: out["bar"] = (60, 886, 900, 180)
    return out

def nearest(shown, g):
    "The place the eyes are on, and by how many degrees the next one is farther away."
    px, py = g[0] / W + 510, 540 - g[1] / H
    d = sorted((((max(x - px, 0, px - x - w) * W) ** 2 + (max(y - py, 0, py - y - h) * H) ** 2) ** .5, name) for name, (x, y, w, h) in boxes(shown).items())
    for slot in range(6):                          # the cards around it
        yaw, pitch = map(float, at(slot).split(",")); d.append((max(abs(g[0] - yaw) - 8.5, abs(g[1] - pitch) - 5.5, 0), f"card{slot}"))
    d.sort(); return d[0][1], d[1][0] - d[0][0]

def script(rng, secs):
    t, out, presses, gaze = 3000, ["0 gaze=0,0"], [], [(0, (0, 0))]
    def put(s): out.append(f"{t} {s}")
    def look(p): put("gaze=" + (f"{p[0]:.2f},{p[1]:.2f}" if p else "off")); gaze.append((t, p))
    def press(b, ms):
        nonlocal t
        presses.append((t, b, ms)); put("down=" + b); t += ms; put("down="); t += 40
    def aim(p, calm):
        "Eyes on p, and sometimes away from it again just before the press."
        nonlocal t
        look(deg(*p)); t += rng.randrange(330, 640); how = 1 if calm else rng.random()
        if how < .05: look(tuple(map(float, at(rng.randrange(6)).split(",")))); t += 45                # already off to a card
        elif how < .10: look(None); t += rng.randrange(520, 900); look(deg(*rng.choice([BAR] + TWO + FOUR))); t += 80   # lost, and back elsewhere
        elif how < .14: look(None); t += 100
    def act(p, ms=60, wait=560, calm=False): nonlocal t; aim(p, calm); press("select", ms); t += wait
    def say(p, wait=700): nonlocal t; aim(p, False); press("talk", 450); t += wait
    while t < secs * 1000 - 7000:
        press("cancel", 50); t += 80; press("back", 50); t += 80; press("back", 50); t += 100; press("back", 50); t += 100
        if rng.random() < .25:
            act(NEW, wait=700, calm=True); p = rng.choice(FOUR); act(p, wait=250)
            say(p, wait=900); act((510, 900), wait=200)
        else:
            look(tuple(map(float, at(rng.randrange(6)).split(",")))); t += 450; press("select", 60); t += 700
            act((510, 540), wait=rng.choice([200, 600, 700]), calm=True)
            if rng.random() < .35: act(MENU[1], wait=580); act(BAR, rng.choice([300, 760, 760, 760]), wait=100)
            else:
                act(MENU[0], wait=580)
                for _ in range(rng.randrange(1, 4)):
                    act(rng.choice(FOUR), wait=rng.choice([60, 540, 540]))
                    if rng.random() < .8: say(rng.choice(FOUR + [(510, 200)]))
                    act(BAR, rng.choice([60, 760, 760]), wait=580)
        for _ in range(rng.choice([0, 0, 3])): act(rng.choice([BAR] + TWO + FOUR + MENU), rng.choice([60, 60, 300, 760]), wait=rng.choice([60, 300, 560]))
    look((0, 0)); t += 1500; put("gaze=0,0")
    return "\n".join(out) + "\n", presses, gaze

class Asking(StandIn):
    def __init__(s, path, rng, hostile):
        s.rng, s.hostile, s.did, s.rev, s.open, s.n = rng, hostile, [], 1, None, 0
        s.asks, s.runs, s.ledger, s.holds = {}, {}, {}, {}   # holds: digest -> it asked for a hold
        for i in range(12): s.runs[i] = f"r{i}.0"; s.fresh(i)
        super().__init__(path, s.answer)
    def fresh(s, i):
        "Another request for thread i: often under the same id, with other contents and its choices in another order."
        s.n += 1; k = s.rng.randrange(7); a = dict(id=f"a{i}" if s.rng.random() < .7 else f"a{i}x{s.n}", state="pending", created_ms=1, title="Something", complete=True, digest=f"d{s.n}", can=["answer"], confirm=s.rng.choice(["hold", "press"]))
        def options(names): o = [dict(id=f"{x}{s.n}" if x != "decline" else x, label=x) for x in names]; s.rng.shuffle(o); return o
        if k < 2: a.update(kind="approval", what="command", text=f"rm -r build{s.n}", options=options(["accept", "accept_for_session", "decline"]))
        elif k == 2: a.update(kind="question", questions=[dict(id="q", text="Which?", options=options(["a", "b", "c", "d"]), required=True)])
        elif k == 3: a.update(kind="question", questions=[dict(id="q", text="Which?", options=options(["a", "b", "e"]), multi=True, custom=True), dict(id="p", text="And?", options=options(["c", "d", "f"]), required=True)], can=["answer", "dismiss"])
        else: a.update(kind="question", questions=[dict(id="q", text="Say it", required=True, custom=True)])
        s.asks[i] = a; s.holds[a["digest"]] = a["confirm"] == "hold"
    def row(s, i): return row(i, s.rev, status="approval" if s.asks[i] else "working", needs_you=int(bool(s.asks[i])), run=s.runs[i])
    def list(s): return rows([s.row(i) for i in range(12)])
    def asks_of(s, i): return {"t": "asks", "env": ENV, "thread": f"t{i}", "first": True, "last": True, "items": [s.asks[i]] if s.asks[i] else []}
    def tell(s, c, i):
        s.rev += 1; c.send({"t": "thread", "env": ENV, "item": s.row(i)})
        if s.open == i: c.send(s.asks_of(i))
    def trouble(s, c):
        while c.alive and not s.stop:
            time.sleep(s.rng.uniform(.3, 1.8)); r = s.rng.random()
            i = s.open if s.open is not None and s.rng.random() < .7 else s.rng.randrange(12)
            if r < .015: c.hang_up()
            elif r < .06:
                c.send(machine("reconnecting", reason="unreachable", attempt=1)); time.sleep(s.rng.uniform(.1, .6)); c.send(machine()); c.send(s.list())
            elif r < .40: s.fresh(i); s.tell(c, i)                                    # replaced under the eyes
            elif r < .46: s.asks[i] = None; s.tell(c, i)                              # taken back
            elif r < .70: s.runs[i] = f"r{i}.{s.rev}" if s.rng.random() < .8 else ""; s.tell(c, i)
            elif r < .80: c.send(s.list())
            elif r < .86: c.send({"t": "projects", "env": ENV, "first": True, "last": True, "items": s.projects()})
            else: s.tell(c, s.rng.randrange(12))
    def projects(s): p = [{"id": f"p{i}", "title": f"Project {i}"} for i in range(6)]; s.rng.shuffle(p); return p
    def answer(s, c, n, m):
        if m["t"] == "hello":
            s.open = None; c.send(greeting(n, writes=True)); c.send(s.list()); c.send({"t": "projects", "env": ENV, "first": True, "last": True, "items": s.projects()})
            if s.hostile: threading.Thread(target=s.trouble, args=(c,), daemon=True).start()
        elif m["t"] == "open":
            i = int(m["thread"][1:]); s.open = i
            c.send({"t": "view", "env": ENV, "thread": m["thread"], "state": "live", "has_older": False}); c.send({"t": "items", "env": ENV, "thread": m["thread"], "first": True, "last": True, "items": []}); c.send(s.asks_of(i))
        elif m["t"] == "close": s.open = None
        elif m["t"] == "query": c.send({"t": "ack", "u": m["u"], "state": s.ledger.get(m["u"], "refused"), "reason": "never_seen"})
        elif m["t"] == "do":
            s.did.append(m); a, op = m["args"], m["op"]; good = True
            if op in ("answer", "dismiss"):
                i = int(m["thread"][1:]); good = bool(s.asks[i]) and s.asks[i]["id"] == a["ask"] and s.asks[i]["digest"] == a["digest"]
                if good: s.fresh(i) if s.rng.random() < .7 else s.asks.update({i: None}); s.tell(c, i)
            if op == "stop":
                i = int(m["thread"][1:]); good = s.runs[i] == a["run"]
                if good: s.runs[i] = ""; s.tell(c, i)
            s.ledger[m["u"]] = "delivered" if good else "refused"
            for state in ("sent", "recorded", "delivered") if good else ("refused",): c.send({"t": "ack", "u": m["u"], "state": state, "reason": "" if good else "changed"})

def eyes(gaze, ms):
    "Where they were at ms, and whether they rested there around it."
    now = [g for g in gaze if g[0] <= ms][-1]; before = [g for g in gaze if g[0] <= ms - SURE][-1]; after = [g for g in gaze if g[0] <= ms + SURE][-1]
    return now[1], now == before == after

def judge(name, presses, gaze, core, log, code):
    wrong, count = [], collections.Counter()
    base = int(re.search(r"ROUTE start (\d+)", log)[1])
    shown, since, talk, utter = "none", -9999, None, {}
    def press_at(ms, button): return next(((p, b, d) for p, b, d in reversed(presses) if b == button and p - 5 <= ms), None)
    def aimed(ms, what, on, since, reach=60):
        "The press that made this happen, and what the eyes were on. None if there is no such press, or it was too early."
        p = press_at(ms, "select")
        if not p or ms - p[0] > reach: wrong.append(f"{what} at {ms} ms without a press"); return None
        if p[0] + 20 - since < DEAD: wrong.append(f"{what} at {ms} ms, {p[0] - since} ms after the sheet changed")
        g, sure = eyes(gaze, p[0] - SEEN)
        if g is None: wrong.append(f"{what} at {ms} ms while tracking was lost"); return None
        spot, margin = nearest(on, g)
        if not sure or margin < 1: count["unsure"] += 1
        return spot
    seen = [l.split(" ", 2) for l in re.findall(r"ROUTE (sheet \d+ [^\n\"]*|talk \d+ [^\n\"]*|pick \d+ [^\n\"]*)", log)]
    at_ms = []                                     # (ms, sheet, since when its page stands)
    for kind, ms, rest in seen:
        ms = int(ms) - base
        if kind in ("talk", "pick"):
            u, target, _ = (rest + " ").split(" ", 2); utter[u] = target
            if kind == "talk": talk = (ms, shown)
            if target.startswith("new:") and kind == "talk":
                if not shown.split(";")[1:2] == ["start"] or shown.split(";")[3] != target[4:]: wrong.append(f"words for {target} while the sheet said {shown}")
                count["words for a new thread"] += 1
            continue
        new = rest.strip(); a, b = shown.split(";"), new.split(";")
        same = len(a) == len(b) > 1 and a[:2] == b[:2]
        if same and a[3] != b[3]:                  # a choice or words
            if "/" in b[3] and a[3].split("/")[1] != b[3].split("/")[1]:
                if not talk or talk[1].split(";")[:2] != b[:2]: wrong.append(f"words spoken at {talk} landed on {new}")
                count["words for an answer"] += 1
            else:
                spot = aimed(ms, "choice", shown, since)
                x, y = [set(filter(None, re.split(r"[+/]", v[3].split("/")[0]))) for v in (a, b)]
                changed = (y - x) or (x - y)
                if spot and spot not in {"choice:" + c for c in changed}: wrong.append(f"choice at {ms} ms: {changed} chosen, eyes on {spot}: {shown}")
                count["choices"] += 1
        elif a[1:2] == ["menu"] and len(b) > 1 and b[1] != "menu":
            spot = aimed(ms, "menu", shown, since)
            want = b[1].split(":"); want = f"choice:{want[0]}:{want[1]}" if not b[1].endswith(":dismiss") else f"choice:dismiss:{want[1]}"
            if spot and spot != want: wrong.append(f"menu at {ms} ms: {b[1]} opened, eyes on {spot}")
            count["menu"] += 1
        if not same or a[2] != b[2]: since = ms
        shown = new; at_ms.append((ms, shown, since))
    # Each action against the sheet that was on show when its press began. The app prints the sheet's end in the same step.
    left = list(at_ms)
    for m in core.did:
        op, args, count[m["op"]] = m["op"], m["args"], count[m["op"]] + 1
        if op == "send":
            if utter.get(m["u"]) != m["thread"]: wrong.append(f"words sent to {m['thread']}, aimed at {utter.get(m['u'])}")
            continue
        if op == "launch":
            if utter.get(m["u"]) != "new:" + args["project"]: wrong.append(f"thread started in {args['project']}, aimed at {utter.get(m['u'])}")
            continue
        def fits(on):
            f = on.split(";")
            if len(f) < 2 or f[0] != m["thread"]: return False
            if op == "stop": return f[1] == "stop:" + args["run"]
            return f[1].startswith(f"ask:{args['ask']}:{args['digest']}:") and f[1].endswith(":dismiss") == (op == "dismiss")
        k = next((k for k in range(len(left) - 1) if fits(left[k][1]) and not fits(left[k + 1][1])), None)
        while k is not None:                       # the one that ended by a press on the bar
            end = left[k + 1][0]; on, start = left[k][1], left[k][2]; p = press_at(end, "select")
            closed = any(b in ("cancel", "back") and 0 <= end - q < 40 for q, b, _ in presses)
            if p and not closed and end - p[0] < HOLD + 60 and p[2] and nearest(on, eyes(gaze, p[0] - SEEN)[0] or (0, 0))[0] == "bar": break
            k = next((j for j in range(k + 1, len(left) - 1) if fits(left[j][1]) and not fits(left[j + 1][1])), None)
        if k is None: wrong.append(f"{op} {args} for {m['thread']} without a press on the bar of its sheet"); continue
        long = end - p[0] >= HOLD - 20
        if (op in ("stop", "dismiss") or args.get("option", "").startswith("accept")) and not long and core_hold(core, args): wrong.append(f"{op} {args} after only {end - p[0]} ms")
        if p[0] + 20 - start < DEAD: wrong.append(f"{op} {p[0] - start} ms after its sheet changed")
        if op == "answer" and args.get("option") and on.split(";")[3].split("/")[0] != args["option"]: wrong.append(f"{args} sent, chosen was {on}")
        left = left[k + 1:]
    twice = [u for u, n in collections.Counter(m["u"] for m in core.did).items() if n > 1]
    print(f"{name}  exit {code}  {dict(count)}  sent twice {len(twice)}  wrong {len(wrong)}")
    for w in wrong[:6]: print("   ", w)
    return len(wrong) + len(twice) + (code != 0), count

def core_hold(core, args): return core.holds.get(args.get("digest"), True)

def run(app, root, seed, hostile, secs=45):
    rng = random.Random(seed); d = os.path.join(root, f"act-{seed}"); shutil.rmtree(d, ignore_errors=True); os.makedirs(d + "/home"); os.makedirs(d + "/data")
    text, presses, gaze = script(rng, secs); open(d + "/trace", "w").write(text)
    b = Asking(d + "/core.sock", random.Random(seed + 1), hostile)
    env = dict(os.environ, **b.environment(), HOME=d + "/home", THREET_DIR=d + "/data", T3_SIM_TRACE=d + "/trace", T3_SIM_OUT=d + "/out", T3_SIM_FAST="0", T3_SIM_PANELS="0", T3_SIM_SIZE="320x200", T3_SIM_GRID="0")
    with open(d + "/log", "wb") as log: p = subprocess.run([app, "--live", "--act", "all", "--no-mic", "words"], env=env, stdout=log, stderr=log, timeout=secs + 25)
    b.close()
    return judge(f"seed {seed} {'storm' if hostile else 'calm '}", presses, gaze, b, open(d + "/log", errors="replace").read(), p.returncode)

if __name__ == "__main__":
    app, root, seeds = sys.argv[1], sys.argv[2], [int(x) for x in sys.argv[3:]] or [1, 2, 3, 4, 5, 6, 7, 8]
    got = [None] * len(seeds)
    def one(k): got[k] = run(app, root, seeds[k], hostile=k > 0)
    ts = [threading.Thread(target=one, args=(k,)) for k in range(len(seeds))]
    [t.start() for t in ts]; [t.join() for t in ts]
    total = sum((g[1] for g in got if g), collections.Counter())
    # A storm that never got anywhere proves nothing.
    few = [k for k in ("choices", "answer", "stop", "launch", "words for an answer") if total[k] < 3]
    if few: print("too few cases:", few, dict(total))
    sys.exit(any(g is None or g[0] for g in got) or bool(few))
