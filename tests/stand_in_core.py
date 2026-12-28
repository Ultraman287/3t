#!/usr/bin/env python3
"""A pretend core for the app in the simulator, for tests/stability and tests/routing. It has two halves.

As a program it is what the app starts (THREET_CORE names it): it joins descriptor 3 to the test's socket (STAND_IN) and ends
when either side does. As a module it is the test's side: `StandIn` answers every core that the app starts, in one process,
so that a test can remember across restarts and judge what arrived. Only the Python standard library: it runs on the headset.
"""
import json, os, socket, sys, threading

ENV = "machine"  # the one machine that the tests pretend to have

def j(m): return json.dumps(m, ensure_ascii=True).encode() + b"\n"
def row(i, rev=1, **k):
    return dict({"id": f"t{i}", "rev": rev, "title": f"Thread number {i}", "project": "p", "status": "working", "section": "working",
                 "preview": f"It did thing {rev} and then went on to the next one.", "updated_ms": 1_800_000_000_000 - i * 1000}, **k)
def rows(items, sync="live", first=True, last=True): return {"t": "threads", "env": ENV, "sync": sync, "first": first, "last": last, "items": items}
def machine(phase="online", **k): return {"t": "env", "item": dict({"id": ENV, "name": "Test machine", "phase": phase}, **k)}
def agent(i, k, state="running", **more):
    """Agent `k` of thread `t<i>`: a thread of its own, `t<i>-<k>`, that no list has."""
    return dict({"id": f"n{i}-{k}", "order": f"a{k}", "kind": "subagent", "title": f"Agent {k} of {i}", "state": state, "opens": True, "talks": True, "env": ENV, "thread": f"t{i}-{k}"}, **more)
def tree(i, nodes, state="live"): return {"t": "tree", "env": ENV, "thread": f"t{i}", "state": state, "first": True, "last": True, "items": nodes}
def lineage(thread, live=0, **k):
    """Of a thread by its id. An agent's names its parent, and brings its row."""
    parent = thread.rsplit("-", 1)[0]
    up = {} if parent == thread else {"up": [{"env": ENV, "thread": parent, "title": f"Thread {parent}", "opens": True}], "rel": "subagent", "row": dict(row(0), id=thread, title=f"Agent {thread}")}
    return dict({"t": "lineage", "env": ENV, "thread": thread, "talks": True, "live": live, "over": 0}, **up, **k)
def greeting(n, writes=False):
    """The first two lines of core number `n`."""
    return j({"t": "welcome", "v": 2, "core": f"core-{n}", "writes": writes, "features": ["older", "assets", "lineage"]}) + j({"t": "envs", "items": [machine()["item"]]})

class Connection:
    def __init__(s, sock): s.sock, s.alive, s.lock = sock, True, threading.Lock()
    def send(s, data):
        """Bytes as they are, or a message. False when the app has gone."""
        with s.lock:
            try: s.sock.sendall(data if isinstance(data, bytes) else j(data))
            except OSError: s.alive = False
        return s.alive
    def hang_up(s):
        s.alive = False
        try: s.sock.shutdown(socket.SHUT_RDWR)
        except OSError: pass

class StandIn:
    """Calls heard(connection, number of the core, message) for each line of the app. `ping` is answered unless `mute`."""
    def __init__(s, path, heard, mute=False):
        s.path, s.heard, s.mute, s.conns, s.stop = path, heard, mute, 0, False
        s.srv = socket.socket(socket.AF_UNIX); s.srv.bind(path); s.srv.listen(16)
        threading.Thread(target=s.accept, daemon=True).start()
    def environment(s): return {"THREET_CORE": os.path.abspath(__file__), "STAND_IN": s.path}
    def close(s): s.stop = True; s.srv.close()
    def accept(s):
        while not s.stop:
            try: sock, _ = s.srv.accept()
            except OSError: return
            s.conns += 1
            threading.Thread(target=s.serve, args=(Connection(sock), s.conns), daemon=True).start()
    def serve(s, c, n):
        buf = b""
        try:
            while data := c.sock.recv(65536):
                buf += data
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1); m = json.loads(line)
                    if m["t"] != "ping": s.heard(c, n, m)
                    elif not s.mute: c.send({"t": "pong", "n": m["n"]})
        except OSError: pass
        c.alive = False
        c.sock.close()

def relay(a, b):
    try:
        while data := a.recv(65536): b.sendall(data)
    except OSError: pass
    os._exit(0)

if __name__ == "__main__":
    app = socket.socket(fileno=3); test = socket.socket(socket.AF_UNIX); test.connect(os.environ["STAND_IN"])
    threading.Thread(target=relay, args=(app, test)).start()
    relay(test, app)
