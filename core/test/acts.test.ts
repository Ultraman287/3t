/** Every way an action can end, with the core ended at each step. T3 is a small table here; test/live has the real one. */
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { type Act, type Ack, Acts, Allowed, type Hands, type Look, type Prepared, Refusal, type Sent, type Step } from "../src/acts.ts";
import type { Do } from "../src/protocol.ts";
import { until, wait } from "./ui.ts";

const ends: (() => void)[] = [];
afterEach(() => {
  for (const f of ends.splice(0).reverse()) f();
});

const send = (u: string, text = "Hello", thread = "t"): Do => ({ t: "do", u, env: "m", thread, op: "send", args: { text, mode: "auto" } });
const TIMES = { late: 60, near: 5, far: 20, sure: 30, watch: 300, give_up: 60_000 };

/** T3 as this file needs it: it does each command once, whatever it answers. */
class Table implements Hands {
  up = true;
  allowed = true;
  windowMs = 150;
  watch = false;
  set = false;
  key = "";
  /** What is really done, in order. */
  applied: string[] = [];
  /** Everything that arrived. */
  sent: string[] = [];
  looks = 0;
  steps = 1;
  /** Runs before a command is applied; its answer replaces T3's. */
  before: ((body: string) => Promise<Sent | void> | Sent | void) | null = null;
  after: ((body: string) => Promise<Sent | void> | Sent | void) | null = null;
  seen: ((act: Act) => Look) | null = null;

  online() {
    return this.up;
  }
  may() {
    return this.allowed;
  }
  prepare(d: Do): Prepared {
    if ("text" in d.args && d.args.text === "no") throw new Refusal("changed", "Changed");
    const steps = Array.from({ length: this.steps }, (_, n): Step => ({ call: "dispatch", body: JSON.stringify({ id: `${d.u}/${n}`, args: d.args }) }));
    return { key: this.key, steps, mark: { is: this.set ? "value" : "message", thread: d.thread, id: d.u }, watch: this.watch, windowMs: this.windowMs };
  }
  async send(_env: string, { body }: Step): Promise<Sent> {
    this.sent.push(body);
    const early = await this.before?.(body);
    if (early) return early;
    if (!this.applied.includes(body)) this.applied.push(body);
    return (await this.after?.(body)) ?? { is: "ok" };
  }
  async look(act: Act): Promise<Look> {
    this.looks++;
    if (this.seen) return this.seen(act);
    return { is: this.applied.includes(act.steps.at(-1)!.body) ? "here" : "absent" };
  }
}

function rig(t3 = new Table(), dir = mkdtempSync(join(tmpdir(), "acts-"))) {
  const acks: Ack[] = [];
  const logs: string[] = [];
  const acts = new Acts(dir, t3, (a) => acks.push(a), (l) => logs.push(l), TIMES);
  ends.push(() => (acts.close(), rmSync(dir, { recursive: true, force: true })));
  const last = (u: string): Ack | undefined => acks.findLast((a) => a.u === u);
  const file = join(dir, "acts.jsonl");
  return {
    t3, dir, acks, acts, logs, last, file,
    states: (u: string) => acks.filter((a) => a.u === u).map((a) => a.state),
    ends: (u: string, state: Ack["state"]) => until(`${u} to be ${state}, was ${last(u)?.state}`, () => last(u)?.state === state),
    /** The process dies: nothing is said or written any more. A new one starts on the same folder. */
    again: () => (acts.close(), rig(t3, dir)),
  };
}
const never = (): Promise<never> => new Promise(() => {});

test("--act names nothing, all, or single threads, and anything unclear is an error", () => {
  assert.equal(Allowed.parse("none")!.on, false);
  for (const wrong of ["", "ALL", "thread:", "thread:a,", "thread:a, b", "yes", "true"]) assert.equal(Allowed.parse(wrong), undefined, wrong);
  const all = Allowed.parse("all")!;
  assert.ok(all.launch && all.thread("m", "t"));
  const some = Allowed.parse("thread:a,m/b,new")!;
  assert.deepEqual([some.thread("x", "a"), some.thread("m", "b"), some.thread("x", "b"), some.thread("m", "new"), some.launch], [true, true, false, false, true]);
  assert.equal(Allowed.parse("thread:a")!.launch, false);
});

test("the record is on the disk before anything leaves, and T3's OK means recorded", async () => {
  const r = rig();
  r.t3.before = () => void assert.match(readFileSync(r.file, "utf8"), /"u":"r\.1".*"state":"sent"/);
  r.acts.take(send("r.1"));
  await r.ends("r.1", "recorded");
  assert.deepEqual(r.states("r.1"), ["sent", "recorded"]);
  assert.deepEqual([r.t3.sent.length, r.t3.looks], [1, 0]);
});

test("the same number again reports and sends nothing; with other words it is not sent either", async () => {
  const r = rig();
  for (let i = 0; i < 3; i++) r.acts.take(send("r.1"));
  await r.ends("r.1", "recorded");
  r.acts.take(send("r.1", "Something else"));
  assert.match(r.last("r.1")!.text!, /earlier action/);
  const after = r.again();
  after.acts.take(send("r.1"));
  assert.equal(after.last("r.1")!.state, "recorded");
  await wait(50);
  assert.equal(r.t3.sent.length, 1);
});

test("what cannot be done is refused before a record is made, and stays refused", async () => {
  const r = rig();
  r.acts.take(send("r.1", "no"));
  assert.deepEqual([r.last("r.1")!.state, r.last("r.1")!.reason], ["refused", "changed"]);
  assert.equal(r.acts.query("r.1").reason, "changed");
  r.acts.take(send("r.1"));
  assert.equal(r.last("r.1")!.state, "refused", "a refused number is spent");
  assert.equal(r.acts.query("r.9").reason, "never_seen");
  assert.equal(r.t3.sent.length, 0);
});

test("two presses on one request make one answer", async () => {
  const r = rig();
  r.t3.key = "ask t q";
  let go = (): void => {};
  r.t3.before = () => new Promise<void>((done) => (go = done));
  r.acts.take(send("r.1"));
  r.acts.take(send("r.2"));
  assert.equal(r.last("r.2")!.reason, "already_sent");
  await until("the first to leave", () => r.t3.sent.length === 1);
  go();
  await r.ends("r.1", "recorded");
});

test("a full disk: nothing leaves", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs a folder that refuses");
  const r = rig();
  chmodSync(r.file, 0o400);
  r.acts.take(send("r.1"));
  assert.deepEqual([r.last("r.1")!.state, r.last("r.1")!.reason], ["refused", "cannot_store"]);
  assert.equal(r.t3.sent.length, 0);
  chmodSync(r.file, 0o600);
  assert.equal(readFileSync(r.file, "utf8"), "");
});

test("an end that cannot be stored is not told as one", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs a folder that refuses");
  const r = rig();
  r.t3.before = () => (chmodSync(r.file, 0o400), { is: "refused", reason: "t3", text: "No" });
  r.acts.take(send("r.1"));
  await r.ends("r.1", "unknown");
  chmodSync(r.file, 0o600);
  r.t3.before = () => ({ is: "refused", reason: "t3", text: "No" });
  await r.ends("r.1", "refused");
});

// Ended before the write there is no record and nothing was sent: the app's question gets `never_seen`, as tested above.

test("ended after the write, before the send: a new core sends it while it is fresh", async () => {
  const r = rig();
  r.t3.up = false;
  r.acts.take(send("r.1"));
  const after = r.again();
  r.t3.up = true;
  after.acts.wake();
  await after.ends("r.1", "recorded");
  assert.equal(r.t3.applied.length, 1);
});

test("ended after the write, and too late: it is given up for good, and said so", async () => {
  const r = rig();
  r.t3.up = false;
  r.acts.take(send("r.1"));
  const after = r.again();
  await after.ends("r.1", "unknown");
  await wait(160);
  r.t3.up = true;
  await after.ends("r.1", "refused");
  assert.equal(after.last("r.1")!.reason, "not_applied");
  const third = after.again();
  assert.equal(third.acts.query("r.1").reason, "not_applied");
  await wait(60);
  assert.equal(r.t3.sent.length, 0, "never sent after that");
});

test("ended while T3 works on it: the same bytes again, done once", async () => {
  const r = rig();
  r.t3.before = never;
  r.acts.take(send("r.1"));
  await until("the send", () => r.t3.sent.length === 1);
  r.t3.before = null;
  const after = r.again();
  await after.ends("r.1", "recorded");
  assert.equal(new Set(r.t3.sent).size, 1, "identical bytes");
  assert.equal(r.t3.applied.length, 1);
});

test("ended after T3 did it, before its answer, and much later: found, not sent again", async () => {
  const r = rig();
  r.t3.after = never;
  r.acts.take(send("r.1"));
  await until("the send", () => r.t3.applied.length === 1);
  r.acts.close();
  await wait(160);
  const after = rig(r.t3, r.dir);
  await after.ends("r.1", "recorded");
  assert.equal(r.t3.sent.length, 1);
});

test("a lost answer is unknown, then found", async () => {
  const r = rig();
  let n = 0;
  r.t3.after = () => (n++ === 0 ? { is: "lost" } : undefined);
  r.acts.take(send("r.1"));
  await r.ends("r.1", "recorded");
  assert.deepEqual(r.states("r.1"), ["sent", "unknown", "recorded"]);
  assert.equal(r.t3.applied.length, 1);
});

test("a slow T3 is unknown meanwhile, and its answer still counts", async () => {
  const r = rig();
  r.t3.windowMs = 5_000;
  r.t3.before = () => wait(120);
  r.acts.take(send("r.1"));
  await r.ends("r.1", "recorded");
  assert.deepEqual(r.states("r.1"), ["sent", "unknown", "recorded"]);
  assert.equal(r.t3.sent.length, 1);
});

test("T3 stores it and then answers with a database error: that is not a refusal", async () => {
  const r = rig();
  r.t3.windowMs = 5_000;
  r.t3.after = () => ({ is: "vague", text: "Database is busy" });
  r.acts.take(send("r.1"));
  await r.ends("r.1", "recorded");
  assert.ok(!r.states("r.1").includes("refused"));
  assert.equal(r.t3.applied.length, 1);
});

test("T3 fails again and again, and a look shows nothing: refused with its words", async () => {
  const r = rig();
  r.t3.windowMs = 5_000;
  r.t3.before = () => ({ is: "vague", text: "Failed to launch thread" });
  r.acts.take(send("r.1"));
  await r.ends("r.1", "refused");
  assert.deepEqual([r.last("r.1")!.reason, r.last("r.1")!.text, r.t3.sent.length], ["t3", "Failed to launch thread", 3]);
});

test("a refusal and a decision of somebody else are ends", async () => {
  const r = rig();
  r.t3.before = (b) => (b.includes("r.1/") ? { is: "refused", reason: "t3", text: "It is archived" } : { is: "superseded", text: "Already answered: decline" });
  r.acts.take(send("r.1"));
  r.acts.take(send("r.2"));
  await r.ends("r.1", "refused");
  await r.ends("r.2", "superseded");
  await wait(40);
  assert.equal(r.t3.sent.length, 2);
});

test("delivery is watched, may fail, and stops being looked for", async () => {
  const r = rig();
  r.t3.watch = true;
  let state: Look = { is: "here", text: "Waiting in the queue" };
  r.t3.seen = () => state;
  r.acts.take(send("r.1"));
  await until("the queue to be named", () => r.last("r.1")?.text === "Waiting in the queue");
  state = { is: "delivered" };
  await r.ends("r.1", "delivered");
  state = { is: "failed", text: "Not confirmed" };
  r.acts.take(send("r.2"));
  await r.ends("r.2", "unknown");
  assert.equal(r.last("r.2")!.reason, "failed_delivery");
  state = { is: "here" };
  r.acts.take(send("r.3"));
  await wait(400);
  const { looks } = r.t3;
  await wait(60);
  assert.equal(r.t3.looks, looks, "it stops");
  assert.equal(r.last("r.3")!.state, "recorded");
});

test("a value that somebody changed meanwhile is not put back", async () => {
  const r = rig();
  r.t3.set = true;
  r.t3.windowMs = 5_000;
  r.t3.before = never;
  r.acts.take(send("r.1"));
  await until("the send", () => r.t3.sent.length === 1);
  r.t3.seen = () => ({ is: "other", text: "It was changed again since" });
  const after = r.again();
  await after.ends("r.1", "superseded");
  assert.equal(r.t3.sent.length, 1);
});

test("two commands: the second only after the first, and a new core goes on where the old one was", async () => {
  const r = rig();
  r.t3.steps = 2;
  r.t3.windowMs = 5_000;
  r.t3.before = (b) => (b.includes("/1") ? never() : undefined);
  r.acts.take(send("r.1"));
  await until("the second to leave", () => r.t3.sent.length === 2);
  r.t3.before = null;
  const after = r.again();
  await after.ends("r.1", "recorded");
  assert.equal(r.t3.sent.filter((b) => b.includes("/0")).length, 1);
  assert.equal(r.t3.applied.length, 2);
});

test("a core started to read only looks, but sends nothing again", async () => {
  const r = rig();
  r.t3.windowMs = 5_000;
  r.t3.before = never;
  r.acts.take(send("r.1"));
  await until("the send", () => r.t3.sent.length === 1);
  r.t3.allowed = false;
  const after = r.again();
  await after.ends("r.1", "refused");
  assert.equal(r.t3.sent.length, 1);
});

test("a half line at the end was never sent; a damaged one in between makes the unknown unknown", async () => {
  const r = rig();
  r.acts.take(send("r.1"));
  await r.ends("r.1", "recorded");
  r.acts.close();
  appendFileSync(r.file, '{"u":"r.2","at_ms":1,"sta');
  const after = rig(r.t3, r.dir);
  assert.equal(after.acts.query("r.2").reason, "never_seen");
  assert.equal(after.acts.query("r.1").state, "recorded");
  after.acts.take(send("r.3"));
  await after.ends("r.3", "recorded");
  after.acts.close();
  writeFileSync(r.file, `garbage\n${readFileSync(r.file, "utf8")}`);
  for (let i = 0; i < 2; i++) {
    const third = rig(r.t3, r.dir);
    assert.equal(third.acts.query("r.1").state, "recorded");
    assert.deepEqual(third.acts.query("r.7"), { u: "r.7", state: "unknown", text: "The record of what was sent is damaged. Look in the thread" });
    third.acts.close();
  }
});

test("a thousand later sends push nothing out, and words do not stay on the disk", async () => {
  const r = rig();
  r.t3.up = false;
  r.acts.take(send("r.0", "the lost one"));
  r.t3.up = true;
  for (let i = 1; i <= 1000; i++) r.acts.take(send(`r.${i}`, `secret words ${i}`));
  await until("all", () => r.acts.query("r.1000").state === "recorded" && r.acts.query("r.500").state === "recorded", 20_000);
  r.t3.up = false;
  const after = r.again();
  assert.equal(after.acts.query("r.1").state, "recorded");
  assert.doesNotMatch(readFileSync(r.file, "utf8"), /secret words/);
  assert.doesNotMatch(r.logs.join(), /secret words|r\.1/);
});

test("a picture goes first, once, and the message then names it, also after a restart in between", async () => {
  const r = rig();
  r.t3.windowMs = 5_000;
  const send_ = r.t3.send.bind(r.t3);
  const uploads: string[] = [];
  const prepare = r.t3.prepare.bind(r.t3);
  r.t3.prepare = (d) => { const p = prepare(d); return { ...p, steps: [{ call: "picture", body: "file" }, ...p.steps] }; };
  let hold = true;
  r.t3.send = async (env: string, step: Step, rest: readonly Step[] = []) => {
    if (step.call !== "picture") return hold ? never() : send_(env, step);
    uploads.push(step.body);
    return { is: "ok", rest: rest.map((s) => ({ ...s, body: `${s.body} with picture` })) };
  };
  r.acts.take(send("r.1"));
  await until("the upload", () => uploads.length === 1 && readFileSync(r.file, "utf8").includes("with picture"));
  hold = false;
  const after = r.again();
  await after.ends("r.1", "recorded");
  assert.equal(uploads.length, 1);
  assert.deepEqual(r.t3.applied.map((b) => b.endsWith(" with picture")), [true]);
});

test("a picture that is refused ends the message, and says nothing of plan mode", async () => {
  const r = rig();
  const prepare = r.t3.prepare.bind(r.t3);
  r.t3.prepare = (d) => { const p = prepare(d); return { ...p, steps: [{ call: "picture", body: "file" }, ...p.steps] }; };
  r.t3.before = (body) => (body === "file" ? undefined : { is: "refused", reason: "t3", text: "No" });
  r.acts.take(send("r.1"));
  await r.ends("r.1", "refused");
  assert.equal(r.last("r.1")!.text, "No");
});
