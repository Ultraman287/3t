"""Films the headset's two eye cameras, for a demo.   eye_film.py OUT.mkv [SECONDS]      tools/record.sh --eye-cameras runs it.

SteamVR's dsp_service gives any program of the wearer the memory that the pictures arrive in. It is only read here, never written.
The film has the wearer's right eye above the left one, 512 x 512 each at 60 pictures a second, as the cameras give them (one is
upside down). Pictures come only while the headset is worn. They show your irises, which can identify you: look before you share.
Where things lie in that memory was found by others: github.com/Curtis-VL/FrameEyeCameraFeed and github.com/EyeTrackVR/EyeTrackVR.
"""
import mmap, os, signal, socket, struct, subprocess, sys, time

SIZE, FAR, SIDE, SLOTS, STRIDE = 0x1000000, 0x80000000, 512, 8, 0x40040
EYES = (("right", 0x80, 0xC0), ("left", 0x1001C0, 0x100200))  # which picture is newest; the first picture

def word(m, at): return struct.unpack_from("<I", m, at)[0]

def look():
    """The service's memory, and where in it the cameras' part begins."""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(3); s.connect("\0" + os.environ.get("DSP_SERVICE", "dsp_service"))
    _, fds, _, _ = socket.recv_fds(s, 256, 4)
    if not fds: sys.exit("the service gave no memory")
    s.sendall(struct.pack("<I", 0)); s.setblocking(False)  # 0: only the memory, no messages
    if os.lseek(fds[0], 0, os.SEEK_END) < SIZE: sys.exit("the memory is smaller than expected")
    data = mmap.mmap(fds[0], SIZE, mmap.MAP_SHARED, mmap.PROT_READ)
    maps = [data]
    try: maps.insert(0, mmap.mmap(fds[0], SIZE, mmap.MAP_SHARED, mmap.PROT_READ, offset=FAR))
    except (OSError, ValueError, OverflowError): pass
    for m in maps:
        for base in (0x234000, 0x124000):
            rate = struct.unpack_from("<f", m, base + 0x10)[0]
            if 0 < rate <= 240 and all(word(m, base + at) < SLOTS or word(m, base + at) == 0xFFFFFFFF for _, at, _ in EYES): return s, data, m, base, rate
    sys.exit("the eye cameras are not set up: is eye tracking on, and is this version of SteamVR known?")

def main():
    out, seconds = sys.argv[1], float(sys.argv[2]) if len(sys.argv) > 2 else 600
    sock, data, ctrl, base, rate = look()
    print(f"eye cameras at {rate:.0f} pictures a second", flush=True)
    film = subprocess.Popen(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{SIDE}x{2 * SIDE}", "-r", "60", "-i", "-",
                             "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-pix_fmt", "yuv420p", out], stdin=subprocess.PIPE, start_new_session=True)
    going = [True]
    for sig in (signal.SIGINT, signal.SIGTERM): signal.signal(sig, lambda *_: going.clear())
    last, held, seen, black = [None, None], [bytes(SIDE * SIDE)] * 2, [0, 0], time.time()
    print(f"started {black:.3f}", flush=True)
    start = time.monotonic(); n = 0
    try:
        while going and n < seconds * 60:
            for e, (_, at, ring) in enumerate(EYES):
                i = word(ctrl, base + at)
                if i < SLOTS and i != last[e]:
                    o = base + ring + i * STRIDE; held[e] = data[o:o + SIDE * SIDE]; last[e] = i; seen[e] += 1
            film.stdin.write(held[0]); film.stdin.write(held[1]); n += 1
            try:
                if sock.recv(4096) == b"": print("the service ended", flush=True); break
            except BlockingIOError: pass
            time.sleep(max(0, start + n / 60 - time.monotonic()))
    finally:
        film.stdin.close(); film.wait(20)
    print(f"{n} pictures in the film; new ones: right {seen[0]}, left {seen[1]}", flush=True)

main()
