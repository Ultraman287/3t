/**
 * What the wearer does, against a real T3 server with a fake agent: every op, and the races of docs/T3_REQUESTS.md, section 6.
 * The core is killed at each step, the answer of T3 is lost, the server restarts, another client is faster.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Ask, Do, Thread } from "../../src/protocol.ts";
import { wait } from "../ui.ts";
import { Core, Front, Phone, stopAll, T3Server, until } from "./rig.ts";

const OPERATE = "orchestration:operate";
// With full access T3 would say yes for the wearer.
const server = new T3Server("server", undefined, { defaultRuntimeMode: "approval-required", threadGroupsEnabled: true });
const front = new Front(server);
const core = new Core("core", "--act", "all");
let phone: Phone;
let env = "";
let project = "";
let count = 0;

before(async () => {
  await server.start();
  await server.cli("project", "add", server.project);
  await front.start();
  phone = await Phone.connect(server, "orchestration:read", OPERATE);
});
after(stopAll);

type Args<O extends Do["op"]> = Extract<Do, { op: O }>["args"];
const acks = (u: string) => core.ui.of("ack").filter((a) => a.u === u);
const last = (u: string) => core.ui.last("ack", (a) => a.u === u);
function press<O extends Do["op"]>(thread: string, op: O, args: Args<O>, u = `${core.run}.${++count}`): string {
  core.ui.send({ t: "do", u, env, thread, op, args } as Do);
  return u;
}
const ends = (u: string, state: string, limit = 25_000) =>
  until(`${u} to be ${state}`, () => last(u)?.state === state && last(u), limit).catch((e: Error) => { throw new Error(`${e.message}; it was ${JSON.stringify(acks(u))}\n${core.log.split("\n").slice(-8).join("\n")}`); });
const online = () => core.ui.until("the machine to be online", () => core.ui.envs.get(env)?.can?.includes("launch"), 30_000);
const row = (id: string, fits: (r: Thread) => unknown = () => true) => core.ui.until("the row", () => { const r = core.ui.row(env, id); return r && fits(r) ? r : null; }, 20_000);
const ask = (id: string, fits: (a: Ask) => unknown) => core.ui.until("the request", () => core.ui.thread(env, id).asks.find((a) => a.can.includes("answer") && fits(a)), 20_000);
const prompts = (): string[] => server.agent().flatMap((l) => l.prompt ?? []);
const given = (text: string): number => prompts().filter((p) => p.includes(text)).length;
const lastAnswer = () => server.agent().findLast((l) => l.answer)?.answer;

/** A thread of its own, open here, that has just got `prompt`. */
async function thread(title: string, prompt: string): Promise<string> {
  await server.addThread(title, prompt);
  const { id } = await core.ui.until("the row", () => [...(core.ui.rows.get(env)?.items.values() ?? [])].find((r) => r.title === title), 20_000);
  core.ui.send({ t: "open", env, thread: id });
  await core.ui.until("the thread", () => core.ui.thread(env, id).view?.state === "live", 20_000);
  return id;
}
/** The core dies, and a new one starts. The app stays the same run and opens the thread again. */
async function reborn(id: string, run = core.run): Promise<void> {
  await core.kill();
  const ui = await core.start(run);
  ui.send({ t: "open", env, thread: id });
}

test("pairing asks for sending too, and the welcome, the machine and the rows say what can be done", async () => {
  const ui = await core.start();
  assert.equal(ui.welcome!.writes, true);
  const end = await core.pair(server, await server.link(front.port, OPERATE));
  assert.equal(end.step, "done", end.reason);
  env = end.env!;
  await online();
  assert.deepEqual(ui.envs.get(env)!.scopes!.toSorted(), [OPERATE, "orchestration:read"]);
  const list = await ui.until("the projects", () => ui.last("projects", (p) => p.env === env && p.items.length > 0));
  project = list.items[0]!.id;
  const id = await thread("Idle", "words 3 gap 0");
  const idle = await row(id, (r) => r.can && !r.run);
  assert.deepEqual(idle.can, ["send", "settle", "visit", "pin", "snooze", "access", "plan_mode", "model", "aside"]);
  assert.equal(idle.plan_mode, false);
});

test("a message arrives once, whatever is pressed or repeated", async () => {
  const id = await thread("Once", "words 3 gap 0");
  const u = press(id, "send", { text: "say it once", mode: "auto" });
  press(id, "send", { text: "say it once", mode: "auto" }, u);
  await ends(u, "delivered");
  assert.deepEqual([...new Set(acks(u).map((a) => a.state))], ["sent", "recorded", "delivered"]);
  press(id, "send", { text: "something else", mode: "auto" }, u);
  await wait(500);
  assert.deepEqual([given("say it once"), given("something else")], [1, 0]);
  assert.equal((await phone.thread(id)).messages.filter((m) => m.text === "say it once").length, 1);
});

test("queue, join, remove: a queued message is a request, and only what is possible is offered", async () => {
  const id = await thread("Queue", "words 400 gap 25");
  const { run } = await row(id, (r) => r.run);
  const first = press(id, "send", { text: "queued one", mode: "queue" });
  await ends(first, "recorded");
  const waits = await ask(id, (a) => a.kind === "queued" && a.text === "queued one");
  assert.deepEqual(waits.options!.map((o) => o.id), ["steer", "cancel"]);
  await until("the queue to be named", () => last(first)?.text === "Waiting in the queue");
  const wrong = press(id, "queue", { run: waits.id, act: "start" });
  assert.equal((await ends(wrong, "refused")).reason, "changed");
  await ends(press(id, "answer", { ask: waits.id, digest: waits.digest, option: "cancel" }), "recorded");
  await ends(first, "superseded");
  const second = press(id, "send", { text: "queued two", mode: "queue" });
  const other = await ask(id, (a) => a.kind === "queued" && a.text === "queued two");
  await ends(press(id, "queue", { run: other.id, act: "steer" }), "recorded");
  await ends(second, "delivered");
  assert.deepEqual([given("queued one"), given("queued two")], [0, 1]);
  assert.ok(run);
  const now = await row(id, (r) => r.run);
  await ends(press(id, "stop", { run: now.run! }), "delivered");
});

test("steer joins the turn that was seen, and no other", async () => {
  const id = await thread("Steer", "words 400 gap 25");
  const { run } = await row(id, (r) => r.can?.includes("steer") && r.status === "working");
  const wrong = press(id, "send", { text: "for another turn", mode: "steer", run: "run-of-yesterday" });
  assert.equal((await ends(wrong, "refused")).reason, "changed");
  await wait(500);
  const u = press(id, "send", { text: "turn left words 400 gap 25", mode: "steer", run: run! });
  await ends(u, "delivered");
  assert.deepEqual([given("turn left"), given("for another turn")], [1, 0]);
  const now = await row(id, (r) => r.run);
  await ends(press(id, "stop", { run: now.run! }), "delivered");
});

test("stop ends the turn that was seen and holds the queue; a stop for an old turn ends nothing", async () => {
  const id = await thread("Stop", "words 2 gap 0");
  const old = (await phone.thread(id)).runs[0]!.id;
  await row(id, (r) => !r.run);
  await ends(press(id, "send", { text: "words 400 gap 25", mode: "auto" }), "delivered");
  const { run } = await row(id, (r) => r.run);
  assert.equal((await ends(press(id, "stop", { run: old }), "refused")).reason, "changed");
  await ends(press(id, "send", { text: "held back", mode: "queue" }), "recorded");
  await ends(press(id, "stop", { run: run! }), "delivered");
  await wait(1_000);
  const { runs } = await phone.thread(id);
  assert.equal(runs.find((r) => r.id === run)!.status, "interrupted");
  assert.equal(given("held back"), 0);
  const waits = await ask(id, (a) => a.kind === "queued");
  assert.deepEqual(waits.options!.map((o) => o.id), ["start", "cancel"]);
  await ends(press(id, "queue", { run: waits.id, act: "start" }), "recorded");
  await until("it to run", () => given("held back") === 1);
});

test("an approval: only what was offered, only as it was seen, and the agent gets it", async () => {
  const id = await thread("Approve", "frame-ask words 3 gap 0");
  const a = await ask(id, (x) => x.kind === "approval");
  assert.equal(a.confirm, "hold");
  const bad = (args: Partial<Args<"answer">>) => ends(press(id, "answer", { ask: a.id, digest: a.digest, ...args }), "refused");
  assert.equal((await bad({ option: "acceptAlways" })).reason, "bad_request");
  assert.equal((await bad({})).reason, "bad_request");
  assert.equal((await bad({ option: "accept", digest: "0000" })).reason, "changed");
  assert.equal((await bad({ option: "accept", feedback: "please" })).reason, "bad_request");
  assert.equal((await phone.thread(id)).runtimeRequests[0]!.status, "pending");
  const u = press(id, "answer", { ask: a.id, digest: a.digest, option: "accept" });
  const v = press(id, "answer", { ask: a.id, digest: a.digest, option: "decline" });
  assert.equal((await ends(v, "refused")).reason, "already_sent");
  await ends(u, "delivered");
  assert.deepEqual(lastAnswer()!.outcome, { outcome: "selected", optionId: "yes" });
  await core.ui.until("the result", () => core.ui.thread(env, id).asks.find((x) => x.id === a.id)?.result === "accept");
});

test("questions of every shape are answered in one go, and wrong answers never leave", async () => {
  const id = await thread("Form", "frame-form words 3 gap 0");
  const a = await ask(id, (x) => x.kind === "question");
  const [layout, checks, name] = a.questions!.map((q) => q.id);
  assert.equal(a.questions!.length, 4);
  const good = [{ question: layout!, values: ["tabs"] }, { question: checks!, values: ["types", "lint"] }, { question: name!, values: ["Größe \u{1F680}"] }];
  const bad = async (answers: Args<"answer">["answers"]) => assert.equal((await ends(press(id, "answer", { ask: a.id, digest: a.digest, answers: answers! }), "refused")).reason, "bad_request");
  await bad([]);
  await bad(good.slice(0, 2));
  await bad([...good, { question: "unknown", values: ["x"] }]);
  await bad([{ question: layout!, values: ["Tabs!"] }, ...good.slice(1)]);
  await bad([{ question: layout!, values: ["tabs", "list"] }, ...good.slice(1)]);
  assert.equal((await phone.thread(id)).runtimeRequests[0]!.status, "pending");
  await ends(press(id, "answer", { ask: a.id, digest: a.digest, answers: good }), "delivered");
  assert.equal(lastAnswer()!.action, "accept");
  assert.deepEqual(lastAnswer()!.content, { [layout!]: "tabs", [checks!]: ["types", "lint"], [name!]: "Größe \u{1F680}" });
});

test("the phone is faster: its decision stands and is named", async () => {
  const id = await thread("Race", "frame-ask words 3 gap 0");
  const a = await ask(id, (x) => x.kind === "approval");
  front.shut.down = true; // the core cannot see it yet
  const theirs = await phone.do({ type: "runtime-request.respond", threadId: id, requestId: a.id, decision: "decline" });
  assert.ok("ok" in theirs, JSON.stringify(theirs));
  const u = press(id, "answer", { ask: a.id, digest: a.digest, option: "accept" });
  await wait(700);
  front.cut();
  const end = await ends(u, "superseded");
  assert.match(end.text!, /resolved|decline/);
  assert.equal((await phone.thread(id)).runtimeRequests[0]!.decision, "decline");
  assert.equal(lastAnswer()!.outcome!.optionId, "no");
});

test("both at the same moment: one of them wins, and both know", async () => {
  await online();
  const id = await thread("Same moment", "frame-ask words 3 gap 0");
  const a = await ask(id, (x) => x.kind === "approval");
  const u = press(id, "answer", { ask: a.id, digest: a.digest, option: "accept" });
  const theirs = await phone.do({ type: "runtime-request.respond", threadId: id, requestId: a.id, decision: "decline" });
  const end = await until("an end", () => { const s = last(u); return s && s.state !== "sent" && s.state !== "recorded" && s.state !== "unknown" && s; }, 20_000);
  const { decision } = (await phone.thread(id)).runtimeRequests[0]!;
  assert.deepEqual([end.state, "ok" in theirs], decision === "accept" ? ["delivered", false] : ["superseded", true]);
});

// ------------------------------------------------------------------------------------------------- the core dies, answers are lost

test("killed before T3 has it: the new core sends the same bytes, and it arrives once", async () => {
  const id = await thread("Killed early", "words 3 gap 0");
  front.shut.up = true;
  const u = press(id, "send", { text: "killed early text", mode: "auto" });
  await ends(u, "sent");
  await wait(300);
  await core.kill();
  assert.equal((await phone.thread(id)).messages.some((m) => m.text === "killed early text"), false);
  front.cut();
  const ui = await core.start(core.run);
  assert.match(ui.welcome!.core, /./);
  ui.send({ t: "query", u });
  await ends(u, "delivered", 40_000);
  assert.equal(given("killed early text"), 1);
});

test("killed after T3 has it and before its answer: found, and there is one message", async () => {
  await online();
  const id = await thread("Killed late", "words 3 gap 0");
  front.shut.down = true;
  const u = press(id, "send", { text: "killed late text", mode: "auto" });
  await until("T3 to have it", () => given("killed late text") === 1);
  await core.kill();
  front.cut();
  const ui = await core.start(core.run);
  ui.send({ t: "query", u });
  await ends(u, "delivered", 40_000);
  assert.equal((await phone.thread(id)).messages.filter((m) => m.text === "killed late text").length, 1);
  assert.equal(given("killed late text"), 1);
});

test("the same for an answer: killed on both sides of it, the agent hears one", async () => {
  await online();
  for (const way of ["up", "down"] as const) {
    const id = await thread(`Killed answer ${way}`, "frame-ask words 3 gap 0");
    const a = await ask(id, (x) => x.kind === "approval");
    const before = server.agent().filter((l) => l.answer).length;
    front.shut[way] = true;
    const u = press(id, "answer", { ask: a.id, digest: a.digest, option: "accept" });
    await ends(u, "sent");
    await (way === "down" ? until("the agent to have it", () => server.agent().filter((l) => l.answer).length > before) : wait(300));
    front.cut();
    await reborn(id);
    await ends(u, "delivered", 40_000);
    assert.equal(server.agent().filter((l) => l.answer).length, before + 1);
  }
});

test("found much later: what T3 has is recognised, what it does not have is given up, and neither is sent", async () => {
  await online();
  for (const way of ["up", "down"] as const) {
    const id = await thread(`Much later ${way}`, "words 3 gap 0");
    const text = `much later text ${way}`;
    front.shut[way] = true;
    const u = press(id, "send", { text, mode: "auto" });
    await (way === "down" ? until("T3 to have it", () => given(text) === 1) : ends(u, "sent").then(() => wait(300)));
    await core.kill();
    front.cut();
    const record = join(core.dir, "acts.jsonl");
    writeFileSync(record, readFileSync(record, "utf8").replaceAll(/"at_ms":(\d+)/g, (_all, t: string) => `"at_ms":${Number(t) - 600_000}`));
    await core.start(core.run);
    const end = await ends(u, way === "down" ? "delivered" : "refused", 40_000);
    if (way === "up") assert.equal(end.reason, "not_applied");
    assert.equal(given(text), way === "down" ? 1 : 0);
    await online();
  }
});

test("a question outlives the server: it can then be answered as a message, or dismissed; a stop ends it", async () => {
  const one = await thread("Outlives one", "frame-form words 3 gap 0");
  const two = await thread("Outlives two", "frame-form words 3 gap 0");
  const three = await thread("Stopped question", "frame-form words 3 gap 0");
  const stopped = await ask(three, (x) => x.kind === "question");
  const { run } = await row(three, (r) => r.run);
  await ends(press(three, "stop", { run: run! }), "delivered");
  assert.equal((await ends(press(three, "dismiss", { ask: stopped.id, digest: stopped.digest }), "refused")).reason, "changed");
  const live = await ask(two, (x) => x.kind === "question");
  assert.deepEqual(live.can, ["answer"], "a question that the agent waits for cannot be dismissed");
  await server.stop();
  await server.start();
  phone = await Phone.connect(server, "orchestration:read", OPERATE);
  core.ui.send({ t: "retry", env });
  await online();
  const a = await ask(one, (x) => x.what === "async");
  const b = await ask(two, (x) => x.what === "async");
  assert.deepEqual(b.can, ["answer", "dismiss"]);
  await ends(press(two, "dismiss", { ask: b.id, digest: b.digest }), "recorded");
  const answers = [["layout", "tabs"], ["checks", "types"], ["name", "after the restart"], ["loud", "true"]].map(([question, value]) => ({ question: question!, values: [value!] }));
  await ends(press(one, "answer", { ask: a.id, digest: a.digest, answers }), "delivered");
  await until("the agent to read it", () => given("after the restart") === 1);
});

test("the line breaks while T3 answers: unknown, then known, without a new core", async () => {
  await online();
  const id = await thread("Line breaks", "words 3 gap 0");
  front.shut.down = true;
  const u = press(id, "send", { text: "line breaks text", mode: "auto" });
  await until("T3 to have it", () => given("line breaks text") === 1);
  front.cut();
  await ends(u, "delivered", 40_000);
  assert.equal(given("line breaks text"), 1);
});

test("a stop whose answer is lost does not end a newer turn", async () => {
  await online();
  const id = await thread("Late stop", "words 400 gap 25");
  const { run } = await row(id, (r) => r.run);
  front.shut.down = true;
  const u = press(id, "stop", { run: run! });
  await until("the turn to end", async () => (await phone.thread(id)).runs[0]!.status === "interrupted");
  const next = await phone.do({ type: "message.dispatch", threadId: id, messageId: randomUUID(), createdBy: "user", creationSource: "web", text: "words 60 gap 25 newer", attachments: [], dispatchMode: { type: "start_immediately" } });
  assert.ok("ok" in next, JSON.stringify(next));
  front.cut();
  await ends(u, "delivered", 40_000);
  await until("the newer turn to finish", async () => (await phone.thread(id)).runs[1]?.status === "completed", 20_000);
});

test("the server restarts: an approval expires and is refused, a sent message is still known", async () => {
  await online();
  const id = await thread("Restart", "words 3 gap 0");
  const sent = press(id, "send", { text: "frame-ask words 3 gap 0", mode: "auto" });
  const a = await ask(id, (x) => x.kind === "approval");
  await ends(sent, "delivered");
  await server.stop();
  await core.ui.until("the break", () => core.ui.envs.get(env)?.phase !== "online", 20_000);
  const away = press(id, "answer", { ask: a.id, digest: a.digest, option: "accept" });
  assert.equal((await ends(away, "refused")).reason, "offline");
  assert.equal(core.ui.row(env, id)?.can?.length, 0);
  await server.start();
  phone = await Phone.connect(server, "orchestration:read", OPERATE);
  core.ui.send({ t: "retry", env });
  await online();
  const over = await core.ui.until("the expiry", () => core.ui.thread(env, id).asks.find((x) => x.id === a.id && x.state !== "pending"), 20_000);
  assert.deepEqual(over.can, []);
  const late = press(id, "answer", { ask: a.id, digest: a.digest, option: "accept" });
  assert.equal((await ends(late, "refused")).reason, "changed");
  core.ui.send({ t: "query", u: sent });
  await wait(200);
  assert.equal(last(sent)!.state, "delivered");
});

test("the server dies with the message in its hands: it arrives once, or is called unsent and is not there", async () => {
  await online();
  const id = await thread("Dies", "words 3 gap 0");
  const u = press(id, "send", { text: "server dies text", mode: "auto" });
  await server.stop();
  await server.start();
  phone = await Phone.connect(server, "orchestration:read", OPERATE);
  core.ui.send({ t: "retry", env });
  const end = await until("an end", () => { const s = last(u); return s && (s.state === "delivered" || s.state === "refused" || s.reason === "failed_delivery") && s; }, 40_000);
  const there = (await phone.thread(id)).messages.filter((m) => m.text === "server dies text").length;
  assert.equal(there, end.state === "refused" ? 0 : 1);
});

// ------------------------------------------------------------------------------------------------------------------------ the rest

test("a new thread starts in a project, once, also when the core dies meanwhile", async () => {
  await online();
  const u = press("", "launch", { project, text: "launched words 5 gap 0" });
  const made = (await ends(u, "delivered")).thread!;
  await row(made);
  assert.equal(given("launched words"), 1);
  front.shut.down = true;
  const v = press("", "launch", { project, text: "second launch words 5 gap 0" });
  await until("T3 to have it", () => given("second launch") === 1);
  await core.kill();
  front.cut();
  await core.start(core.run);
  const again = (await ends(v, "delivered", 40_000)).thread!;
  assert.notEqual(again, made);
  await online();
  await row(again);
  await wait(500);
  const titles = [...core.ui.rows.get(env)!.items.values()].filter((r) => /second launch/.test(r.title));
  assert.equal(titles.length, 1);
  assert.equal((await ends(press("", "launch", { project: "nowhere", text: "x" }), "refused")).reason, "changed");
});

test("a new thread joins the group it was started in", async () => {
  const start = async (args: object) => (await ends(press("", "launch", { project, text: "grouped words 2 gap 0", ...args }), "delivered")).thread!;
  const [one, two] = [await start({ group: "g-release", group_name: "Release" }), await start({ group: "g-release", group_name: "Release" })];
  for (const id of [one, two]) { const r = await row(id); assert.deepEqual([r.group, r.group_name], ["g-release", "Release"]); }
  assert.equal((await row(await start({}))).group, undefined);
});

test("a plan is built once", async () => {
  const id = await thread("Plan", "words 2 gap 0");
  await ends(press(id, "plan_mode", { on: true }), "recorded");
  await row(id, (r) => r.plan_mode);
  await ends(press(id, "send", { text: "frame-plan words 3 gap 0", mode: "auto" }), "delivered");
  const a = await ask(id, (x) => x.kind === "plan");
  const u = press(id, "send", { text: "Implement the plan.", mode: "auto", plan: a.id });
  const v = press(id, "answer", { ask: a.id, digest: a.digest });
  assert.equal((await ends(v, "refused")).reason, "already_sent");
  await ends(u, "delivered");
  await row(id, (r) => r.plan_mode === false);
  assert.equal(given("Implement the plan."), 1);
  assert.equal((await ends(press(id, "answer", { ask: a.id, digest: a.digest }), "refused")).reason, "changed");
});

test("settle, snooze, pin, access and visit change the row", async () => {
  const id = await thread("Settings", "words 2 gap 0");
  await row(id, (r) => !r.run);
  const both = async (op: "pin" | "settle", seen: (r: Thread) => unknown) => {
    await ends(press(id, op, { on: true }), "recorded");
    await row(id, seen);
    await ends(press(id, op, { on: false }), "recorded");
    await row(id, (r) => !seen(r));
  };
  await both("pin", (r) => r.pinned);
  await both("settle", (r) => r.settled);
  const until_ms = Date.now() + 3_600_000;
  await ends(press(id, "snooze", { until_ms }), "recorded");
  await row(id, (r) => r.section === "snoozed" && r.snoozed_until_ms === until_ms);
  await ends(press(id, "snooze", { until_ms: 0 }), "recorded");
  await row(id, (r) => r.section !== "snoozed");
  await ends(press(id, "access", { mode: "auto-accept-edits" }), "recorded");
  await row(id, (r) => r.access === "auto-accept-edits");
  assert.equal((await ends(press(id, "access", { mode: "root" }), "refused")).reason, "bad_request");
  await ends(press(id, "visit", {}), "recorded");
});

test("a setting that the phone changed meanwhile is not put back", async () => {
  const id = await thread("Overtaken", "words 2 gap 0");
  await row(id, (r) => !r.run && r.access !== "auto");
  front.shut.up = true;
  const u = press(id, "access", { mode: "full-access" });
  await ends(u, "sent");
  assert.ok("ok" in (await phone.do({ type: "thread.runtime-mode.set", threadId: id, runtimeMode: "auto" })));
  front.cut();
  await ends(u, "superseded", 40_000);
  assert.equal((await phone.thread(id)).thread.runtimeMode, "auto");
});

test("the model that is chosen for a thread is the one it has, also from the start; a side chat opens beside its thread", async () => {
  const offered = (await core.ui.until("the models", () => core.ui.last("models", (m) => m.env === env && m.items.length > 0))).items;
  const { provider, model } = offered.at(-1)!;
  const id = await thread("Steered", "words 2 gap 0");
  await row(id, (r) => !r.run);
  await ends(press(id, "model", { provider, model }), "recorded");
  await row(id, (r) => r.provider === provider && r.model === model);
  const made = (await ends(press("", "launch", { project, text: "chosen words 2 gap 0", provider, model }), "delivered")).thread!;
  await row(made, (r) => r.provider === provider && r.model === model);
  const side = (await ends(press(id, "aside", { text: "aside words 2 gap 0" }), "recorded")).thread!;
  core.ui.send({ t: "open", env, thread: side });
  const lineage = await core.ui.until("where it hangs", () => core.ui.last("lineage", (l) => l.thread === side), 20_000);
  assert.deepEqual([lineage.rel, lineage.up?.at(-1)?.thread], ["side_chat", id]);
  await until("the agent to have its words once", () => given("aside words") === 1);
});

test("what is not built is refused with a reason", async () => {
  await online();
  const id = await thread("Not built", "words 2 gap 0");
  const refused = async <O extends Do["op"]>(op: O, args: Args<O>) => (await ends(press(id, op, args), "refused")).reason;
  assert.equal(await refused("group", { from: "", id: "g" }), "unsupported");
  assert.equal(await refused("force_stop", { run: "r" }), "unsupported");
  assert.equal(await refused("send", { text: "x", mode: "restart" }), "unsupported");
  assert.equal(await refused("send", { text: "x", mode: "auto", guest: "g" }), "unsupported");
  assert.equal(await refused("send", { text: "  ", mode: "auto" }), "bad_request");
  assert.equal(await refused("dismiss", { ask: "none", digest: "0" }), "changed");
});

test("T3 refuses: its own words arrive, and it is an end", async () => {
  const id = await thread("Refused", "words 300 gap 25");
  await row(id, (r) => r.run);
  const u = press(id, "settle", { on: true });
  const end = await ends(u, "refused");
  assert.equal(end.reason, "t3");
  assert.match(end.text!, /still running/);
});

// ----------------------------------------------------------------------------------------------------------------------- who may

test("single threads: the others say not_allowed", async () => {
  const id = await thread("Only this", "words 2 gap 0");
  const closed = await thread("Not this", "words 2 gap 0");
  await core.stop();
  const one = new Core("one", "--act", `thread:${env}/${id}`);
  const ui = await one.start();
  const { env: same } = await one.pair(server, await server.link(server.port, OPERATE));
  assert.equal(same, env);
  await ui.until("the rows", () => ui.row(env, id)?.can?.includes("send") && ui.row(env, closed)?.why === "not_allowed", 20_000);
  assert.equal(ui.envs.get(env)!.why, "not_allowed");
  const go = async (n: number, thread: string) => {
    ui.send({ t: "do", u: `${one.run}.${n}`, env, thread, op: "send", args: { text: `only ${n}`, mode: "auto" } });
    return ui.until("an end", () => ui.last("ack", (a) => a.u === `${one.run}.${n}` && (a.state === "refused" || a.state === "delivered")), 20_000);
  };
  assert.equal((await go(1, closed)).reason, "not_allowed");
  assert.equal((await go(2, id)).state, "delivered");
  await one.stop();
});

test("a login that may only read: every op is refused by the core and by T3, and pairing again repairs it", async () => {
  const reader = new Core("reader", "--act", "all");
  const ui = await reader.start();
  const { step } = await reader.pair(server, await server.link());
  assert.equal(step, "done");
  await ui.until("the reason", () => ui.envs.get(env)?.why === "scope" && ui.rows.get(env)!.items.size > 0 && [...(ui.rows.get(env)?.items.values() ?? [])].every((r) => r.why === "scope" && r.can!.length === 0), 20_000);
  assert.match(ui.envs.get(env)!.why_text!, /Pair again with a link that allows sending/);
  const id = [...ui.rows.get(env)!.items.keys()][0]!;
  const all: [Do["op"], object][] = [
    ["send", { text: "x", mode: "auto" }], ["answer", { ask: "a", digest: "d", option: "accept" }], ["dismiss", { ask: "a", digest: "d" }], ["stop", { run: "r" }], ["force_stop", { run: "r" }],
    ["queue", { run: "r", act: "cancel" }], ["visit", {}], ["pin", { on: true }], ["settle", { on: true }], ["snooze", { until_ms: 0 }], ["group", { from: "", id: "" }],
    ["model", { provider: "p", model: "m" }], ["access", { mode: "auto" }], ["plan_mode", { on: true }], ["launch", { project, text: "x" }],
  ];
  all.forEach(([op, args], n) => ui.send({ t: "do", u: `${reader.run}.${n}`, env, thread: op === "launch" ? "" : id, op, args } as Do));
  await ui.until("the refusals", () => ui.of("ack").length === all.length);
  for (const a of ui.of("ack")) assert.deepEqual([a.state, a.reason], ["refused", "scope"], a.u);
  const theirs = await Phone.connect(server, "orchestration:read");
  for (const command of [
    { type: "message.dispatch", threadId: id, messageId: randomUUID(), createdBy: "user", creationSource: "web", text: "x", attachments: [], dispatchMode: { type: "start_immediately" } },
    { type: "run.interrupt", threadId: id, runId: "r" }, { type: "runtime-request.respond", threadId: id, requestId: "r", decision: "accept" }, { type: "thread.user-input.dismiss", threadId: id, requestId: "r" },
    { type: "queued-run.cancel", threadId: id, runId: "r" }, { type: "queued-run.start", threadId: id, runId: "r" }, { type: "queued-message.promote-to-steer", threadId: id, queuedRunId: "r", targetRunId: "s" },
    { type: "thread.visit", threadId: id, visitedAt: new Date().toISOString() }, { type: "thread.pin", threadId: id }, { type: "thread.settle", threadId: id }, { type: "thread.snooze", threadId: id, snoozedUntil: new Date(Date.now() + 1e6).toISOString() },
    { type: "thread.runtime-mode.set", threadId: id, runtimeMode: "auto" }, { type: "thread.interaction-mode.set", threadId: id, interactionMode: "plan" },
  ]) {
    const got = await theirs.do(command);
    assert.match("error" in got ? got.error : "accepted", /EnvironmentAuthorizationError.*orchestration:operate/, command.type);
  }
  const launch = await theirs.ask("orchestration.launchThread", { commandId: randomUUID(), projectId: project, title: "x", modelSelection: { instanceId: "fake", model: "default" }, runtimeMode: "auto", interactionMode: "default", workspaceStrategy: { type: "root" } });
  assert.match("error" in launch ? launch.error : "accepted", /EnvironmentAuthorizationError/);
  assert.equal((await reader.pair(server, await server.link(server.port, OPERATE))).step, "done");
  await ui.until("sending", () => ui.row(env, id)?.can?.includes("send"), 20_000);
  await reader.stop();
});

test("nothing that was said is in a log, and the record is private", () => {
  const record = readFileSync(join(core.dir, "acts.jsonl"), "utf8");
  assert.ok(record.length > 0);
  assert.doesNotMatch(core.log, /say it once|turn left|launched words|Größe|thread-|127\.0\.0\.1|token/);
});
