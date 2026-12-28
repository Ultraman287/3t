/**
 * Acting, end to end: the real app with --act, the installed core, and a real T3 server with a scripted agent. The wearer looks,
 * presses and speaks (words given on the command line); what counts is what the agent was given and T3 says afterwards.
 * One story, in order.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { root, stopAll, T3Server } from "../../core/test/live/rig.ts";
import type { FromUi } from "../../core/src/protocol.ts";
import { BAR, BUTTON, card, FOUR, MENU, NEW, NOWHERE, Person, row, TWO, WORDS } from "./aim.ts";
import { Run } from "./app.ts";

// With full access T3 would say yes for the wearer.
const server = new T3Server("acting", undefined, { defaultRuntimeMode: "approval-required" });
const app = join(root, "acting-app");
let run: Run;
const placed: string[] = [];

before(async () => {
  await server.start();
  await server.cli("project", "add", server.project);
});
after(async () => {
  run?.kill();
  await stopAll();
});

const link = async (...scopes: string[]): Promise<string> => /token=([A-Z0-9]{12})/.exec(await server.link(server.port, ...scopes))![1]!;
const slotOf = (id: string): number => (JSON.parse(readFileSync(join(app, "state/live.json"), "utf8")).order as { id: string }[]).findIndex((k) => k.id === id);
const given = (text: string): number => server.agent().flatMap((l) => l.prompt ?? []).filter((p) => p.includes(text)).length;
const did = (r: Run) => r.asked().filter((m): m is Extract<FromUi, { t: "do" }> => m.t === "do");
const statesOf = (r: Run, u: string): string[] => [...new Set(r.said().flatMap((m) => (m.t === "ack" && m.u === u ? [m.state] : [])))];
const told = (r: Run): string => JSON.stringify([did(r), r.said().filter((m) => m.t === "ack")]);
/** A thread made at the desk, and seen once by the app so that it has its place. */
async function thread(title: string, prompt: string): Promise<string> {
  const id = (await server.addThread(title, prompt)).trim();
  run = new Run(app, `place-${title}`, new Person().wait(4_000), { watched: true, act: "all" });
  assert.equal(await run.done, 0, run.output);
  assert.ok(slotOf(id) >= 0 && slotOf(id) < 6, `${title} has no place`);
  placed.push(id);
  return id;
}
async function act(name: string, person: Person, words = "nothing", acting = "all"): Promise<Run> {
  run = new Run(app, name, person, { watched: true, act: acting, words });
  assert.equal(await run.done, 0, run.output);
  return run;
}
const open = (id: string): Person => new Person().wait(4_000).choose(card(slotOf(id))).look(NOWHERE).wait(2_000);

test("a login that may only read: nothing is offered, and it says what to do", async () => {
  const r = await act("a1-read", new Person().wait(3_000).choose(BUTTON).pair(`127.0.0.1:${server.port}`, await link()).wait(4_000).picture("a1-read-only").choose(NEW).wait(600).picture("a1-still"));
  assert.equal(r.said().findLast((m) => m.t === "env")?.item.why, "scope");
  assert.ok(!r.asked().some((m) => m.t === "do"), told(r));
});

test("paired again with a link that allows sending, a new thread is started by voice", async () => {
  const again = new Person().wait(4_000).choose(row(0)).pair(`127.0.0.1:${server.port}`, await link("orchestration:operate")).wait(5_000).picture("a2-can-start");
  again.choose(NEW).wait(700).picture("a2-projects").choose(TWO[0]).wait(300).hold("talk", 800).wait(900).look(WORDS).wait(400).picture("a2-words").press("select").wait(5_000).picture("a2-started");
  const r = await act("a2-launch", again, "started by voice words 5 gap 5");
  const all = did(r);
  assert.deepEqual(all.map((m) => m.op), ["launch"], told(r));
  assert.equal(statesOf(r, all[0]!.u).at(-1), "delivered", told(r));
  assert.equal(given("started by voice"), 1);
});

test("an approval: looked at, chosen, and held on the bar", async () => {
  const id = await thread("Asks", "frame-ask words 3 gap 0");
  const r = await act("a3-approval", open(id).choose(MENU[1]).wait(200).picture("a3-menu").wait(500).choose(MENU[0]).wait(700).picture("a3-sheet").choose(FOUR[1]).wait(700).picture("a3-chosen").look(BAR).hold("select", 800).wait(4_000).picture("a3-done"));
  assert.deepEqual(did(r).map((m) => [m.op, m.thread]), [["answer", id]], told(r));
  assert.equal(statesOf(r, did(r)[0]!.u).at(-1), "delivered", told(r));
  const { args } = did(r)[0] as Extract<FromUi, { op: "answer" }>;
  const ask = r.said().flatMap((m) => (m.t === "asks" && m.thread === id ? m.items : [])).find((a) => a.id === args.ask)!;
  assert.equal(ask.options!.find((o) => o.id === args.option)?.label, "Allow");
  assert.equal(server.agent().findLast((l) => l.answer)?.answer?.outcome?.optionId, "yes");
});

test("a form of four questions: chosen, several, spoken, and sent in one go", async () => {
  const id = await thread("Form", "frame-form words 3 gap 0");
  const p = open(id).choose(MENU[1]).wait(700).choose(MENU[0]).wait(700);
  const next = (): Person => p.look(BAR).press("select").wait(700);
  p.picture("a4-first").choose(TWO[1]).wait(200); next();
  p.picture("a4-second").choose(FOUR[0]).choose(FOUR[2]).wait(200); next();
  p.picture("a4-third").hold("talk", 800).wait(900).picture("a4-spoken"); next();
  p.picture("a4-fourth").choose(TWO[0]).wait(200); next();
  p.picture("a4-all").look(BAR).hold("select", 800).wait(4_000).picture("a4-done");
  const r = await act("a4-form", p, "Frame");
  assert.deepEqual(did(r).map((m) => [m.op, m.thread]), [["answer", id]], told(r));
  assert.equal(statesOf(r, did(r)[0]!.u).at(-1), "delivered", told(r));
  const { content } = server.agent().findLast((l) => l.answer)!.answer!;
  assert.deepEqual([content!.layout, content!.checks, content!.name, typeof content!.loud], ["list", ["types", "lint"], "Frame", "boolean"]);
});

test("a reply during a run says how it goes in, and the run is stopped in two steps", async () => {
  const id = await thread("Runs", "words 900 gap 25");
  const p = open(id).look(card(slotOf(id))).hold("talk", 800).wait(900).look(WORDS).wait(400).picture("a5-words").press("select").wait(3_000).picture("a5-sent");
  p.look("0,0").press("select").wait(700).picture("a5-menu").wait(4_000);
  const r = await act("a5-reply", p, "one more thing");
  const [send] = did(r);
  assert.ok(send?.op === "send" && did(r).length === 1, told(r));
  assert.equal(send.args.run, r.said().flatMap((m) => (m.t === "threads" ? m.items : m.t === "thread" ? [m.item] : [])).findLast((x) => x.id === id && x.run)?.run);
  assert.ok(["recorded", "delivered"].includes(statesOf(r, send.u).at(-1)!), told(r));
  console.log(`# mode ${send.args.mode}, ${statesOf(r, send.u).join(" ")}`);
});

test("a run is stopped by a hold on the bar, not by a short press", async () => {
  const id = await thread("Stops", "words 900 gap 25");
  const p = open(id).look("0,0").press("select").wait(700).picture("a6-stop").look(BAR).press("select").wait(800).picture("a6-short").look(BAR).hold("select", 800).wait(3_000).picture("a6-stopped");
  const r = await act("a6-stop", p);
  assert.deepEqual(did(r).map((m) => [m.op, m.thread]), [["stop", id]], told(r));
  assert.equal(statesOf(r, did(r)[0]!.u).at(-1), "delivered", told(r));
});

test("allowed for one thread, the app sends to no other", async () => {
  const mine = await thread("Mine", "words 3 gap 0"), other = placed[0]!;
  const p = new Person().wait(4_000);
  for (const id of [other, mine]) p.look(card(slotOf(id))).hold("talk", 800).wait(900).look(WORDS).wait(400).picture(`a7-${id === mine ? "mine" : "other"}`).press("select").wait(1_500).press("cancel").wait(300);
  const r = await act("a7-one", p.wait(2_000), "for one thread only words 2 gap 0", `thread:${mine}`);
  assert.deepEqual(did(r).map((m) => [m.op, m.thread]), [["send", mine]], told(r));
  assert.equal(given("for one thread only"), 1);
});

/** For those who may not: a server with three threads, one that is done, one at work and one that asks. */
const shut = new T3Server("shut", undefined, { defaultRuntimeMode: "approval-required" });
let three: string[] = [];
const refused = async (name: string, acting: string | undefined, why: string): Promise<void> => {
  if (three.length === 0) {
    await shut.start();
    await shut.cli("project", "add", shut.project);
    for (const [title, prompt] of [["Is done", "words 3 gap 0"], ["Goes on", "words 6000 gap 25"], ["Waits", "frame-ask words 3 gap 0"]] as const) three.push((await shut.addThread(title, prompt)).trim());
  }
  const own = join(root, `only-${name}`);
  // Without --act a link that would allow more still gives a login for reading.
  const code = /token=([A-Z0-9]{12})/.exec(await shut.link(shut.port, ...(acting ? [] : ["orchestration:operate"])))![1]!;
  const read = async (step: string, p: Person): Promise<Run> => {
    run = new Run(own, `a8-${name}${step}`, p, { watched: true, act: acting, words: "words that nobody may send" });
    assert.equal(await run.done, 0, run.output);
    return run;
  };
  const paired = await read("-pair", new Person().wait(3_000).choose(BUTTON).pair(`127.0.0.1:${shut.port}`, code).wait(5_000));
  assert.deepEqual(paired.said().findLast((m) => m.t === "env" && m.item.phase === "online")?.item.scopes, ["orchestration:read"]);
  const order = (JSON.parse(readFileSync(join(own, "state/live.json"), "utf8")).order as { id: string }[]).map((k) => k.id);
  const [done, runs, waits] = three.map((id) => card(order.indexOf(id))) as [string, string, string];
  const p = new Person().wait(4_000);
  p.look(done).hold("talk", 800).wait(900).look(WORDS).wait(400).picture(`a8-${name}-words`).press("select").wait(600).picture(`a8-${name}-refused`).press("cancel").wait(400);
  p.choose(waits).wait(2_500).choose("0,-10").wait(500).picture(`a8-${name}-approval`).hold("select", 800).wait(300).press("back").wait(300);
  p.choose(runs).wait(2_500).choose("0,-10").wait(500).picture(`a8-${name}-stop`).hold("select", 800).wait(300).press("back").wait(1_000).picture(`a8-${name}-centre`);
  const r = await read("", p);
  assert.equal(did(r).length, 0, told(r));
  assert.equal(r.said().find((m) => m.t === "welcome")?.writes, acting !== undefined);
  const asks = r.said().flatMap((m) => (m.t === "asks" && m.thread === three[2] ? m.items : [])).filter((a) => a.kind === "approval");
  assert.deepEqual([...new Set(asks.map((a) => a.why))], [why], JSON.stringify(asks));
  assert.equal(shut.agent().filter((l) => l.prompt?.includes("nobody may send") || l.answer).length, 0);
};
test("nothing leaves with a login that may only read, and it says why", () => refused("scope", "all", "scope"));
test("nothing leaves from an app that was started without --act, and it says why", () => refused("reader", undefined, "read_only"));
