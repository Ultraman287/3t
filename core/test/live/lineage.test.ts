/**
 * Real families: T3's own servers make them, because the fake agent calls T3's own tool to delegate, and its children do too.
 * Everything runs on loopback in folders of this test. See family-agent.mjs.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { Do, Node, Thread } from "../../src/protocol.ts";
import { wait } from "../ui.ts";
import { encode } from "./family-agent.mjs";
import { Core, stopAll, T3Server } from "./rig.ts";

process.env.FAKE_AGENT = new URL("./family-agent.mjs", import.meta.url).pathname;
const one = new T3Server("one");
const core = new Core("core", "--act", "all");
let env = "";

before(async () => {
  await one.start();
  await one.cli("project", "add", one.project);
  await core.start();
  const end = await core.pair(one, await one.link(one.port, "orchestration:operate"));
  assert.equal(end.step, "done", end.reason);
  env = end.env!;
  await core.ui.until("the machine", () => core.ui.envs.get(env)?.phase === "online" && core.ui.rows.get(env)?.sync === "live", 20_000);
});
after(stopAll);

/** What T3's own app does and the core cannot: a client of the test's server that may act. Its login goes nowhere else. */
async function act(server: T3Server, ...commands: object[]): Promise<void> {
  const token = (await server.cli("auth", "session", "issue", "--token-only", "--label", "app", "--scope", "orchestration:read", "--scope", "orchestration:operate")).trim().split("\n").at(-1)!;
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws?orchestrationProtocol=2`, { headers: { authorization: `Bearer ${token}` } } as never);
  await new Promise((done, no) => { socket.addEventListener("open", done, { once: true }); socket.addEventListener("error", () => no(new Error("no socket")), { once: true }); });
  for (const [i, command] of commands.entries()) {
    const exit = new Promise<{ _tag: string }>((done) => socket.addEventListener("message", ({ data }) => {
      for (const m of [JSON.parse(String(data))].flat()) if (m._tag === "Exit" && m.requestId === String(i)) done(m.exit);
    }));
    socket.send(JSON.stringify({ _tag: "Request", id: String(i), tag: "orchestration.dispatchCommand", payload: { commandId: randomUUID(), ...command }, headers: [] }));
    const got = await Promise.race([exit, wait(15_000).then(() => ({ _tag: "nothing" }))]);
    assert.equal(got._tag, "Success", JSON.stringify(got).slice(0, 800));
  }
  socket.close();
}
const rows = (): Thread[] => [...core.ui.rows.get(env)!.items.values()];
const titled = (title: string) => rows().find((r) => r.title === title);
/** What a card shows, without its order, its time and its count of changes. */
const list = () => rows().map(({ rev: _rev, order: _order, updated_ms: _at, preview: _words, ...r }) => r).sort((a, b) => (a.id < b.id ? -1 : 1));
let count = 0;
function press(thread: string, op: Do["op"], args: object): string {
  const u = `${core.run}.${++count}`;
  core.ui.send({ t: "do", u, env, thread, op, args } as Do);
  return u;
}
const done = (u: string) => core.ui.until(`the end of ${u}`, () => core.ui.last("ack", (a) => a.u === u && (a.state === "delivered" || a.state === "refused")), 25_000);
async function start(title: string, plan: object): Promise<string> {
  await one.addThread(title, encode(plan));
  return (await core.ui.until(`the row of ${title}`, () => titled(title), 20_000)).id;
}
async function open(thread: string, machine = env) {
  core.ui.send({ t: "open", env: machine, thread });
  const view = core.ui.thread(machine, thread);
  await core.ui.until("the thread", () => view.view?.state === "live", 20_000);
  return view;
}
const look = (thread: string, on: boolean, machine = env) => core.ui.send({ t: "agents", env: machine, thread, on });
const nodes = (thread: string, machine = env): Node[] => [...(core.ui.thread(machine, thread).tree?.nodes.values() ?? [])];
const named = (thread: string, title: string) => nodes(thread).find((n) => n.title === title);
async function tree(thread: string, what: string, fits: (all: Node[]) => boolean, limit = 30_000): Promise<Node[]> {
  await core.ui.until(what, () => core.ui.thread(env, thread).tree?.state === "live" && fits(nodes(thread)), limit).catch((e) => { console.log(JSON.stringify({ tree: core.ui.thread(env, thread).tree?.state, nodes: nodes(thread), items: core.ui.thread(env, thread).items.slice(-6), log: core.log.slice(-600) }, null, 1).slice(0, 5000)); throw e; });
  return nodes(thread);
}

test("T3's own agents, three levels deep: nested, counted, and only seen when looked at", async () => {
  const id = await start("Family", { delegate: [{ title: "Child", plan: { words: 200, gap: 40, delegate: [{ title: "Grandchild", plan: { words: 200, gap: 40, delegate: [{ title: "Lowest", plan: { words: 200, gap: 40 } }] } }] } }], words: 5 });
  const view = await open(id);
  assert.equal(view.lineage!.up, undefined);
  await core.ui.until("three at work", () => view.lineage!.live === 3, 30_000);
  assert.equal(view.tree, undefined, "nobody asked");
  look(id, true);
  const all = await tree(id, "three nodes", (n) => n.length === 3);
  const by = (t: string) => all.find((n) => n.title === t)!;
  assert.deepEqual([by("Child").under, by("Grandchild").under, by("Lowest").under], [undefined, by("Child").id, by("Grandchild").id]);
  assert.ok(all.every((n) => n.by === "t3" && n.opens && n.talks && n.env === env));
  assert.deepEqual(rows().map((r) => r.title), ["Family"], "no agent stands in the list");
  // The app opens a thread anew after a gap. That does not end the look at its agents.
  const before = core.ui.lines.length;
  await open(id);
  await core.ui.until("the tree again", () => core.ui.lines.slice(before).some((m) => m.t === "tree" && m.thread === id && m.last && m.items.length === 3), 20_000);
  const lowest = await open(by("Lowest").thread!);
  assert.deepEqual([lowest.lineage!.up!.map((a) => [a.title, a.rel]), lowest.lineage!.rel, lowest.lineage!.talks], [[["Family", undefined], ["Child", "subagent"], ["Grandchild", "subagent"]], "subagent", true]);
  assert.equal(lowest.lineage!.row!.title, "Lowest");
  core.ui.send({ t: "close", env, thread: by("Lowest").thread! });
  core.ui.send({ t: "close", env, thread: id });
});

test("finished agents come only after `on`, and the list is the same before, during and after", async () => {
  const id = await start("Finished", { delegate: [{ title: "Done child", plan: { delegate: [{ title: "Done grandchild", plan: {} }] } }] });
  // T3 leaves an agent out of its list when a client connects after it finished, so this one starts again.
  await core.ui.until("the end", () => titled("Finished")?.status === "ready" && titled("Finished")!.agents === undefined, 40_000);
  await core.ui.until("Family too", () => titled("Family")?.status === "ready", 40_000);
  await wait(1_500);
  assert.equal(await core.stop(), 0);
  await core.start();
  await core.ui.until("the machine", () => core.ui.envs.get(env)?.phase === "online" && core.ui.rows.get(env)?.sync === "live", 20_000);
  await wait(500);
  const before = list();
  const envBefore = core.ui.envs.get(env);
  const view = await open(id);
  await wait(300);
  assert.equal(view.lineage!.complete, undefined, "T3 was not asked");
  assert.equal(view.tree, undefined);
  look(id, true);
  const all = await tree(id, "both", (n) => n.length === 2);
  assert.deepEqual(all.map((n) => n.state), ["done", "done"]);
  assert.equal(named(id, "Done grandchild")!.under, named(id, "Done child")!.id);
  await core.ui.until("the count", () => view.lineage!.complete && view.lineage!.over === 2);
  assert.deepEqual(list(), before, "during");
  const child = await open(named(id, "Done child")!.thread!);
  assert.deepEqual([child.lineage!.up!.map((a) => a.title), child.lineage!.row!.title], [["Finished"], "Done child"]);
  look(id, false);
  await core.ui.until("less known again", () => view.lineage!.complete === undefined);
  await wait(300);
  assert.equal(child.lineage!.row!.title, "Done child", "its row stays while it is open");
  assert.deepEqual([list(), core.ui.envs.get(env)], [before, envBefore], "after");
  core.ui.send({ t: "close", env, thread: named(id, "Done child")?.thread ?? child.lineage!.thread });
  core.ui.send({ t: "close", env, thread: id });
});

test("a grandchild that asks is named on the row, and marked in the tree", async () => {
  const id = await start("Asking", { delegate: [{ title: "Middle", plan: { delegate: [{ title: "Asks", runtimeMode: "approval-required", plan: { ask: true } }], words: 400, gap: 40 } }], words: 2 });
  const row = await core.ui.until("the row to say who", () => { const r = titled("Asking"); return r?.waiter_thread !== undefined && r; }, 30_000);
  assert.deepEqual([row.status, row.waiter_title, row.waiter_status, row.waiter_env], ["approval", "Asks", "approval", env]);
  const view = await open(id);
  look(id, true);
  await tree(id, "the one that asks", () => named(id, "Asks")?.waits === "approval");
  assert.equal(named(id, "Asks")!.thread, row.waiter_thread);
  await core.ui.until("the count", () => view.lineage!.needs_you === 1);
  core.ui.send({ t: "close", env, thread: id });
});

test("agents the provider made take no messages", async () => {
  const id = await start("Native", { native: [{ title: "Reader", ms: 6_000 }, { title: "Writer", ms: 6_000 }], words: 3 });
  const view = await open(id);
  look(id, true);
  const all = await tree(id, "both", (n) => n.length === 2);
  assert.ok(all.every((n) => n.by === "provider" && !n.talks), JSON.stringify(all));
  const thread = named(id, "Reader")!.thread!;
  const child = await open(thread);
  assert.deepEqual([child.lineage!.talks, child.lineage!.why, child.lineage!.by, child.lineage!.up!.map((a) => a.title)], [false, "provider", "provider", ["Native"]]);
  await core.ui.until("its rights", () => child.lineage!.row?.can?.length === 0);
  assert.equal(child.lineage!.row!.why, "not_allowed");
  for (const [op, args] of [["send", { text: "x", mode: "auto" }], ["stop", { run: child.lineage!.row!.run ?? "r" }], ["pin", { on: true }]] as const) assert.equal((await done(press(thread, op, args))).reason, "not_allowed", op);
  await tree(id, "their end", (n) => n.every((x) => x.state === "done"));
  await core.ui.until("the count", () => view.lineage!.over === 2 && view.lineage!.live === 0);
  core.ui.send({ t: "close", env, thread });
  core.ui.send({ t: "close", env, thread: id });
});

test("words and a stop reach an agent of T3's, at work and at rest", async () => {
  const id = await start("Words", { delegate: [{ title: "Listener", plan: { words: 600, gap: 40 } }], words: 2 });
  await open(id);
  look(id, true);
  await tree(id, "the agent", () => named(id, "Listener")?.state === "running");
  const thread = named(id, "Listener")!.thread!;
  const child = await open(thread);
  const { run, can } = await core.ui.until("its run", () => { const r = child.lineage?.row; return r?.run !== undefined && r; });
  assert.ok(["send", "steer", "stop"].every((op) => can!.includes(op)), String(can));
  // To steer, T3 stops this provider and hands it the words anew.
  assert.equal((await done(press(thread, "send", { text: `first word ${encode({ words: 600, gap: 40 })}`, mode: "steer", run: run! }))).state, "delivered");
  const later = (await core.ui.until("its run now", () => { const r = child.lineage?.row; return r?.run !== undefined && r; })).run!;
  assert.equal((await done(press(thread, "stop", { run: later }))).state, "delivered");
  await core.ui.until("rest", () => child.lineage!.row?.run === undefined, 20_000);
  // T3 sends no row of an agent that rested before the core connected.
  assert.equal(await core.stop(), 0);
  await core.start();
  await core.ui.until("the machine", () => core.ui.envs.get(env)?.can?.includes("launch"), 20_000);
  const again = await open(thread);
  await core.ui.until("its row", () => again.lineage?.row?.can?.includes("send"));
  assert.equal(titled("Listener"), undefined);
  assert.equal((await done(press(thread, "stop", { run: later }))).reason, "changed");
  assert.equal((await done(press(thread, "send", { text: "second word", mode: "auto" }))).state, "delivered");
  for (const word of ["first word", "second word"]) assert.equal(again.items.filter((i) => i.kind === "user" && i.text!.startsWith(word)).length, 1, word);
  core.ui.send({ t: "close", env, thread });
  core.ui.send({ t: "close", env, thread: id });
});

test("side chats and forks stand in the tree of the thread they came from, and name it", async () => {
  const id = await start("Talk", { words: 3 });
  await core.ui.until("the end", () => titled("Talk")?.status === "ready" && titled("Talk")?.run === undefined, 20_000);
  const fork = (title: string, more: object) => ({ type: "thread.fork", createdBy: "user", creationSource: "web", sourceThreadId: id, targetThreadId: `thread:${randomUUID()}`, sourcePoint: { type: "latest_stable" }, title, ...more });
  const [chat, own] = [fork("Aside", { sideChat: true }), fork("Another way", {})];
  await act(one, chat, own);
  const view = await open(id);
  look(id, true);
  await tree(id, "both", (n) => n.length === 2);
  assert.deepEqual([named(id, "Aside")!.kind, named(id, "Another way")!.kind, named(id, "Aside")!.state], ["side_chat", "fork", "idle"]);
  assert.ok(named(id, "Aside")!.order < named(id, "Another way")!.order);
  assert.deepEqual([view.lineage!.live, view.lineage!.over], [0, 0]);
  assert.ok(titled("Another way"), "a fork is a thread of its own");
  assert.equal(titled("Aside"), undefined);
  const aside = await open(chat.targetThreadId);
  assert.deepEqual([aside.lineage!.rel, aside.lineage!.up!.map((a) => a.title), aside.lineage!.talks], ["side_chat", ["Talk"], true]);
  const other = await open(own.targetThreadId);
  assert.deepEqual([other.lineage!.up, other.lineage!.from!.title, other.lineage!.from!.rel, other.lineage!.row], [undefined, "Talk", "fork", undefined]);
  for (const t of [chat.targetThreadId, own.targetThreadId, id]) core.ui.send({ t: "close", env, thread: t });
});

test("while the machine is away the last tree stays, and comes back to life with it", async () => {
  const id = titled("Finished")!.id;
  await open(id);
  look(id, true);
  const all = await tree(id, "both", (n) => n.length === 2);
  await one.stop();
  await core.ui.until("the last known", () => core.ui.thread(env, id).tree?.state === "cached", 20_000);
  assert.deepEqual(nodes(id), all);
  await one.start();
  core.ui.send({ t: "retry", env });
  await tree(id, "both again", (n) => n.length === 2, 40_000);
  core.ui.send({ t: "close", env, thread: id });
});

test("an agent on another machine: one node with its count, and its own tree there", async () => {
  const two = new T3Server("two");
  await two.start();
  await two.cli("project", "add", two.project);
  await two.addThread("There", encode({}));
  const link = await two.cli("pair", "--label", "desk");
  const code = /token=([A-Za-z0-9]+)/.exec(link)?.[1];
  assert.ok(code, "a pairing code");
  await one.cli("environment", "link", `http://127.0.0.1:${two.port}`, "--pairing-code", code, "--access", "full-access");
  const end = await core.pair(two);
  assert.equal(end.step, "done", end.reason);
  const there = end.env!;
  const project = (await core.ui.until("the other list", () => [...(core.ui.rows.get(there)?.items.values() ?? [])].find((r) => r.title === "There"), 20_000)).project;
  const id = await start("Far", { delegate: [{ title: "Remote", target: { environmentId: there, projectId: project }, plan: { words: 300, gap: 40, delegate: [{ title: "Below", plan: { words: 200, gap: 40 } }] } }] });
  const view = await open(id);
  look(id, true);
  await tree(id, "the remote one", (n) => n.length === 1 && n[0]!.env === there && n[0]!.agents === 1);
  const remote = named(id, "Remote")!;
  assert.deepEqual([remote.opens, remote.talks, remote.by], [true, true, "t3"]);
  assert.equal(view.lineage!.live, 1);
  assert.ok(![...core.ui.rows.get(there)!.items.values()].some((r) => r.title === "Remote"), "it stands under its parent, so no list has it");
  const child = await open(remote.thread!, there);
  assert.deepEqual([child.lineage!.rel, child.lineage!.up!.map((a) => [a.env, a.title]), child.lineage!.row!.title], ["delegated", [[env, "Far"]], "Remote"]);
  look(remote.thread!, true, there);
  await core.ui.until("its own agent", () => nodes(remote.thread!, there).some((n) => n.title === "Below"), 20_000);
});
