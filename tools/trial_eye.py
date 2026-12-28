"""Runs on the headset for trial_check.sh: a perfect eye for `threet-sim --trial`."""
import glob, os, shutil, subprocess

work = os.path.expanduser("~/3t/work/next")
box = work + "/trial"
shutil.rmtree(box, ignore_errors=True)
os.makedirs(box)
SEED = "1234"


def run(name, trace, shots):
    d = f"{box}/{name}"
    os.makedirs(d)
    open(d + "/in.trace", "w").write(trace)
    env = dict(os.environ, THREET_DIR=d, T3_SIM_TRACE=d + "/in.trace", T3_SIM_OUT=box if shots else d + "/out",
               T3_SIM_FAST="1", T3_SIM_GRID="0", T3_SIM_SIZE="1200x800", T3_SIM_PANELS="0")
    p = subprocess.run([work + "/out/threet-sim", "--trial", "--seed", SEED], env=env, capture_output=True, text=True, timeout=50)
    return p.stdout + p.stderr, open(glob.glob(d + "/traces/*.trace")[0]).read()


# Nobody presses: every cue times out after 6 s, which shows the plan.
_, plan = run("plan", "0 gaze=0,0\n150000 gaze=0,0\n", False)
cues = [l.split() for l in plan.splitlines() if l.startswith("cue ")]
start = int(next(l for l in plan.splitlines() if l.startswith("f ")).split()[1])
# The rests come from the same seeded stream, so their lengths are known too.
rests, end = [], start
for c in cues:
    rests.append((int(c[1]) - end) / 1e6)
    end = int(c[1]) + 6_000_000_000
frame = 1000 / 72
t, lines = 0.0, ["0 gaze=0,0"]
for i, (c, rest) in enumerate(zip(cues, rests)):
    kind, dot, away = c[4], f"{c[5]},{c[6]}", f"{c[8]},{c[9]}"
    on = t + rest
    if i in (0, 3):
        lines.append(f"{on + 100:.0f} shot=cue-{i}")
    lines.append(f"{on + 230:.0f} gaze={dot}")
    press = on + 900
    if kind == "away":
        # The second dot lights 350 ms after the card is steady; the eye leaves for it just before the press.
        press = on + 1000
        lines.append(f"{press - 60:.0f} gaze={away}")
        if not any("ring" in x for x in lines):
            lines.append(f"{press - 30:.0f} shot=ring")
    lines.append(f"{press:.0f} down=select")
    lines.append(f"{press + 60:.0f} down= gaze=0,0")
    t = press
lines.append(f"{t + 500:.0f} shot=result")
lines.append(f"{t + 700:.0f} gaze=0,0")
text, trace = run("live", "\n".join(lines) + "\n", True)
open(box + "/gaze.trace", "w").write(trace)
open(box + "/live.txt", "w").write(text)
