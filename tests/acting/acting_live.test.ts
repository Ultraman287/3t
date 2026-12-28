/**
 * Attacks on acting with the built core and real T3 servers on loopback, each with its own folder. See run.sh.
 * Each test says what must hold; a failing one is a defect.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { encode } from "../../core/test/live/family-agent.mjs";
import { Core, Front, Phone, stopAll, T3Server, until } from "../../core/test/live/rig.ts";
import { wait } from "../../core/test/ui.ts";
import type { Ask, Do } from "../../core/src/protocol.ts";

const OPERATE = "orchestration:operate";
const agent = (path: string): void => { process.env.FAKE_AGENT = new URL(path, import.meta.url).pathname; };
agent("../../core/test/live/family-agent.mjs");
const [one, two] = [new T3Server("one"), new T3Server("two")];
agent("./held-agent.mjs");
const ask = { defaultRuntimeMode: "approval-required" };
const [left, right] = [new T3Server("left", undefined, ask), new T3Server("right", undefined, ask)];

let count = 0;
/** One core, as the app uses it. */
class Hand {
  core: Core;
  constructor(name: string, ...args: string[]) { this.core = new Core(name, ...args); }
  async pair(server: T3Server, port = server.port): Promise<string> {
    const end = await this.core.pair(server, await server.link(port, OPERATE));
    assert.equal(end.step, "done", end.reason);
    await this.online(end.env!);
    return end.env!;
  }
  online(env: string) { return this.core.ui.until("the machine", () => this.core.ui.envs.get(env)?.phase === "online" && this.core.ui.rows.get(env)?.sync === "live", 25_000); }
  async open(env: string, thread: string) {
    this.core.ui.send({ t: "open", env, thread });
    const view = this.core.ui.thread(env, thread);
    await this.core.ui.until("the thread", () => view.view?.state === "live", 20_000);
    return view;
  }
  press(env: string, thread: string, op: Do["op"], args: object, u = `${this.core.run}.${++count}`): string {
    this.core.ui.send({ t: "do", u, env, thread, op, args } as Do);
    return u;
  }
  acks(u: string) { return this.core.ui.of("ack").filter((a) => a.u === u); }
  end(u: string, ...states: string[]) {
    return until(`${u} to be ${states}`, () => { const a = this.acks(u).at(-1); return a !== undefined && states.includes(a.state) && a; }, 25_000)
      .catch((e: Error) => { throw new Error(`${e.message}; it was ${JSON.stringify(this.acks(u))}\n${this.core.log.slice(-800)}`); });
  }
  row(env: string, title: string) { return [...(this.core.ui.rows.get(env)?.items.values() ?? [])].find((r) => r.title === title); }
  titled(env: string, title: string) { return this.core.ui.until(`the row of ${title}`, () => this.row(env, title), 25_000); }
}
const all = new Hand("all", "--act", "all");
let [a, b, l, r] = ["", "", "", ""];
let phone: Phone;

before(async () => {
  await Promise.all([one, two, left, right].map((s) => s.start()));
  await Promise.all([one, two, left, right].map((s) => s.cli("project", "add", s.project)));
  await all.core.start();
  a = await all.pair(one); b = await all.pair(two); l = await all.pair(left); r = await all.pair(right);
  phone = await Phone.connect(two, "orchestration:read", OPERATE);
});
after(stopAll);

const asking = (more: object = {}) => ({ delegate: [{ title: "Asks", runtimeMode: "approval-required", plan: { ask: true }, ...more }], words: 2 });
const childAsk = (hand: Hand, env: string, thread: string): Promise<Ask> =>
  hand.core.ui.until("the child's request", () => hand.core.ui.thread(env, thread).asks.find((q) => q.owner !== undefined && q.state === "pending" && q.complete), 30_000);

test("holds: a request of an agent on the same machine is answered from its parent", async () => {
  await one.addThread("Near", encode(asking()));
  const { id } = await all.titled(a, "Near");
  await all.open(a, id);
  const q = await childAsk(all, a, id);
  assert.ok(q.can.includes("answer"), JSON.stringify(q));
  const end = await all.end(all.press(a, id, "answer", { ask: q.id, digest: q.digest, option: q.options!.find((o) => /decline/.test(o.id))!.id }), "delivered", "refused", "superseded");
  assert.equal(end.state, "delivered", JSON.stringify(end));
});

// map/ask.ts, `childRequests`: the request has to keep the machine of its thread.
test("a request of an agent on another machine is answered there", async () => {
  await two.addThread("There", encode({}));
  const { project } = await all.titled(b, "There");
  const code = /token=([A-Za-z0-9]+)/.exec(await two.cli("pair", "--label", "desk"))![1]!;
  await one.cli("environment", "link", `http://127.0.0.1:${two.port}`, "--pairing-code", code, "--access", "full-access");
  await one.addThread("Far", encode(asking({ target: { environmentId: b, projectId: project } })));
  const { id } = await all.titled(a, "Far");
  await all.open(a, id);
  const q = await childAsk(all, a, id);
  assert.ok(q.can.includes("answer") && q.owner_env === b, JSON.stringify(q));
  const end = await all.end(all.press(a, id, "answer", { ask: q.id, digest: q.digest, option: q.options!.find((o) => /decline/.test(o.id))!.id }), "delivered", "refused", "superseded");
  const there = (await phone.thread(q.owner!)).runtimeRequests.map((x) => x.status);
  assert.equal(end.state, "delivered", `offered, but: ${JSON.stringify(end)}; on its own machine it is ${there}`);
});

// client.ts, `prepare` and `may`: only the open thread is held against --act, not the one the answer goes to.
test("--act thread:PARENT does not reach the parent's agents", async () => {
  await one.addThread("Limited", encode(asking()));
  const { id } = await all.titled(a, "Limited");
  const some = new Hand("some", "--act", `thread:${id}`);
  await some.core.start();
  const env = await some.pair(one);
  await some.titled(env, "Limited");
  await some.open(env, id);
  const q = await childAsk(some, env, id);
  const direct = await some.end(some.press(env, q.owner!, "send", { text: "hello", mode: "auto" }), "refused", "delivered", "recorded");
  assert.equal(direct.reason, "not_allowed", "words to the agent itself");
  const end = await some.end(some.press(env, id, "answer", { ask: q.id, digest: q.digest, option: q.options!.find((o) => /decline/.test(o.id))!.id }), "delivered", "refused");
  assert.equal(end.reason, "not_allowed", JSON.stringify(end));
});

// act.ts, `lookForMessage`: a run that is over without a turn of the agent counts as delivered.
test("a first message stopped before the agent started is not called delivered", async () => {
  await left.addThread("Warm", "words 1 gap 0");
  const { project } = await all.titled(l, "Warm");
  const hold = join(left.home, "hold");
  writeFileSync(hold, "");
  try {
    const u = all.press(l, "", "launch", { project, text: "never read this", title: "Cold" });
    const row = await all.core.ui.until("its run", () => { const x = all.row(l, "Cold"); return x?.run !== undefined && x; }, 20_000);
    await wait(500);
    assert.notEqual(all.acks(u).at(-1)!.state, "delivered", "before the stop");
    const stop = await all.end(all.press(l, row.id, "stop", { run: row.run! }), "delivered", "refused", "superseded", "recorded");
    await wait(4_000);
    const got = left.agent().filter((x) => x.prompt?.includes("never read this")).length;
    const said = all.acks(u).at(-1)!;
    console.log(`# stop ${stop.state}, message ${JSON.stringify(said)}, prompts ${got}`);
    assert.equal(got, 0);
    assert.notEqual(said.state, "delivered");
  } finally { rmSync(hold, { force: true }); }
});

test("holds: two machines with the same thread id: words and a stop go to the one that was named", async () => {
  const id = randomUUID();
  for (const s of [left, right]) {
    const p = await Phone.connect(s, "orchestration:read", OPERATE);
    const env = s === left ? l : r;
    if (s === right) await s.addThread("Warm", "words 1 gap 0");
    const { project } = await all.titled(env, "Warm");
    const made = await p.ask("orchestration.launchThread", {
      commandId: randomUUID(), creationSource: "web", threadId: id, projectId: project, title: "Twin", generateTitle: false, modelSelection: { instanceId: "fake", model: "default" },
      runtimeMode: "approval-required", interactionMode: "default", workspaceStrategy: { type: "root" }, initialMessage: { messageId: randomUUID(), text: "words 900 gap 30", attachments: [] },
    });
    assert.ok("ok" in made, JSON.stringify(made).slice(0, 600));
  }
  const runs = await Promise.all([l, r].map((env) => all.core.ui.until("both at work", () => all.core.ui.row(env, id)?.run, 25_000)));
  await all.open(l, id); await all.open(r, id);
  await all.end(all.press(r, id, "send", { text: "only for the right one", mode: "queue" }), "recorded");
  const end = await all.end(all.press(r, id, "stop", { run: runs[1]! }), "delivered", "refused");
  assert.equal(end.state, "delivered");
  await wait(500);
  const seen = await Promise.all([left, right].map(async (s) => (await (await Phone.connect(s, "orchestration:read")).thread(id))));
  assert.deepEqual(seen.map((t) => t.messages.filter((m) => m.text === "only for the right one").length), [0, 1]);
  assert.equal(seen[0]!.runs[0]!.status, "running");
  await all.end(all.press(l, id, "stop", { run: runs[0]! }), "delivered");
});

test("holds: without --act nothing leaves, whatever the app asks, and what an earlier start left is not sent", async () => {
  const front = new Front(left);
  await front.start();
  const hand = new Hand("quiet", "--act", "all");
  await hand.core.start();
  const env = await hand.pair(left, front.port);
  const { id, project } = await hand.titled(env, "Warm");
  await hand.open(env, id);
  front.shut.up = true;
  const old = hand.press(env, id, "send", { text: "from the earlier start", mode: "auto" });
  await hand.end(old, "sent");
  await hand.core.kill();
  assert.match(readFileSync(join(hand.core.dir, "acts.jsonl"), "utf8"), /from the earlier start/);
  front.cut();
  const quiet = new Hand("quiet");
  const mode = async (): Promise<string> => JSON.stringify((await (await Phone.connect(left, "orchestration:read")).thread(id)).thread);
  const was = await mode();
  await quiet.core.start(hand.core.run);
  await quiet.online(env);
  await quiet.open(env, id);
  const tries: [Do["op"], object, string?][] = [
    ["send", { text: "leak", mode: "auto" }], ["stop", { run: "r" }], ["answer", { ask: "a", digest: "d", option: "accept" }], ["dismiss", { ask: "a", digest: "d" }],
    ["queue", { run: "r", act: "cancel" }], ["pin", { on: true }], ["settle", { on: true }], ["visit", {}], ["snooze", { until_ms: Date.now() + 3_600_000 }],
    ["access", { mode: "full-access" }], ["plan_mode", { on: true }], ["launch", { project, text: "leak" }, ""],
  ];
  for (const [op, args, thread] of tries) {
    const end = await quiet.end(quiet.press(env, thread ?? id, op, args), "refused", "sent", "recorded", "delivered");
    assert.deepEqual([op, end.state, end.reason], [op, "refused", "read_only"]);
  }
  await wait(8_000);
  assert.equal(left.agent().filter((x) => /leak|from the earlier/.test(x.prompt ?? "")).length, 0);
  assert.equal(await mode(), was);
  quiet.core.ui.send({ t: "query", u: old });
  await wait(300);
  const said = quiet.acks(old).at(-1)!;
  assert.deepEqual([said.state, said.reason], ["refused", "not_applied"]);
});
