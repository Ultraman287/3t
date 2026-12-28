#!/usr/bin/env python3
"""A hostile core for the app in the simulator. Runs on the headset; tools: run.sh in this folder.

    storm.py APP OUT [scenario ...]        no scenario: all of them, each a fresh app with its own HOME

Each scenario prints one line: frames, missed, CPU and wall per frame, slowest frames, RSS, open files, cores started,
how the app ended. The app starts tests/stand_in_core.py instead of the core, so no server and no login is ever touched.
"""
import csv, os, shutil, subprocess, sys, threading, time
from stand_in_core import ENV, StandIn, greeting, j, machine, row, rows

def one(item): return j({"t": "thread", "env": ENV, "item": item})
def msg(i, text, kind="agent", streaming=False): return {"kind": kind, "id": f"m{i}", "text": text, "streaming": streaming, "at_ms": i}
def lists(items, limit=200_000):
    """The items in parts that keep to the protocol's longest line."""
    parts, size = [[]], 0
    for i in items:
        n = len(j(i))
        if parts[-1] and size + n > limit: parts.append([]); size = 0
        parts[-1].append(i); size += n
    return parts
def threads(n, rev=1):
    parts = lists([row(i, rev) for i in range(n)])
    return b"".join(j(rows(part, first=k == 0, last=k == len(parts) - 1)) for k, part in enumerate(parts))
def messages(items, tid="t0"):
    of = {"env": ENV, "thread": tid}; parts = lists(items)
    return j({"t": "view", **of, "state": "live"}) + b"".join(
        j({"t": "items", **of, "first": k == 0, "last": k == len(parts) - 1, "items": part}) for k, part in enumerate(parts))
def append(tid, i, at, text): return j({"t": "append", "env": ENV, "thread": tid, "id": i, "at": at, "text": text, "streaming": True})
def bent(old, new):
    """A good line with one thing wrong."""
    line = one(row(0, 9)); assert line.count(old) == 1
    return line.replace(old, new)
WORDS = "The quick brown fox jumps over the lazy dog while `code_like_this` and **bold** words go by. "

# Opens slot 0 (upper left) at 2 s, then looks at the reader and scrolls.
OPEN = "0 gaze=0,0\n1500 gaze=-28,13\n2000 down=select\n2050 down=\n2500 gaze=0,0\n4000 scroll=1\n5000 scroll=-1\n6000 scroll=0\n{end} gaze=0,0\n"
LOOK = "0 gaze=0,0\n1000 gaze=-28,13\n2000 gaze=28,13\n3000 gaze=28,-13\n4000 gaze=-28,-13\n5000 down=next\n5050 down=\n6000 down=next\n6050 down=\n{end} gaze=0,0\n"

class Hostile(StandIn):
    """`greet(h, conn, n)` answers core number n; `opened(h, conn, tid)` answers an open."""
    def __init__(s, path, greet, opened, mute):
        s.greet, s.opened = greet, opened
        super().__init__(path, s.answer, mute)
    def answer(s, c, n, m):
        # On threads of their own: they go on for as long as the app listens.
        if m["t"] == "hello": threading.Thread(target=s.greet, args=(s, c, n), daemon=True).start()
        elif m["t"] == "open" and s.opened: threading.Thread(target=s.opened, args=(s, c, m["thread"]), daemon=True).start()

def calm(count): return lambda h, c, n: c.send(greeting(n) + threads(count))
def every(period, make, count=8, first=None):
    def greet(h, c, n):
        c.send(greeting(n) + (first or threads(count)))
        k = 1
        while c.alive and not h.stop:
            time.sleep(period); k += 1
            c.send(make(k))
    return greet
def once(raw, count=8):
    """Sends a bad line two seconds in, from every core, as one with that state would."""
    def greet(h, c, n):
        c.send(greeting(n) + threads(count)); time.sleep(1.5); c.send(raw)
    return greet
def reply(items): return lambda h, c, tid: c.send(messages(items, tid))
def stream(chunk, period, start=()):
    def opened(h, c, tid):
        c.send(messages(list(start) + [msg(999, "", streaming=True)], tid)); at = 0
        while c.alive and not h.stop:
            time.sleep(period)
            c.send(append(tid, "m999", at, chunk)); at += len(chunk.encode())
    return opened
def stream_text():
    words = ["Then", "the", "`reducer`", "takes", "**every**", "event", "in", "order", "and", "returns"]
    def opened(h, c, tid):
        c.send(messages([msg(i, WORDS * 3, "user" if i % 4 == 0 else "agent") for i in range(40)] + [msg(999, "", streaming=True)], tid)); at = k = 0
        while c.alive and not h.stop:
            time.sleep(1 / 15); k += 5
            t = " ".join(words[(k + i) % 10] for i in range(5)) + ("\n\n" if k % 60 == 0 else " ")
            c.send(append(tid, "m999", at, t)); at += len(t.encode())
    return opened
def flap(h, c, n): c.send(greeting(n) + threads(8)); time.sleep(0.05); c.hang_up()

K64 = 64 * 1024
S = {  # name: (greet, opened, trace, seconds)
  "baseline":        (calm(8), reply([msg(i, WORDS * 3, "user" if i % 4 == 0 else "agent") for i in range(40)]), OPEN, 8),
  "threads-200":     (calm(200), None, LOOK, 8),
  "threads-1000":    (calm(1000), None, LOOK, 8),
  "burst-200":       (every(0.033, lambda k: threads(200, k)), None, LOOK, 10),
  "burst-1000":      (every(0.033, lambda k: threads(1000, k), 1000), None, LOOK, 10),
  "burst-one":       (every(0.002, lambda k: one(row(k % 200, k)), 200), None, LOOK, 10),
  "churn":           (every(0.033, lambda k: j(rows([row(k * 7 + i, k) for i in range(200)])), 200), None, LOOK, 20),
  "msgs-240x2k":     (calm(8), reply([msg(i, WORDS * 22, "user" if i % 4 == 0 else "agent") for i in range(240)]), OPEN, 8),
  "msgs-240x2k-paras": (calm(8), reply([msg(i, (WORDS * 2 + "\n\n") * 11, "user" if i % 4 == 0 else "agent") for i in range(240)]), OPEN, 8),
  "msgs-40x2k":      (calm(8), reply([msg(i, WORDS * 22, "user" if i % 4 == 0 else "agent") for i in range(40)]), OPEN, 8),
  "msgs-240x64k":    (calm(8), reply([msg(i, WORDS * 690) for i in range(240)]), OPEN, 10),
  "para-64k":        (calm(8), reply([msg(1, WORDS * 690)]), OPEN, 8),
  "word-64k":        (calm(8), reply([msg(1, "x" * K64)]), OPEN, 8),
  "code-64k":        (calm(8), reply([msg(1, "```\n" + "    let x = 1;\n" * 4300 + "```")]), OPEN, 8),
  "cjk-emoji-64k":   (calm(8), reply([msg(1, "\u65e5\u672c\u8a9e\U0001F680\u0627\u0644 " * 3000)]), OPEN, 8),
  "brackets-64k":    (calm(8), reply([msg(1, "[" * K64)]), OPEN, 10),
  "json-brackets":   (calm(8), reply([msg(1, "see " + "[[1,2],[3,4]]," * 4600)]), OPEN, 10),
  "pipes-4k":        (calm(8), reply([msg(1, "|" + "a|" * 2000)]), OPEN, 10),
  "pipes-64k":       (calm(8), reply([msg(1, "|" + "a|" * 32000)]), OPEN, 20),
  "control-chars":   (calm(8), reply([msg(1, "".join(chr(c) for c in range(32)) * 500), msg(2, "\u202e\u200d\ufffe" * 5000)]), OPEN, 8),
  "stream-fast":     (calm(8), stream("word ", 0.005, [msg(i, WORDS * 3) for i in range(40)]), OPEN, 20),
  "stream-long":     (calm(8), stream(WORDS, 0.02, [msg(i, WORDS * 22) for i in range(200)]), OPEN, 20),
  "flap":            (flap, None, LOOK, 15),
  # As agents really write: five words 15 times a second, a new paragraph every 60 words.
  "stream-real":     (calm(8), stream_text(), OPEN, 20),
  "ansi-log-64k":    (calm(8), reply([msg(1, "\x1b[32mPASS\x1b[0m src/some/file/name.test.ts (1.2 s)\n" * 1200, "user")]), OPEN, 10),
  "ansi-log-8k":     (calm(8), reply([msg(1, "\x1b[32mPASS\x1b[0m src/some/file/name.test.ts (1.2 s)\n" * 150, "user")]), OPEN, 8),
  "para-8k":         (calm(8), reply([msg(1, WORDS * 86)]), OPEN, 8),
  "table-wide":      (calm(8), reply([msg(1, ("|" + "cell|" * 40 + "\n") * 200)]), OPEN, 8),
  "off-and-on":      (every(0.033, lambda k: threads(200, k)), reply([msg(i, WORDS * 3) for i in range(40)]),
                      "0 gaze=0,0\n1500 gaze=-28,13\n2000 down=select\n2050 down=\n2500 gaze=-28,0\n3000 down=talk\n3500 state=idle\n9000 state=visible\n9200 state=focused down=\n10000 state=idle\n10100 state=focused\n10200 state=idle\n10300 state=focused\n{end} gaze=0,0\n", 13),
  "silent":          (calm(8), None, LOOK, 24),
  "soak":            (every(0.1, lambda k: threads(200, k) if k % 3 else one(row(k % 200, k)), 200), stream_text(),
                      "0 gaze=0,0\n1500 gaze=-28,13\n" + "".join(f"{t} down=select gaze=-28,13\n{t+50} down=\n{t+300} gaze=0,0\n{t+1500} scroll=1\n{t+2500} scroll=0\n{t+3500} down=back\n{t+3550} down=\n" for t in range(2000, 55000, 4000)) + "{end} gaze=0,0\n", 60),
  # One line each. The app should keep running; `cores` shows whether it gave the core up.
  "bad-not-json":    (once(b"}{ nonsense\n"), None, LOOK, 8),
  "bad-utf8":       (once(bent(b"Thread number 0", b"\xff\xfe\xc3")), None, LOOK, 8),
  "bad-surrogate":  (once(bent(b"Thread number 0", b"half \\ud83d")), None, LOOK, 8),
  "bad-nul":        (once(bent(b"Thread number 0", b"a\\u0000b")), None, LOOK, 8),
  "bad-null-field": (once(bent(b'"Thread number 0"', b"null")), None, LOOK, 8),
  "bad-no-id":      (once(bent(b'"id": "t0", ', b"")), None, LOOK, 8),
  "bad-float-ms":   (once(bent(b"1800000000000", b"1.5e12")), None, LOOK, 8),
  "bad-rev-max":     (once(one(row(0, 2**64 - 1))), None, LOOK, 8),
  "bad-ms-min":      (once(one(row(0, 9, updated_ms=-2**63))), None, LOOK, 8),
  "bad-ms-max":      (once(one(row(0, 9, updated_ms=2**63 - 1))), None, LOOK, 8),
  "bad-deep":        (once(b'{"t":"thread","x":' + b"[" * 200000 + b"]" * 200000 + b',"item":{"id":"t0"}}\n'), None, LOOK, 8),
  "bad-deep-open":   (once(b"[" * 5_000_000 + b"\n"), None, LOOK, 8),
  "bad-dup-ids":     (once(j(rows([row(0, k) for k in range(500)]))), None, LOOK, 8),
  "bad-empty-id":    (once(j(rows([row(0, 1, id=""), row(1, 1, title="", project="", preview="")]))), None, LOOK, 8),
  "bad-append":      (calm(8), lambda h, c, t: [c.send(messages([msg(1, "ab")], t)), [c.send(append(t, "m1", 2**63 - 1, "x")) for _ in range(200)]], OPEN, 8),
  "no-newline-40m":  (once(b"x" * 40_000_000), None, LOOK, 8),
}

def run(app, root, name):
    greet, opened, trace, secs = S[name]
    d = os.path.join(root, name); shutil.rmtree(d, ignore_errors=True); os.makedirs(d + "/home"); os.makedirs(d + "/data")
    open(d + "/trace", "w").write(trace.format(end=secs * 1000))
    b = Hostile(d + "/core.sock", greet, opened, mute=name == "silent")
    env = dict(os.environ, **b.environment(), HOME=d + "/home", THREET_DIR=d + "/data", T3_SIM_TRACE=d + "/trace", T3_SIM_OUT=d + "/out", T3_SIM_FAST="0", T3_SIM_PANELS="0", T3_SIM_SIZE="320x200", T3_SIM_GRID="0")
    if os.environ.get("STORM_ALLOC"): env["LD_PRELOAD"] = os.environ["STORM_ALLOC"]  # alloc.so, built from alloc.c
    if not app.endswith("-sim"):  # the headset's own runtime: hold ~/3t/xr.lock around this
        env.update(XDG_CONFIG_HOME=os.environ["HOME"] + "/.config", XDG_RUNTIME_DIR=f"/run/user/{os.getuid()}", DISPLAY=os.environ.get("DISPLAY", ":0"), TX_DEBUG="1")
    hears = "TX_MIC_TARGET" in os.environ  # a pretend microphone. Hex lies in the real home
    if hears: env["HOME"] = os.environ["HOME"]
    err = open(d + "/log", "wb"); t0 = time.time()
    p = subprocess.Popen([app, "--live"] + ([] if hears else ["--no-mic", "words"]) + ([] if app.endswith("-sim") else ["--seconds", str(secs)]), env=env, stdout=err, stderr=err)
    rss, fds = [], 0
    while p.poll() is None and time.time() - t0 < secs + 20:
        try:
            rss.append(int(open(f"/proc/{p.pid}/statm").read().split()[1]) * os.sysconf("SC_PAGESIZE") / 2**20); fds = max(fds, len(os.listdir(f"/proc/{p.pid}/fd")))
        except (OSError, IndexError): pass
        time.sleep(0.1)
    took = time.time() - t0
    hung = p.poll() is None
    if hung: p.kill(); p.wait()
    b.close()
    timing = list(csv.DictReader(open(d + "/out/timing.csv"))) if os.path.exists(d + "/out/timing.csv") else []
    timing = [r for r in timing if r.get("missed")]
    cpu = sorted(float(r["app_cpu_ms"]) for r in timing) or [0]
    slow = sorted(((float(r["app_wall_ms"]), float(r["t_ms"])) for r in timing), reverse=True)[:3]
    q = lambda v, f: v[min(len(v) - 1, int(len(v) * f))]
    end = "HUNG" if hung else "ok" if p.returncode == 0 else f"EXIT {p.returncode}"
    print(f"{name:15} {end:8} frames {len(timing):4} missed {timing[-1]['missed'] if timing else '?':>4}  cpu p50 {q(cpu,.5):6.2f} p99 {q(cpu,.99):7.2f} max {cpu[-1]:8.2f}"
          f"  wall max {' '.join(f'{w:.1f}@{t/1000:.1f}s' for w, t in slow)}  rss {'>'.join(f'{rss[int((len(rss)-1)*f)]:.1f}' for f in (.25,.5,.75,.95)) if rss else 0} MiB  fds {fds}  cores {b.conns}  {took:.1f}s", flush=True)
    a = [l.split() for l in open(d + "/log", errors="replace") if l.startswith("alloc:")]
    if a: print("    allocator: " + ", ".join(f"{l[4]} KiB" for l in a[::max(1, len(a) // 8)]) + f" live; {(int(a[-1][2]) - int(a[len(a)//2][2])) / max(1, len(a) - 1 - len(a)//2):.0f} calls/s")
    if not timing: print("    " + "\n    ".join(l for l in open(d + "/log", errors="replace").read().splitlines() if l.startswith(("frames ", "polls ", "link "))), flush=True)
    if end != "ok": print("    " + "\n    ".join(open(d + "/log", errors="replace").read().strip().splitlines()[-6:]), flush=True)

if __name__ == "__main__":
    if len(sys.argv) < 3: sys.exit(__doc__)
    for n in sys.argv[3:] or S: run(sys.argv[1], sys.argv[2], n)
