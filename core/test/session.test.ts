import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { afterEach, test } from "node:test";
import { type Ask, LIMITS } from "../src/protocol.ts";
import { Server } from "../src/server.ts";
import { agent, FakeBackend, machine, row, T0 } from "./fake-backend.ts";
import { Ui, wait } from "./ui.ts";

const open: (() => void)[] = [];
afterEach(() => {
  for (const f of open.splice(0).reverse()) f();
});

/** Two ends of a pipe that holds little, so that a reader who stops reading is felt soon, as on a real socket. */
function pipe(): [Duplex, Duplex] {
  const ends: Duplex[] = [];
  const end = (n: number): Duplex => {
    let release: (() => void) | null = null;
    const d: Duplex = new Duplex({
      read() {
        const go = release;
        release = null;
        go?.();
      },
      write(chunk, _encoding, done) {
        if (ends[1 - n]!.push(chunk)) done();
        else (ends[1 - n] as Duplex & { wait(f: () => void): void }).wait(done);
      },
      final(done) {
        ends[1 - n]!.push(null);
        done();
      },
    });
    return Object.assign(d, { wait: (f: () => void) => (release = f) });
  };
  ends.push(end(0), end(1));
  return [ends[0]!, ends[1]!];
}

function rig(hello?: object | null) {
  const backend = new FakeBackend();
  const logs: string[] = [];
  const server = new Server(backend, (l) => logs.push(l));
  const [mine, theirs] = pipe();
  let ended = "";
  server.serve(theirs, (why) => (ended = why));
  const ui = new Ui(mine, hello);
  open.push(() => server.stop("stopping"));
  return { backend, server, ui, logs, core: theirs, ended: () => ended };
}

/** One machine with one open thread. */
async function reading(items = [agent("a", "Hello")]) {
  const r = rig();
  r.backend.machines = [machine("m")];
  r.backend.list("m", [row("t")]);
  r.backend.set("m", "t", { items });
  r.ui.send({ t: "open", env: "m", thread: "t" });
  const view = r.ui.thread("m", "t");
  await r.ui.until("the thread", () => view.view?.state === "live" && view.items.length === Math.min(items.length, LIMITS.items));
  return { ...r, view };
}

test("welcome, then machines, then rows; an empty list of machines is said", async () => {
  const { ui, backend } = rig();
  await ui.until("machines", () => ui.of("envs")[0]);
  assert.deepEqual(ui.lines.map((m) => m.t), ["welcome", "envs"]);
  assert.equal(ui.welcome!.writes, false);
  backend.machines = [machine("m")];
  backend.lists.set("m", { sync: "live", items: [row("t")] });
  backend.changes!.envs();
  await ui.until("rows", () => ui.row("m", "t"));
  assert.deepEqual(ui.lines.slice(2).map((m) => m.t), ["env", "threads"]);
});

test("another version and a wrong first line are told apart", async () => {
  const later = rig({ t: "hello", v: 3, run: "r" });
  await later.ui.until("goodbye", () => later.ui.closed);
  assert.deepEqual(later.ui.bye, { t: "bye", reason: "version", v: 2 });
  const rude = rig({ t: "ping", n: 1 });
  await rude.ui.until("goodbye", () => rude.ui.closed);
  assert.equal(rude.ui.bye!.reason, "bad_hello");
});

test("every action is refused with a reason, whatever it is", async () => {
  const { ui, backend } = rig();
  ui.send({ t: "do", u: "1", env: "m", thread: "t", op: "stop", args: { run: "r" } });
  ui.raw(JSON.stringify({ t: "do", u: "2", env: "m", thread: "t", op: "explode", args: {} }));
  ui.raw(JSON.stringify({ t: "do", u: "3", env: "m", thread: "t", op: "stop", args: { run: "r", only_if: "x" } }));
  ui.send({ t: "query", u: "4" });
  await ui.until("four answers", () => ui.of("ack").length === 4);
  assert.deepEqual(ui.of("ack").map((a) => [a.u, a.state, a.reason]), [
    ["1", "refused", "read_only"], ["2", "refused", "unknown_op"], ["3", "refused", "bad_request"], ["4", "refused", "never_seen"],
  ]);
  assert.deepEqual(backend.calls, []);
});

test("with acting on, welcome says so, projects are listed, and only this run's numbers are taken", async () => {
  const { ui, backend } = rig(null);
  backend.acts = true;
  backend.machines = [machine("m")];
  backend.places = [{ id: "p", title: "Words" }];
  backend.offers = [{ provider: "one", model: "a", name: "A" }];
  ui.raw(JSON.stringify({ t: "hello", v: 2, run: "run-1" }));
  await ui.until("the projects", () => ui.last("projects"));
  assert.equal(ui.welcome!.writes, true);
  assert.ok(ui.welcome!.features.includes("act"));
  assert.deepEqual(ui.last("models"), { t: "models", env: "m", items: backend.offers });
  assert.deepEqual(ui.last("projects"), { t: "projects", env: "m", first: true, last: true, items: [{ id: "p", title: "Words" }] });
  backend.list("m", [row("t")]);
  await wait(80);
  assert.equal(ui.of("projects").length, 1, "only when they change");
  backend.acks.set("run-1.1", { u: "run-1.1", state: "sent" });
  const send = { t: "do", env: "m", thread: "t", op: "send", args: { text: "Hi", mode: "auto" } } as const;
  ui.send({ ...send, u: "run-1.1" });
  ui.send({ ...send, u: "run-0.1" });
  ui.send({ ...send, u: "run-1" });
  await ui.until("the answers", () => ui.of("ack").length === 3);
  assert.deepEqual(ui.of("ack").map((a) => [a.u, a.state, a.reason]), [["run-1.1", "sent", undefined], ["run-0.1", "refused", "bad_request"], ["run-1", "refused", "bad_request"]]);
  assert.deepEqual(backend.done.map((d) => d.u), ["run-1.1"]);
  backend.changes!.ack({ u: "run-1.1", state: "recorded", thread: "new" });
  await ui.until("the later news", () => ui.last("ack")?.state === "recorded");
});

test("unknown and broken messages are answered and change nothing", async () => {
  const { ui, logs } = rig();
  ui.raw(JSON.stringify({ t: "dance", secret: "hunter2" }));
  ui.raw(JSON.stringify({ t: "open", env: 7 }));
  ui.raw("{");
  ui.send({ t: "ping", n: 5 });
  await ui.until("the pong", () => ui.of("pong")[0]);
  assert.equal(ui.of("notice")[0]!.text, "This version does not know: dance");
  assert.equal(ui.of("notice").length, 3);
  assert.doesNotMatch(logs.join(), /hunter2/);
});

test("a line that is too long ends the connection", async () => {
  const { ui, ended } = rig();
  ui.raw(`{"t":"ping","n":1,"x":"${"x".repeat(70_000)}`);
  await ui.until("the end", () => ui.closed);
  assert.notEqual(ended(), "");
});

test("text grows by appends that never split a character", async () => {
  const { ui, backend, view } = await reading([agent("a", "", true)]);
  const text = "caf\u00e9 \u{1F680}\u{1F469}\u200D\u{1F680} end";
  for (let i = 1; i <= text.length; i++) {
    backend.put("m", "t", agent("a", text.slice(0, i), true));
    await wait(8);
  }
  backend.put("m", "t", agent("a", text));
  await ui.until("the whole text", () => view.items[0]!.text === text && view.items[0]!.streaming !== true);
  assert.ok(ui.of("append").length > 3);
  assert.equal(ui.of("item").length, 0);
});

test("a rewritten text, a new item in the middle and a removed one", async () => {
  const { ui, backend, view } = await reading([agent("a", "one"), agent("b", "two")]);
  const [a, b] = backend.threads.get("m/t")!.items;
  backend.set("m", "t", { items: [a!, agent("x", "between"), b!] });
  await ui.until("the new item", () => view.items.length === 3);
  assert.deepEqual(view.items.map((i) => i.id), ["a", "x", "b"]);
  backend.set("m", "t", { items: [agent("a", "ONE"), b!] });
  await ui.until("the rewrite", () => view.items[0]!.text === "ONE" && view.items.length === 2);
  assert.equal(ui.of("items").length, 1, "no full list was needed");
});

test("another order sends the list again", async () => {
  const { ui, backend, view } = await reading([agent("a", "1"), agent("b", "2"), agent("c", "3")]);
  backend.set("m", "t", { items: backend.threads.get("m/t")!.items.toReversed() });
  await ui.until("the new order", () => view.items[0]!.id === "c");
  assert.deepEqual(view.items.map((i) => i.id), ["c", "b", "a"]);
});

test("a long text keeps its end, and one that outgrows the limit goes on growing", async () => {
  const { ui, backend, view } = await reading([agent("a", `start${"\u00e9".repeat(23_000)}`, true)]);
  assert.equal(view.items[0]!.cut, undefined);
  const long = `start${"\u00e9".repeat(25_000)}`;
  backend.put("m", "t", agent("a", long, true));
  const item = await ui.until("the cut", () => view.items[0]!.cut !== undefined && view.items[0]);
  assert.equal(Buffer.byteLength(item.text!) + item.cut!, Buffer.byteLength(long));
  assert.ok(Buffer.byteLength(item.text!) <= LIMITS.textAfterCut);
  backend.put("m", "t", agent("a", `${long} more`, true));
  await ui.until("more", () => view.items[0]!.text!.endsWith(" more"));
  assert.equal(ui.of("item").length, 1, "the next words were appended");
});

test("text full of escapes still fits a line", async () => {
  const { view } = await reading([agent("a", "\u0001".repeat(48_000))]);
  assert.ok(view.items[0]!.cut! > 0);
});

test("a reader who stops costs no memory, and then sees the newest state first", async () => {
  const { ui, backend, view, core } = await reading([agent("a", "", true)]);
  ui.socket.pause();
  let most = 0;
  for (let i = 1; i <= 400; i++) {
    backend.put("m", "t", agent("a", `${i} `.repeat(4_000), true));
    backend.list("m", [row("t", { title: `Title ${i}` })]);
    if (i % 4 === 0) await wait(3);
    most = Math.max(most, core.writableLength);
  }
  assert.ok(most <= LIMITS.backlog + LIMITS.coreLine, `${most} bytes waited`);
  ui.socket.resume();
  await ui.until("the newest state", () => ui.row("m", "t")!.title === "Title 400" && view.items[0]!.text!.endsWith("400 "));
  assert.ok(ui.of("thread").length < 100);
});

test("commands wait while the reader does not read, and none is lost", async () => {
  const { ui, core } = await reading();
  ui.socket.pause();
  for (let n = 0; n < 20_000; n++) ui.send({ t: "ping", n });
  await wait(100);
  assert.ok(core.writableLength <= LIMITS.backlog + LIMITS.coreLine);
  ui.socket.resume();
  await ui.until("every pong", () => ui.of("pong").length === 20_000);
  assert.deepEqual(ui.of("pong").map((p) => p.n), Array.from({ length: 20_000 }, (_, n) => n));
});

test("a large thread comes in parts, and older items in front of it", async () => {
  const items = Array.from({ length: 260 }, (_, i) => agent(`i${i}`, `${i} ${"x".repeat(4_000)}`));
  const { ui, backend, view } = await reading(items);
  assert.ok(ui.of("items").length > 1);
  assert.equal(view.items[0]!.id, "i60");
  assert.equal(view.view!.has_older, true);
  backend.pages = [[agent("p0", "older")]];
  for (const [first, more] of [["i10", true], ["i0", false]] as const) {
    const n = ui.of("items_before").length;
    ui.send({ t: "older", env: "m", thread: "t" });
    const page = await ui.until("a page", () => ui.of("items_before")[n]);
    assert.deepEqual([page.items[0]!.id, page.has_older], [first, more]);
  }
  ui.send({ t: "older", env: "m", thread: "t" });
  await ui.until("the page T3 held", () => view.items[0]!.id === "p0");
  assert.equal(view.items.length, 261);
  backend.put("m", "t", agent("new", "at the end"));
  await ui.until("a new item", () => view.items.at(-1)!.id === "new");
  assert.equal(view.items.length, 262, "what was loaded stays");
});

test("a fourth thread closes the oldest", async () => {
  const { ui, backend } = await reading();
  for (const thread of ["u", "v", "w"]) ui.send({ t: "open", env: "m", thread });
  await ui.until("the closing", () => ui.thread("m", "t").view?.state === "closed");
  assert.deepEqual(backend.calls, ["open t", "open u", "open v", "close t", "open w"]);
});

test("opening again gives everything again", async () => {
  const { ui, view } = await reading();
  ui.send({ t: "open", env: "m", thread: "t" });
  await ui.until("the second list", () => ui.of("items").length === 2 && ui.of("asks").length === 2);
  assert.equal(view.items.length, 1);
});

test("rows change one by one, and all at once when many do", async () => {
  const { ui, backend } = await reading();
  const many = Array.from({ length: 60 }, (_, i) => row(`t${i}`));
  backend.list("m", many);
  await ui.until("the list", () => ui.rows.get("m")!.items.size === 60);
  const lists = ui.of("threads").length;
  backend.list("m", many.slice(1).map((r) => (r.id === "t5" ? { ...r, title: "New" } : r)));
  await ui.until("the change", () => ui.row("m", "t5")!.title === "New" && !ui.row("m", "t0"));
  assert.equal(ui.of("threads").length, lists);
  assert.equal(ui.of("thread").length, 1);
});

test("what the protocol cannot carry is shown as something plain, not dropped", async () => {
  const { ui, view } = await reading([agent("a", "fine"), { kind: "tool", id: "bad", at_ms: 1.5, tool: "command", title: "npm test" }]);
  assert.deepEqual([view.items[1]!.kind, view.items[1]!.title], ["other", "npm test"]);
  assert.equal(ui.wrong, null);
});

test("a request too large to show is marked and never answerable", async () => {
  const { ui, backend, view } = await reading();
  const ask: Ask = {
    id: "q", kind: "question", state: "pending", created_ms: T0, title: "Pick", complete: true, digest: "d", can: [], why: "read_only",
    questions: Array.from({ length: 32 }, (_, i) => ({ id: `${i}`, text: "\u0001".repeat(8_000) })),
  };
  backend.set("m", "t", { asks: [ask] });
  await ui.until("the request", () => view.asks[0]);
  assert.deepEqual([view.asks[0]!.complete, view.asks[0]!.why, view.asks[0]!.title], [false, "incomplete", "Pick"]);
});

test("a machine's own requests come without a thread, and only when there are any", async () => {
  const { ui, backend } = await reading();
  assert.ok(ui.of("asks").every((m) => m.thread === "t"));
  backend.questions = [{ id: "run/ship", kind: "workflow", state: "pending", created_ms: T0, title: "Ship?", complete: true, digest: "d", can: [], why: "read_only" }];
  backend.changes!.asks("m");
  await ui.until("the question", () => ui.thread("m", "").asks.length === 1);
  backend.questions = [];
  backend.changes!.asks("m");
  await ui.until("its end", () => ui.thread("m", "").asks.length === 0);
});

test("a search only reads: it reaches the backend as a question, and the last answer for it holds", async () => {
  const { ui, backend } = await reading();
  ui.send({ t: "find", u: "f1", text: "retry" });
  await ui.until("the first answer", () => ui.of("found")[0]?.waiting === 1);
  const hit = { env: "m", thread: "t", title: "Fix the retry", from: "user" as const, snippet: "why does the retry fail" };
  backend.changes!.found({ u: "f1", items: [], waiting: 1 });
  backend.changes!.found({ u: "f1", items: [hit], waiting: 0 });
  await ui.until("the last", () => ui.last("found")?.waiting === 0);
  assert.deepEqual(ui.last("found")!.items, [hit]);
  assert.ok(backend.calls.includes("find retry"));
  assert.deepEqual(backend.done, []);
});

test("forgetting ends with the machine gone, then the answer", async () => {
  const { ui } = await reading();
  ui.send({ t: "forget", u: "f", env: "m" });
  await ui.until("the answer", () => ui.of("ack")[0]);
  assert.deepEqual(ui.lines.slice(-2).map((m) => m.t), ["env_gone", "ack"]);
  assert.equal(ui.envs.size, 0);
});

test("a machine being saved is announced only after pairing is done", async () => {
  const { ui, backend } = rig();
  await ui.until("machines", () => ui.of("envs")[0]);
  backend.changes!.pairing({ u: "p", step: "saving" });
  backend.machines = [machine("m")];
  backend.changes!.envs();
  await wait(100);
  assert.equal(ui.envs.size, 0);
  backend.changes!.pairing({ u: "p", step: "done", env: "m" });
  await ui.until("the machine", () => ui.envs.get("m"));
  assert.deepEqual(ui.lines.slice(2, 5).map((m) => m.t), ["pairing", "pairing", "env"]);
});

test("Tailscale is only spoken of where it is installed, and is switched from the app", async () => {
  const { ui, backend } = rig();
  await ui.until("machines", () => ui.of("envs")[0]);
  await wait(50);
  assert.equal(ui.of("tailnet").length, 0);
  ui.send({ t: "tailnet_set", on: true });
  await ui.until("the start", () => ui.last("tailnet")?.state === "starting");
  backend.tail = { state: "sign_in", url: "https://login.tailscale.com/a/EXAMPLE", qr: ["101", "010", "101"] };
  backend.changes!.tailnet();
  await ui.until("the address", () => ui.last("tailnet")?.url === "https://login.tailscale.com/a/EXAMPLE");
  ui.send({ t: "tailnet_set", on: false });
  await ui.until("the end", () => ui.last("tailnet")?.state === "off");
});

test("a second interface replaces the first, and the end of a socket closes its threads", async () => {
  const { ui, server, backend } = await reading();
  const [mine, theirs] = pipe();
  server.serve(theirs);
  const next = new Ui(mine);
  await next.until("its machines", () => next.envs.get("m"));
  await ui.until("the end of the first", () => ui.closed);
  assert.deepEqual(backend.calls, ["open t", "close t"]);
  mine.end();
  await wait(50);
  assert.equal(backend.changes, null);
});

test("stopping says goodbye", async () => {
  const { ui, server } = await reading();
  server.stop("stopping");
  await ui.until("goodbye", () => ui.closed);
  assert.equal(ui.bye!.reason, "stopping");
});

test("changes come in parts for one turn or the whole thread, or as a reason; a closed thread gets none", async () => {
  const { backend, ui } = await reading();
  const files = Array.from({ length: 30 }, (_, i) => ({ path: `f${i}`, what: "changed" as const, added: 1, removed: 0, lines: `@1 1\n+${"x".repeat(30_000)}` }));
  backend.diffs.set("a", { ok: true, files, more: 2, cut: false });
  ui.send({ t: "diff", env: "m", thread: "t", item: "a" });
  await ui.until("the last part", () => ui.last("diff_is")?.last);
  const got = ui.of("diff_is");
  assert.ok(got.length > 1);
  assert.deepEqual(got.flatMap((m) => m.files.map((f) => f.path)), files.map((f) => f.path));
  assert.ok(got.every((m, i) => m.item === "a" && m.first === (i === 0) && m.more === 2));
  ui.send({ t: "diff", env: "m", thread: "t" });
  const no = await ui.until("the refusal", () => ui.last("diff_is", (m) => !m.ok));
  assert.deepEqual([no.item, no.text, no.files], [undefined, "nothing", []]);
  ui.send({ t: "pull", env: "m", thread: "t", repo: "o/r", number: 7 });
  assert.equal((await ui.until("the pull request", () => ui.last("pull_is"))).checks[0]!.name, "test");
  const before = ui.of("diff_is").length;
  ui.send({ t: "diff", env: "m", thread: "t" });
  ui.send({ t: "close", env: "m", thread: "t" });
  await wait(100);
  assert.ok(ui.of("diff_is").length <= before + 1);
});

test("a tab that is looked at gives its newest picture, and nobody looks once the interface is gone", async () => {
  const r = rig();
  await r.ui.until("the welcome", () => r.ui.welcome);
  assert.ok(r.ui.welcome!.features.includes("watch") && !r.ui.welcome!.features.includes("pictures"));
  r.ui.send({ t: "watch", env: "m", ref: "tab-1", on: true });
  await r.ui.until("loading", () => r.ui.last("frame"));
  for (const n of [1, 2, 3]) r.backend.changes!.frame({ env: "m", ref: "tab-1", state: "ready", path: `/x/${n}.jpg` });
  await r.ui.until("the newest", () => r.ui.last("frame")?.path === "/x/3.jpg");
  assert.equal(r.ui.of("frame").length, 2);
  r.server.stop("stopping");
  assert.ok(r.backend.calls.includes("watch tab-1 false"));
});
