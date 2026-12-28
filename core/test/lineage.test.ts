/** Lineage and agents of an open thread, from the backend to an interface that checks every line. */
import assert from "node:assert/strict";
import { PassThrough, Duplex } from "node:stream";
import { afterEach, test } from "node:test";
import { agentLines } from "../src/family.ts";
import { type FromCore, LIMITS, type Node } from "../src/protocol.ts";
import { Server } from "../src/server.ts";
import { FakeBackend, machine, node, row } from "./fake-backend.ts";
import { Ui, wait, whole } from "./ui.ts";

const stops: (() => void)[] = [];
afterEach(() => { for (const f of stops.splice(0)) f(); });

function rig() {
  const [a, b] = [new PassThrough(), new PassThrough()];
  const [mine, theirs] = [Duplex.from({ readable: a, writable: b }), Duplex.from({ readable: b, writable: a })];
  const backend = new FakeBackend();
  const server = new Server(backend, () => {});
  server.serve(theirs, () => {});
  const ui = new Ui(mine);
  stops.push(() => server.stop("stopping"));
  backend.machines = [machine("m")];
  backend.list("m", ["t", "u", "v", "w"].map((id) => row(id)));
  for (const id of ["t", "u", "v", "w"]) backend.set("m", id, {});
  return { backend, ui };
}
async function open(r: ReturnType<typeof rig>, thread = "t") {
  r.ui.send({ t: "open", env: "m", thread });
  const view = r.ui.thread("m", thread);
  await r.ui.until("the thread", () => view.view?.state === "live");
  return view;
}
const looks = (r: ReturnType<typeof rig>) => r.backend.calls.filter((c) => c.startsWith("look"));

test("the feature is announced, and lineage stands before the first live view", async () => {
  const r = rig();
  const view = await open(r);
  assert.ok(r.ui.welcome!.features.includes("lineage"));
  const order = r.ui.lines.map((m) => (m.t === "view" ? `view ${m.state}` : m.t)).filter((x) => x === "lineage" || x === "view live");
  assert.deepEqual(order, ["lineage", "view live"]);
  assert.deepEqual([view.lineage!.talks, view.lineage!.live], [true, 0]);
});

test("nobody asks for agents before they are looked at", async () => {
  const r = rig();
  r.backend.tree("m", "t", [node("a")]);
  const view = await open(r);
  await wait(80);
  assert.deepEqual(looks(r), []);
  assert.equal(view.tree, undefined);
  r.ui.send({ t: "agents", env: "m", thread: "t", on: true });
  await r.ui.until("the tree", () => view.tree?.state === "live" && view.tree.nodes.size === 1);
  assert.deepEqual(looks(r), ["look t true"]);
});

test("agents of a thread that is not open are nobody's", async () => {
  const r = rig();
  await open(r);
  r.ui.send({ t: "agents", env: "m", thread: "u", on: true });
  r.ui.send({ t: "ping", n: 1 });
  await r.ui.until("the answer", () => r.ui.last("pong"));
  await wait(50);
  assert.deepEqual([looks(r), r.ui.of("tree"), r.ui.of("notice")], [[], [], []]);
});

test("changes come as single nodes, parents before what is under them and after it when they go", async () => {
  const r = rig();
  const view = await open(r);
  r.ui.send({ t: "agents", env: "m", thread: "t", on: true });
  r.backend.tree("m", "t", [node("a")]);
  await r.ui.until("the tree", () => view.tree?.nodes.size === 1);
  const before = r.ui.of("tree").length;
  r.backend.tree("m", "t", [node("a"), node("b", { under: "a" }), node("c", { under: "b" })]);
  await r.ui.until("three", () => view.tree!.nodes.size === 3);
  r.backend.tree("m", "t", [node("a", { state: "done" })]);
  await r.ui.until("one", () => view.tree!.nodes.size === 1);
  assert.equal(r.ui.of("tree").length, before, "no whole tree for that");
  assert.deepEqual(r.ui.of("node").map((m) => m.item.id), ["b", "c", "a"]);
  assert.deepEqual(r.ui.of("node_gone").map((m) => m.id), ["c", "b"]);
});

test("off, close, a fourth thread and a deleted thread end the look", async () => {
  const r = rig();
  const view = await open(r);
  const on = (thread: string) => r.ui.send({ t: "agents", env: "m", thread, on: true });
  on("t");
  await r.ui.until("the tree", () => view.tree);
  r.ui.send({ t: "agents", env: "m", thread: "t", on: false });
  await r.ui.until("off", () => looks(r).length === 2);
  const trees = r.ui.of("tree").length;
  r.backend.tree("m", "t", [node("a")]);
  await wait(80);
  assert.equal(r.ui.of("tree").length + r.ui.of("node").length, trees, "nothing after off");
  on("t");
  await open(r, "u");
  await open(r, "v");
  await open(r, "w");
  assert.equal(view.view!.state, "closed");
  assert.ok(r.backend.calls.includes("close t"));
  assert.equal(r.backend.agents("m", "t"), undefined);
  on("w");
  await r.ui.until("its tree", () => r.ui.thread("m", "w").tree);
  r.backend.set("m", "w", { state: "gone" });
  await r.ui.until("the end", () => looks(r).at(-1) === "look w false");
});

test("after a failure, on again asks again and sends everything", async () => {
  const r = rig();
  const view = await open(r);
  r.backend.tree("m", "t", [node("a")], { state: "failed", text: "No answer" });
  r.ui.send({ t: "agents", env: "m", thread: "t", on: true });
  await r.ui.until("the failure", () => view.tree?.state === "failed");
  assert.equal(view.tree!.text, "No answer");
  r.ui.send({ t: "agents", env: "m", thread: "t", on: true });
  await r.ui.until("a second", () => r.ui.of("tree").length === 2);
  assert.deepEqual(looks(r), ["look t true", "look t true"]);
  r.backend.tree("m", "t", [node("a")]);
  await r.ui.until("live", () => view.tree!.state === "live");
});

test("the row of a thread without a list counts its own changes, and a broken one is replaced", async () => {
  const r = rig();
  r.backend.from("m", "t", { talks: true, live: 0, row: row("t") });
  const view = await open(r);
  assert.equal(view.lineage!.row!.rev, 1);
  r.backend.from("m", "t", { talks: true, live: 1, row: row("t") });
  await r.ui.until("a change", () => view.lineage!.live === 1);
  assert.equal(view.lineage!.row!.rev, 1, "the row is the same");
  r.backend.from("m", "t", { talks: true, live: 1, row: row("t", { title: "new" }) });
  await r.ui.until("a new row", () => view.lineage!.row!.rev === 2);
  r.backend.from("m", "t", { talks: true, live: 1, row: row("t", { updated_ms: -1 }) });
  await r.ui.until("the plain row", () => view.lineage!.row!.status === "other");
});

test("200 large agents come in parts, and nothing breaks into them", async () => {
  const r = rig();
  const many = Array.from({ length: LIMITS.nodes }, (_, i) => node(`n${i}`, { text: "x".repeat(1000), title: "y".repeat(1000), ...(i > 0 ? { under: `n${i - 1 - (i % 3)}` } : {}) }));
  many.forEach((n, i) => { if (i > 0 && i - 1 - (i % 3) < 0) delete n.under; });
  r.backend.tree("m", "t", many);
  const view = await open(r);
  r.ui.send({ t: "agents", env: "m", thread: "t", on: true });
  await r.ui.until("all of them", () => view.tree?.complete && view.tree.nodes.size === LIMITS.nodes);
  assert.ok(r.ui.of("tree").length > 1);
  const from = r.ui.lines.findIndex((m) => m.t === "tree");
  assert.ok(r.ui.lines.slice(from, from + r.ui.of("tree").length).every((m) => m.t === "tree"));
});

test("an agent that breaks the protocol stands there without its details, and keeps those under it", () => {
  const logs: string[] = [];
  const bad = node("a", { title: "x".repeat(5000) });
  const { list } = agentLines({ env: "e", thread: "t" }, { state: "live", items: [bad, node("b", { under: "a" })] }, null, 24, (l) => logs.push(l));
  const { items } = list[0] as Extract<FromCore, { t: "tree" }>;
  assert.deepEqual(items.map((n) => [n.id, n.kind]), [["a", "other"], ["b", "subagent"]]);
  assert.equal(logs.length, 1);
  assert.ok(!logs[0]!.includes("xxx"), "a log never holds text of a thread");
});

test("500 random trees: after every line each node hangs under one that is there, and the end is right", () => {
  let seed = 11;
  const below = (n: number): number => Math.floor(((seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0) / 2 ** 32) * n);
  const grow = (): Node[] => {
    const ids = Array.from({ length: 12 }, (_, i) => `n${i}`).sort(() => below(3) - 1).slice(0, below(13));
    return ids.map((id, i) => node(id, { state: below(2) ? "running" : "done", order: String(below(3)), ...(i > 0 && below(3) > 0 ? { under: ids[below(i)]! } : {}) }));
  };
  let sent = null;
  const held = new Map<string, Node>();
  for (let round = 0; round < 500; round++) {
    const items = grow();
    const now = agentLines({ env: "e", thread: "t" }, { state: "live", items }, sent, 40, assert.fail);
    for (const m of [...now.list, ...now.lines]) {
      if (m.t === "tree") { held.clear(); for (const n of m.items) held.set(n.id, n); }
      else if (m.t === "node") held.set(m.item.id, m.item);
      else if (m.t === "node_gone") assert.ok(held.delete(m.id));
      whole(held);
    }
    assert.deepEqual([...held].sort(), items.map((n) => [n.id, n] as const).sort());
    sent = now.sent;
  }
});
