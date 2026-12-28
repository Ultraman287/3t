"""fake_hex.py DIR : stands in for Hex in the failure tests. The first sample byte of a recording decides what happens:
 w words   s words after 400 ms   n no words   h never answers finish   x refuses the audio   r drops the connection
 g answers finish with rubbish    k dies on the first audio of the first process, works in the next one"""
import json, os, socket, sys, threading, time
D = sys.argv[1]; n = 0; streams = {}; lock = threading.Lock(); t0 = time.time()
again = os.path.exists(D + "/died"); slow = float(os.environ.get("FAKE_LOAD", "0.2"))
s = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen(16)
os.makedirs(D, exist_ok=True)
open(D + "/tmp.json", "w").write(json.dumps({"port": s.getsockname()[1], "token": "hex_secret", "apiVersion": "1", "pid": os.getpid()})); os.replace(D + "/tmp.json", D + "/api.json")
def log(x): open(D + "/log", "a").write(x + "\n")
def out(c, st, body=b""): c.sendall(b"HTTP/1.1 %d X\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % (st, len(body)) + body)
def serve(c):
    global n
    try:
        b = b""
        while b"\r\n\r\n" not in b:
            d = c.recv(65536)
            if not d: return
            b += d
        h, b = b.split(b"\r\n\r\n", 1); L = h.decode().split("\r\n"); H = {k.lower(): v for k, v in (l.split(": ", 1) for l in L[1:])}
        m, p, _ = L[0].split(" "); want = int(H.get("content-length", 0))
        while len(b) < want: b += c.recv(65536)
        if H.get("authorization") != "Bearer hex_secret": log("BAD TOKEN"); return out(c, 401)
        if p == "/streams":
            if time.time() - t0 < slow: return out(c, 503, b'{"code":"model-not-loaded"}')
            with lock:
                live = [x for x in streams.values() if not x["end"]]
                if live: log("busy"); return out(c, 409, b'{"code":"stream-busy"}')
                n += 1; streams[n] = {"pcm": b"", "end": False}
            return out(c, 201, json.dumps({"id": n, "ownerToken": f"tok{n}", "model": "m", "partials": True, "leaseMs": 10000}).encode())
        _, _, i, op = p.split("/"); st = streams[int(i)]
        if H.get("x-hex-stream-token") != "tok" + i: log("BAD STREAM TOKEN"); return out(c, 404)
        if op == "cancel": st["end"] = True; log("cancel"); return out(c, 204)
        if op == "heartbeat": return out(c, 204)
        k = chr(st["pcm"][0]) if st["pcm"] else (chr(b[0]) if b else "?")
        if op == "audio":
            if k == "x": st["end"] = True; return out(c, 409, b'{"code":"transcription-failed"}')
            if k == "k" and not again: open(D + "/died", "w"); os._exit(3)
            if len(b) % 2 or len(b) > 262144 or want != len(b): log("BAD AUDIO")
            st["pcm"] += b; return out(c, 204)
        if op == "events":
            c.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {\"type\":\"ready\"}\n\n: keep-alive\n\n"); last = 0
            while not st["end"]:
                w = len(st["pcm"]) // 16000
                if w > last: last = w; c.sendall(b'data: {"type":"partial","segment":0,"stable":"half \\"%d","tentative":" secs"}\n\n' % w)
                time.sleep(.01)
            return
        if op == "finish":
            if k == "h":
                while not st["end"]: time.sleep(.02)
                return
            if k == "r": st["end"] = True; return
            if k == "s": time.sleep(.4)
            if st["end"]: return out(c, 409, b'{"code":"stream-cancelled"}')
            st["end"] = True
            if k == "g": return out(c, 200, b"{nonsense")
            return out(c, 200, json.dumps({"text": "" if k == "n" else f" words\n{len(st['pcm'])} é ", "segments": [], "durationMs": 1}).encode())
    except OSError: pass
    finally: c.close()
while True: threading.Thread(target=serve, args=(s.accept()[0],), daemon=True).start()
