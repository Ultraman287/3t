#!/usr/bin/env python3
"""Random buttons, looks and headset states against the scripted feed.   monkey.py APP DIR [seeds] [minutes]
Runs in the simulator as fast as it goes; a crash or a hang prints its seed, and the same seed repeats it."""
import os, random, subprocess, sys
app, root = sys.argv[1], sys.argv[2]; seeds = int(sys.argv[3]) if len(sys.argv) > 3 else 20; minutes = int(sys.argv[4]) if len(sys.argv) > 4 else 10
B = ["select", "back", "talk", "next", "prev", "cancel", "mode", "recenter"]; bad = 0; frames = 0
for seed in range(seeds):
    r = random.Random(seed); d = f"{root}/{seed}"; os.makedirs(d + "/home", exist_ok=True); os.makedirs(d + "/data", exist_ok=True); t = 0; L = ["0 gaze=0,0"]
    while t < minutes * 60000:
        t += r.choice([14, 28, 50, 100, 300, 900]); k = r.random()
        if k < .45: L.append(f"{t} gaze=" + r.choice(["-28,13", "-28,0", "-28,-13", "28,13", "28,0", "28,-13", "0,0", "0,0", "off", "14,6"]))
        elif k < .9: L.append(f"{t} down=" + "+".join(r.sample(B, r.choice([0, 0, 1, 1, 1, 2, 3]))))
        elif k < .97: L.append(f"{t} scroll={r.choice([-1, 0, 0, 1])}")
        else: L.append(f"{t} state={r.choice(['idle', 'visible', 'focused', 'focused', 'focused'])}")
    L.append(f"{t+100} gaze=0,0"); open(d + "/trace", "w").write("\n".join(L) + "\n")
    env = dict(os.environ, HOME=d + "/home", THREET_DIR=d + "/data", T3_SIM_TRACE=d + "/trace", T3_SIM_OUT=d + "/out", T3_SIM_FAST="1", T3_SIM_PANELS="0", T3_SIM_SIZE="320x200")
    try: p = subprocess.run([app, "--fake", "--fake-sends", "--no-mic", "words of the monkey"], env=env, capture_output=True, text=True, timeout=60); code = p.returncode; tail = p.stderr
    except subprocess.TimeoutExpired as e: code = "HUNG"; tail = (e.stderr or b"").decode()
    for l in tail.splitlines():
        if l.startswith("frames "): frames += int(l.split()[1].strip(",")); last = l
    if code != 0: bad += 1; print(f"seed {seed}: {code}\n" + "\n".join(tail.splitlines()[:4]))
print(f"{seeds} seeds, {frames} frames, {bad} failed; last: {last}")
