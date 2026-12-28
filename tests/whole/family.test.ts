/**
 * Groups and agents, end to end: the real app with --act on a real T3 server whose agent delegates with T3's own tool.
 * What is said and stopped while an agent is open must reach that agent, and a thread begun in an open group must join it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { encode } from "../../core/test/live/family-agent.mjs";
import { Phone, root, stopAll, T3Server } from "../../core/test/live/rig.ts";
import type { FromUi } from "../../core/src/protocol.ts";
import { BAR, BUTTON, card, NEW, NOWHERE, Person, row, TWO, WORDS } from "./aim.ts";
import { Run } from "./app.ts";

process.env.FAKE_AGENT = new URL("../../core/test/live/family-agent.mjs", import.meta.url).pathname;
const server = new T3Server("family", undefined, { threadGroupsEnabled: true });
const app = join(root, "family-app");
const GROUP = { id: "g-release", name: "Release" };
let phone: Phone;
let work = "";
let run: Run;

before(async () => {
  await server.start();
  await server.cli("project", "add", server.project);
  phone = await Phone.connect(server, "orchestration:read", "orchestration:operate");
  work = (await server.addThread("Work", encode({ delegate: [{ title: "Listener", plan: { words: 3000, gap: 40 } }], words: 2 }))).trim();
  const got = await phone.do({ type: "thread.group.set", threadId: work, group: GROUP });
  assert.ok("ok" in got, JSON.stringify(got));
  const code = /token=([A-Z0-9]{12})/.exec(await server.link(server.port, "orchestration:operate"))![1]!;
  await act("f1-pair", new Person().wait(3_000).choose(BUTTON).pair(`127.0.0.1:${server.port}`, code).wait(5_000));
});
after(async () => {
  run?.kill();
  await stopAll();
});

async function act(name: string, person: Person, words = "nothing"): Promise<Run> {
  run = new Run(app, name, person, { watched: true, act: "all", words });
  assert.equal(await run.done, 0, run.output);
  return run;
}
const did = (r: Run) => r.asked().filter((m): m is Extract<FromUi, { t: "do" }> => m.t === "do" && m.op !== "visit");
const endOf = (r: Run, u: string) => r.said().findLast((m) => m.t === "ack" && m.u === u);
const told = (r: Run): string => JSON.stringify([did(r), r.said().filter((m) => m.t === "ack")]);
/** The group is the only card there is. */
const inGroup = (): Person => new Person().wait(4_000).choose(card(0)).look(NOWHERE).wait(700);
const page = (): string[] => (JSON.parse(readFileSync(join(app, "state/live.json"), "utf8")).order as { id: string }[]).map((k) => k.id);

test("a thread begun by voice in an open group joins it", async () => {
  const p = inGroup().picture("f2-group").choose(NEW).wait(700).picture("f2-where").choose(TWO[0]).wait(300).hold("talk", 800).wait(900).look(WORDS).wait(400).picture("f2-words").press("select").wait(5_000).picture("f2-started");
  const r = await act("f2-new", p, "a thread for the group");
  assert.deepEqual(did(r).map((m) => m.op), ["launch"], told(r));
  const { args, u } = did(r)[0] as Extract<FromUi, { op: "launch" }>;
  assert.deepEqual([args.group, args.group_name], [GROUP.id, GROUP.name]);
  const end = endOf(r, u);
  assert.ok(end?.t === "ack" && end.state === "delivered", told(r));
  assert.equal(((await phone.thread(end.thread!)).thread.group as { id: string } | null)?.id, GROUP.id);
});

test("words and a stop at an open agent reach the agent, not the thread it works for", async () => {
  const slot = page().indexOf(work);
  const p = inGroup().choose(card(slot < 0 ? 0 : slot)).look(NOWHERE).wait(2_000).choose("0,-21.4").wait(1_500).picture("f3-agents").choose(row(0)).look(NOWHERE).wait(2_000).picture("f3-agent");
  p.look("0,0").hold("talk", 800).wait(900).look(WORDS).wait(400).picture("f3-words").press("select").wait(4_000).picture("f3-sent");
  p.look("0,0").press("select").wait(700).picture("f3-menu").look(BAR).hold("select", 800).wait(4_000).picture("f3-stopped");
  const r = await act("f3-agent", p, `a word for the agent ${encode({ words: 3000, gap: 40 })}`);
  const agent = r.said().flatMap((m) => (m.t === "tree" ? m.items : m.t === "node" ? [m.item] : [])).find((n) => n.title === "Listener")!.thread;
  assert.deepEqual(did(r).map((m) => [m.op, m.thread]), [["send", agent], ["stop", agent]], told(r));
  for (const m of did(r)) { const end = endOf(r, m.u); assert.ok(end?.t === "ack" && end.state === "delivered", told(r)); }
  const texts = async (id: string) => (await phone.thread(id)).messages.filter((m) => m.text.includes("a word for the agent")).length;
  assert.deepEqual([await texts(agent!), await texts(work)], [1, 0]);
});
