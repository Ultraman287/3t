/**
 * The whole product but the headset's display: the real app, the installed core and Node, and two real T3 servers with a
 * scripted agent, all on one machine. One story, in order: each test starts from what the one before it left behind.
 */
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { root, stopAll, T3Server } from "../../core/test/live/rig.ts";
import { until, wait } from "../../core/test/ui.ts";
import { BUTTON, card, NOWHERE, Person, row } from "./aim.ts";
import { childrenOf, isAlive, memoryOf, Run } from "./app.ts";
import { Owner } from "./owner.ts";

const one = new T3Server("one", undefined, { threadGroupsEnabled: true });
const two = new T3Server("two", undefined, { threadGroupsEnabled: true });
const app = join(root, "app");
const threads: Record<string, string> = {};
let ownerOne: Owner;
let run: Run;

const CODE = /token=([A-Z0-9]{12})/;
const codeOf = async (server: T3Server): Promise<string> => CODE.exec(await server.link())![1]!;
/** What stands in the places, and which group is open, from the layout the app saved. */
const layout = () => JSON.parse(readFileSync(join(app, "state/live.json"), "utf8")) as { entries: { id: string; group: string }[]; group: string };
/** Opens a thread by its card. One with a group is its only member, so its card is the first of the opened group. */
function open(person: Person, id: string, group = ""): Person {
  const { entries, group: at } = layout();
  if (at !== "" && at !== group) person.press("back").wait(300);
  if (at === "" || at !== group) person.choose(card(entries.findIndex((e) => (group === "" ? e.id === id : e.group === group)))).wait(300);
  return group === "" ? person : person.choose(card(0));
}
const coreOf = (r: Run): number => childrenOf(r.child.pid!)[0]!;

before(async () => {
  await Promise.all([one.start(), two.start()]);
  await Promise.all([one, two].map((s) => s.cli("project", "add", s.project)));
  for (const [server, title, prompt] of [[one, "Fix the indexing stall", "words 12 gap 5"], [one, "Look at the page", "frame-tool words 6 gap 5"], [one, "Run the tests", "words 5 gap 5"], [two, "Rotate the backups", "words 9 gap 5"]] as const)
    threads[title] = (await server.addThread(title, prompt)).trim();
  ownerOne = await Owner.of(one);
  const ownerTwo = await Owner.of(two);
  // The same name on two machines, and two different groups.
  await ownerOne.group(threads["Fix the indexing stall"]!, "group-one", "Release");
  await ownerTwo.group(threads["Rotate the backups"]!, "group-two", "Release");
  ownerTwo.close();
});
after(async () => {
  run?.kill();
  ownerOne?.close();
  await stopAll();
});

test("a new headset pairs by looking at keys", async () => {
  const person = new Person().wait(3_000).picture("unpaired").choose(BUTTON).picture("keys").pair(`127.0.0.1:${one.port}`, await codeOf(one), "keys").wait(5_000).picture("first-list");
  run = new Run(app, "1-pair", person);
  assert.equal(await run.done, 0, run.output);
  assert.equal(run.asked().filter((m) => m.t === "pair").length, 1);
  const said = run.said();
  assert.ok(said.some((m) => m.t === "pairing" && m.step === "done"), JSON.stringify(said.filter((m) => m.t === "pairing")));
  const env = said.findLast((m) => m.t === "env" && m.item.phase === "online");
  assert.ok(env?.t === "env");
  assert.deepEqual(env.item.scopes, ["orchestration:read"]);
  for (const name of ["catalog.json", "key.json"]) assert.equal(statSync(join(app, "state/core", name)).mode & 0o777, 0o600, name);
  assert.ok(layout().entries.some((e) => e.id === threads["Run the tests"]));
});

test("it stays paired, takes a second machine, and keeps groups of one name apart", async () => {
  const person = new Person().wait(4_000).picture("one-machine").choose(row(3)).pair(`127.0.0.1:${two.port}`, await codeOf(two)).wait(5_000).picture("two-machines");
  run = new Run(app, "2-second", person);
  assert.equal(await run.done, 0, run.output);
  const rows = run.said().flatMap((m) => (m.t === "threads" ? m.items : m.t === "thread" ? [m.item] : []));
  const group = (title: string) => rows.findLast((r) => r.title === title);
  assert.deepEqual([group("Fix the indexing stall")?.group, group("Rotate the backups")?.group], ["group-one", "group-two"]);
  assert.deepEqual([group("Fix the indexing stall")?.group_name, group("Rotate the backups")?.group_name], ["Release", "Release"]);
  const online = new Set(run.said().flatMap((m) => (m.t === "env" && m.item.phase === "online" ? [m.item.id] : [])));
  assert.equal(online.size, 2);
});

test("an answer streams into the reader, and nothing can be sent", async () => {
  const id = threads["Fix the indexing stall"]!;
  const person = open(new Person().wait(4_000), id, "group-one").look(NOWHERE).wait(5_000).picture("streaming").wait(5_000).picture("answered");
  // Dictating ends in a refusal, not in a message.
  person.look(card(0)).hold("talk", 800).wait(1_500).press("select").wait(300).picture("not-sent").press("back").wait(500);
  run = new Run(app, "3-stream", person);
  await run.heard("the open thread", (l) => l.some((m) => m.t === "view" && m.thread === id && m.state === "live"));
  await ownerOne.send(id, "words 150 gap 40");
  assert.equal(await run.done, 0, run.output);
  assert.ok(run.said().filter((m) => m.t === "append" && m.thread === id).length > 3);
  assert.equal(run.asked().filter((m) => m.t === "do").length, 0);
  assert.match(readFileSync(join(app, "state/live.json"), "utf8"), /words that must not be sent/, "the words were lost");
});

test("a tool and a request for approval are shown", async () => {
  const asking = threads["Run the tests"]!;
  await ownerOne.askFirst(asking);
  await ownerOne.send(asking, "frame-ask words 5 gap 5");
  const tool = threads["Look at the page"]!;
  const person = open(new Person().wait(4_000).picture("needs-you"), asking).look(NOWHERE).wait(2_500).picture("approval").press("back").wait(300);
  person.choose(card(layout().entries.findIndex((e) => e.id === tool))).look(NOWHERE).wait(2_500).picture("tool");
  run = new Run(app, "4-asks", person);
  assert.equal(await run.done, 0, run.output);
  const ask = run.said().flatMap((m) => (m.t === "asks" && m.thread === asking ? m.items : [])).find((a) => a.kind === "approval");
  assert.ok(ask, "no approval arrived");
  assert.equal(ask.why, "read_only");
  assert.ok(!ask.can?.length);
  const items = run.said().flatMap((m) => (m.t === "items" && m.thread === tool ? m.items : []));
  // T3 holds the result back until somebody asks for it, picture and all: the tool says that there is more.
  assert.ok(items.some((i) => i.kind === "tool" && i.more));
});

test("a server that restarts comes back by itself", async () => {
  const id = threads["Fix the indexing stall"]!;
  const person = open(new Person().wait(4_000), id, "group-one").look(NOWHERE).wait(5_000).picture("server-away").wait(22_000).picture("server-back");
  run = new Run(app, "5-server", person);
  const env = await run.heard("the open thread", (l) => l.find((m) => m.t === "view" && m.thread === id && m.state === "live"));
  assert.ok(env.t === "view");
  await one.stop();
  const from = run.said().length;
  await run.heard("the loss", (l) => l.slice(from).some((m) => m.t === "env" && m.item.id === env.env && m.item.phase === "reconnecting"));
  await wait(3_000);
  await one.start();
  const back = Date.now();
  const again = run.said().length;
  await run.heard("the return", (l) => l.slice(again).some((m) => m.t === "view" && m.thread === id && m.state === "live"));
  console.log(`# live again ${Date.now() - back} ms after the server`);
  assert.equal(await run.done, 0, run.output);
  assert.equal(run.asked().filter((m) => m.t === "pair").length, 0);
  ownerOne.close();
  ownerOne = await Owner.of(one);
});

test("a core that is killed is started again, and the open thread with it", async () => {
  const id = threads["Fix the indexing stall"]!;
  const person = open(new Person().wait(4_000), id, "group-one").look(NOWHERE).wait(8_500).picture("core-back");
  run = new Run(app, "6-core", person);
  const live = (l: ReturnType<Run["said"]>) => l.filter((m) => m.t === "view" && m.thread === id && m.state === "live").length;
  await run.heard("the open thread", (l) => live(l) > 0);
  const [watcher] = childrenOf(run.child.pid!);
  const [core] = childrenOf(watcher!);
  const before = live(run.said());
  const at = Date.now();
  process.kill(core!, "SIGKILL");
  await run.heard("the thread again", (l) => l.filter((m) => m.t === "welcome").length === 2 && live(l) > before);
  console.log(`# live again ${Date.now() - at} ms after kill -9 of the core`);
  assert.equal(await run.done, 0, run.output);
});

test("a core that hangs is replaced, and the app never stops drawing", async () => {
  run = new Run(app, "7-frozen-core", new Person().wait(17_000).picture("core-frozen").wait(6_000).picture("core-replaced"), {});
  const core = await until("the core", () => coreOf(run));
  await wait(4_000);
  process.kill(core, "SIGSTOP");
  await until("another core", () => { const now = coreOf(run); return now !== undefined && now !== core; }, 22_000);
  assert.ok(!isAlive(core));
  assert.equal(await run.done, 0, run.output);
  assert.ok(Number(/missed (\d+)/.exec(run.report())![1]) < 5, run.report());
});

test("an app that stood still goes on with the same core, as after sleep", async () => {
  run = new Run(app, "8-frozen-app", new Person().wait(32_000).picture("after-standstill"));
  await run.heard("the machines", (l) => l.some((m) => m.t === "env" && m.item.phase === "online"));
  await wait(1_000);
  run.child.kill("SIGSTOP");
  await wait(20_000);
  run.child.kill("SIGCONT");
  assert.equal(await run.done, 0, run.output);
  assert.equal(run.said().filter((m) => m.t === "welcome").length, 1);
  assert.ok(run.asked().some((m) => m.t === "wake" && m.why === "resumed"));
});

test("nothing outlives an app that is killed, and the next one starts paired", async () => {
  run = new Run(app, "9-killed", new Person().wait(30_000), {});
  const core = await until("the core", () => coreOf(run));
  await wait(6_000);
  console.log(`# memory: app ${memoryOf(run.child.pid!)} MiB, core ${memoryOf(core)} MiB, with two machines and no thread open`);
  run.kill();
  await run.done;
  await until("the core to end", () => !isAlive(core), 3_000);

  run = new Run(app, "10-again", new Person().wait(800).picture("start-0.8s").wait(1_200).picture("start-2s").wait(3_000));
  assert.equal(await run.done, 0, run.output);
  const lines = run.lines();
  const first = (what: string, fits: (m: (typeof lines)[number]["m"]) => boolean) => console.log(`# start: ${what} after ${(lines.find((l) => l.from === "core" && fits(l.m))?.at ?? NaN) - run.began} ms`);
  first("the core greets", (m) => m.t === "welcome");
  first("cached cards", (m) => m.t === "threads");
  first("live cards", (m) => m.t === "threads" && m.sync === "live");
  console.log(`# ${run.report()}`);
  assert.equal(run.asked().filter((m) => m.t === "pair").length, 0);
});
