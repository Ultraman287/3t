/** Attacks on the core's side of groups and lineage, against a pretend T3. tests/nav/run.sh core */
import assert from "node:assert/strict";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, test } from "node:test";
import type { Node } from "../../core/src/protocol.ts";
import { Server } from "../../core/src/server.ts";
import { FakeBackend, machine, node, row } from "../../core/test/fake-backend.ts";
import { Ui, wait } from "../../core/test/ui.ts";

const stops: (() => void)[] = [];
afterEach(() => { for (const f of stops.splice(0)) f(); });

function rig(machines = ["m"]) {
  const [a, b] = [new PassThrough(), new PassThrough()];
  const [mine, theirs] = [Duplex.from({ readable: a, writable: b }), Duplex.from({ readable: b, writable: a })];
  const backend = new FakeBackend();
  const server = new Server(backend, () => {});
  server.serve(theirs, () => {});
  const ui = new Ui(mine);
  stops.push(() => server.stop("stopping"));
  backend.machines = machines.map((m) => machine(m));
  for (const m of machines) { backend.list(m, [row("t"), row("u")]); backend.set(m, "t", {}); backend.set(m, "u", {}); }
  return { backend, ui };
}
async function open(r: ReturnType<typeof rig>, env = "m") {
  r.ui.send({ t: "open", env, thread: "t" });
  const view = r.ui.thread(env, "t");
  await r.ui.until("the thread", () => view.view?.state === "live");
  return view;
}
const agents = (r: ReturnType<typeof rig>, env = "m") => r.ui.send({ t: "agents", env, thread: "t", on: true });

// The other half of nav_model.blood's "the agents page is asked for again": the app opens anew after a gap, and the core started
// a view without agents. Only close, closed, gone and `on: false` end a look; T3's side of it starts anew with `open`.
test("a thread opened anew keeps its look at the agents", async () => {
  const r = rig();
  r.backend.tree("m", "t", [node("a")]);
  const view = await open(r);
  agents(r);
  await r.ui.until("the tree", () => view.tree?.nodes.size === 1);
  r.ui.send({ t: "open", env: "m", thread: "t" });
  await wait(80);
  const before = r.ui.lines.length;
  r.backend.tree("m", "t", [node("a"), node("b")]);
  await wait(200);
  assert.ok(r.ui.lines.slice(before).some((m) => m.t === "tree" || m.t === "node"), "the new agent is told");
  assert.deepEqual(r.backend.calls, ["open t", "look t true", "open t", "look t true"]);
  r.ui.send({ t: "close", env: "m", thread: "t" });
  r.ui.send({ t: "open", env: "m", thread: "t" });
  await wait(80);
  assert.deepEqual(r.backend.calls.slice(4), ["close t", "open t"], "closing ends it");
});

test("agents of equal ids on two machines stay with their machine", async () => {
  const r = rig(["m", "n"]);
  r.backend.tree("m", "t", [node("a", { title: "of m" })]);
  r.backend.tree("n", "t", [node("a", { title: "of n" }), node("b")]);
  const [m, n] = [await open(r, "m"), await open(r, "n")];
  agents(r, "m"); agents(r, "n");
  await r.ui.until("both", () => m.tree?.nodes.size === 1 && n.tree?.nodes.size === 2);
  assert.deepEqual([m.tree!.nodes.get("a")!.title, n.tree!.nodes.get("a")!.title], ["of m", "of n"]);
  r.backend.tree("n", "t", [node("b")]);
  await r.ui.until("one gone", () => n.tree!.nodes.size === 1);
  assert.equal(m.tree!.nodes.size, 1);
});

test("sixty agents that change and move for two seconds arrive as T3 has them", async () => {
  const r = rig();
  let seed = 9;
  const pick = (n: number) => ((seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0) / 2 ** 32 * n) | 0;
  const make = () => {
    const out: Node[] = [];
    for (let i = 0; i < 60; i++) if (pick(6) > 0) out.push(node(`a${i}`, { ...(out.length > 0 && pick(2) === 0 ? { under: out[pick(out.length)]!.id } : {}), state: pick(2) === 0 ? "running" : "done", title: `T${pick(9)}` }));
    return out;
  };
  let now = make();
  r.backend.tree("m", "t", now);
  const view = await open(r);
  agents(r);
  await r.ui.until("the tree", () => view.tree?.state === "live");
  for (let i = 0; i < 100; i++) { now = make(); r.backend.tree("m", "t", now); await wait(pick(3) === 0 ? 40 : 5); }
  await wait(200);
  const flat = (all: Iterable<Node>) => [...all].map((n) => `${n.id} ${n.under ?? "-"} ${n.state} ${n.title}`).sort();
  assert.deepEqual(flat(view.tree!.nodes.values()), flat(now));
});
