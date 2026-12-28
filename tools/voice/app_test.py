"""app_test.py TMP OUT ONE.wav TWO.wav [scenario ...]: called by app_test.sh, which made the virtual microphone."""
import array, json, os, re, shutil, signal, subprocess, sys, threading, time, wave
tmp, out, one, two = sys.argv[1:5]
HEX = os.path.expanduser("~/3t/hex")
A, B = "gaze=-28,0", "gaze=28,13"   # two cards
START = 9000                        # by then Hex has its model
bad = 0

def check(ok, what):
    global bad
    bad += not ok
    print("  ok  " if ok else "  FAIL", what, flush=True)

def trimmed(path, name):
    "The same speech, ending with its last sound. Returns the new file and its length in ms."
    with wave.open(path) as w: rate, s = w.getframerate(), array.array("h", w.readframes(w.getnframes()))
    end = max(i for i, x in enumerate(s) if abs(x) > 600)
    new = f"{tmp}/{name}.wav"
    with wave.open(new, "wb") as w: w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(s[:end].tobytes())
    return new, end * 1000 // rate

def hex_pid():
    try: p = int(open(HEX + "/hex.pid").read())
    except (OSError, ValueError): return 0
    try: return p if os.readlink(f"/proc/{p}/exe") == HEX + "/bin/hex" else 0
    except OSError: return 0

class Run:
    """The app on a trace of (ms, words). A `note=` in it calls the function of that name when the app gets there."""
    def __init__(self, name, trace, on, end, kill_ms=0):
        self.dir = f"{tmp}/{name}"; shutil.rmtree(self.dir, ignore_errors=True); os.makedirs(self.dir + "/out")
        open(self.dir + "/trace", "w").write("".join(f"{t} {w}\n" for t, w in trace) + f"{end} gaze=0,0\n")
        env = dict(os.environ, THREET_DIR=self.dir, T3_SIM_TRACE=self.dir + "/trace", T3_SIM_OUT=self.dir + "/out", T3_SIM_SIZE="1200x800", T3_SIM_GRID="0", T3_SIM_PANELS="0")
        self.at = {}
        self.log = open(self.dir + "/log", "w")
        app = subprocess.Popen(["taskset", "-c", "0-3", out + "/threet-sim", "--fake"], env=env, stderr=self.log, stdout=self.log)
        csv, seen = self.dir + "/out/timing.csv", 0
        stop = time.time() + 60
        while app.poll() is None and time.time() < stop:
            try: text = open(csv).read()
            except OSError: text = ""
            for note in re.findall(r",([a-z]+)(?= |$)", text[seen:text.rfind("\n") + 1], re.M):
                if note in on and note not in self.at: self.at[note] = time.time(); threading.Thread(target=on[note]).start()
            seen = max(text.rfind("\n"), 0)
            if kill_ms and time.time() - stop + 60 > kill_ms / 1000: app.kill()
            time.sleep(0.01)
        if app.poll() is None: app.kill(); check(False, "the app did not end")
        app.wait(); self.text = open(self.dir + "/log").read()
        try: self.state = json.load(open(self.dir + "/state/fake.json"))
        except OSError: self.state = {"utterances": [], "drafts": []}

    def heard(self): return [u["text"] for u in self.state["utterances"]]
    def drafts(self): return [d["text"] for d in self.state["drafts"]]
    def frames(self): return next((l for l in self.text.splitlines() if l.startswith("frames ")), self.text[-300:])
    def judge(self, missed=3):
        m = re.search(r"frames (\d+), missed (\d+)", self.text)
        check(bool(m) and int(m[2]) <= missed, self.frames())
        time.sleep(0.3); check(not hex_pid(), "Hex left with the app")

def speak(path): return lambda: subprocess.run(["bash", "-c", 'play "$0"; wait', path])
def close(text, want): return text.rstrip(" .!?").lower().endswith(want)

W1, D1 = trimmed(one, "one"); W2, D2 = trimmed(two, "two")
LAST1, LAST2 = os.environ.get("LAST1", ""), os.environ.get("LAST2", "")   # the last word of each, to see whether it is whole

def whole():
    r = Run("whole", [(START - 500, A), (START, "down=talk note=down"), (START + D1 + 900, "down="), (START + D1 + 2600, "shot=heard")], {"down": speak(W1)}, START + D1 + 2700)
    print("      heard:", r.heard()); check(len(r.heard()) == 1 and close(r.heard()[0], LAST1), "one utterance under review, with its last word"); r.judge()

def tight():
    "TALK is let go about as the last word ends: connecting the player takes some 150 ms."
    for gap in (150, 250, 350):
        r = Run("tight", [(START - 500, A), (START, "down=talk note=down"), (START + D1 + gap, "down="), (START + D1 + 2300, "gaze=0,0")], {"down": speak(W1)}, START + D1 + 2400)
        print(f"      let go {gap} ms after speech + press:", r.heard())
    r.judge()

def short():
    r = Run("short", [(START - 500, A), (START, "down=talk"), (START + 120, "down="), (START + 300, "shot=short"), (START + 1500, "down=talk"), (START + 2200, "down="), (START + 2600, "shot=silent")], {}, START + 3200)
    check(not r.heard() and not r.drafts(), "neither a very short press nor silence leaves words"); r.judge()

def two_in_a_row():
    "The second press comes while the first words are still being written down."
    t2 = START + D1 + 1000
    r = Run("two", [(START - 500, A), (START, "down=talk note=first"), (START + D1 + 700, "down="), (START + D1 + 720, B), (t2, "down=talk note=second"),
        (t2 + D2 + 700, "down="), (t2 + D2 + 4900, "shot=two")], {"first": speak(W1), "second": speak(W2)}, t2 + D2 + 5000)
    print("      kept:", r.drafts(), " under review:", r.heard())
    check(len(r.drafts()) == 1 and close(r.drafts()[0], LAST1) and len(r.heard()) == 1 and close(r.heard()[0], LAST2), "the first is a draft of its thread, the second under review"); r.judge()

def dies():
    "Hex is killed while the wearer speaks. The recording waits for the next Hex."
    r = Run("dies", [(START - 500, A), (START, "down=talk note=down"), (START + 1000, "note=kill"), (START + D1 + 700, "down="), (START + D1 + 1200, "shot=writing"), (START + D1 + 12000, "shot=heard")],
        {"down": speak(W1), "kill": lambda: os.kill(hex_pid(), signal.SIGKILL)}, START + D1 + 12100)
    print("      heard:", r.heard()); check(len(r.heard()) == 1 and close(r.heard()[0], LAST1), "the words came all the same"); r.judge()

def killed():
    "kill -9 of the app leaves nothing behind."
    Run("killed", [], {}, 20000, kill_ms=8000)
    t = time.time()
    while hex_pid() and time.time() - t < 15: time.sleep(0.1)
    check(not hex_pid(), f"Hex was gone {time.time() - t:.1f} s after the app"); time.sleep(0.3)
    left = subprocess.run(["pgrep", "-f", "hex.sh serve"], capture_output=True, text=True).stdout.split()
    check(not left, f"no hex.sh is left {left}")

for name in sys.argv[5:] or ["whole", "tight", "short", "two_in_a_row", "dies", "killed"]:
    print(name, flush=True); globals()[name]()
    keep = os.path.join(out, "..", "voice"); os.makedirs(keep, exist_ok=True)
    for d, _, files in os.walk(tmp):
        for f in files:
            if f.endswith(".png"): shutil.copy(os.path.join(d, f), os.path.join(keep, f"{os.path.basename(os.path.dirname(d))}-{f}"))
print("FAILED" if bad else "ok"); sys.exit(bad > 0)
