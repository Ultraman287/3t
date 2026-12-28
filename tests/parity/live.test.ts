/**
 * The built core against isolated servers, compared with what the server's own command line lists. T3_SERVER may be any version,
 * so this is also the test for an older or a newer stable T3. The servers and their data are made here and removed again.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Core, stopAll, T3Server } from "../../core/test/live/rig.ts";

// T3 sends its newest 25 settled threads with the list and only counts the older ones.
const SETTLED = 30;
process.env.FAKE_AGENT ??= new URL("../../core/test/live/fake-agent.mjs", import.meta.url).pathname;
const one = new T3Server("one", undefined, { threadGroupsEnabled: true });
const core = new Core("core");
let env = "";
/** Older servers have no command for settling; there the cases about it are left out. */
let settles = false;
const idIn = (out: string): string => out.trim().split(/\s+/).at(-1) || assert.fail("no thread id");
const rows = () => [...(core.ui.rows.get(env)?.items.values() ?? [])];
const row = (id: string) => core.ui.row(env, id);

before(async () => {
  await one.start();
  await one.cli("project", "add", one.project);
  settles = /^\s+settle\s/m.test(await one.cli("thread", "--help").catch((e: { stdout?: string }) => e.stdout ?? ""));
  await core.start();
  const end = await core.pair(one);
  assert.equal(end.step, "done", `${end.reason} ${end.text}`);
  env = end.env!;
  await core.ui.until("the machine", () => core.ui.envs.get(env)?.phase === "online" && core.ui.rows.get(env)?.sync === "live", 20_000);
  console.log(`# T3 ${core.ui.envs.get(env)!.server_version}`);
});
after(stopAll);

test("a thread that is settled moves, and comes back with a new message", async (t) => {
  if (!settles) return t.skip("this server cannot settle from its command line");
  const id = idIn(await one.addThread("Turns", "words 3 gap 1"));
  await core.ui.until("the end of its turn", () => row(id)?.status === "ready" && row(id)?.preview, 20_000);
  await one.cli("thread", "settle", id);
  await core.ui.until("Settled", () => row(id)?.section === "settled");
  await one.cli("thread", "send", id, "words 100 gap 20");
  await core.ui.until("active and at work", () => row(id)?.section !== "settled" && row(id)?.status === "working", 10_000);
});

test("a message sent to a busy thread waits in its queue and is shown once as such", async () => {
  const id = idIn(await one.addThread("Queue", "words 200 gap 25"));
  await core.ui.until("work", () => row(id)?.status === "working", 15_000);
  core.ui.send({ t: "open", env, thread: id });
  await one.cli("thread", "send", id, "words 3 gap 1 and the docs");
  const open = core.ui.thread(env, id);
  const queued = await core.ui.until("the queued message", () => open.asks.find((a) => a.kind === "queued" && a.state === "pending"), 10_000);
  assert.match(queued.text!, /and the docs/);
  assert.deepEqual([queued.can, queued.why], [[], "read_only"]);
  await core.ui.until("its turn", () => !open.asks.some((a) => a.kind === "queued"), 20_000);
  await core.ui.until("it in the timeline", () => open.items.filter((i) => i.kind === "user" && /and the docs/.test(i.text ?? "")).length === 1, 10_000);
  core.ui.send({ t: "close", env, thread: id });
});

test("a renamed machine carries its new name without a new pairing", async () => {
  await one.cli("environment", "name", "Renamed desk");
  await core.ui.until("the new name", () => core.ui.envs.get(env)?.name === "Renamed desk", 10_000);
});

test("settled threads that T3 leaves out of its list are at least counted", async (t) => {
  if (!settles) return t.skip("this server cannot settle from its command line");
  const ids: string[] = [];
  const work = Array.from({ length: SETTLED }, (_, i) => i);
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let i = work.pop(); i !== undefined; i = work.pop()) ids.push(idIn(await one.addThread(`Old ${i}`, "words 1 gap 0")));
  }));
  await core.ui.until("all of them", () => ids.every((id) => row(id)?.status === "ready"), 60_000);
  const left = [...ids];
  await Promise.all(Array.from({ length: 6 }, async () => { for (let id = left.pop(); id !== undefined; id = left.pop()) await one.cli("thread", "settle", id); }));
  await core.ui.until("all settled", () => ids.every((id) => row(id)?.section === "settled"), 30_000);
  // A list read afresh is the one without the older threads.
  const fresh = new Core("fresh");
  await fresh.start();
  await fresh.pair(one);
  await fresh.ui.until("its list", () => fresh.ui.envs.get(env)?.phase === "online" && fresh.ui.rows.get(env)?.sync === "live", 20_000);
  const missing = ids.filter((id) => fresh.ui.row(env, id) === undefined);
  const said = (fresh.ui.envs.get(env)!.over_limit ?? 0) + (fresh.ui.envs.get(env)!.hidden ?? 0);
  console.log(`# ${ids.length} settled, ${missing.length} not in a fresh list, ${said} counted; the first core has ${rows().length} rows`);
  assert.equal(said, missing.length);
  await fresh.stop();
});
