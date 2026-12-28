/**
 * The whole app in the simulator, ended by kill -9 at chosen moments around a send, with a real T3 server on loopback. The words
 * must reach the agent at most once, and when they did not, they must be there again after the next start.
 * See run.sh.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { root, stopAll, T3Server } from "../../core/test/live/rig.ts";
import { wait } from "../../core/test/ui.ts";
import { BUTTON, card, NOWHERE, Person, WORDS } from "../whole/aim.ts";
import { Run } from "../whole/app.ts";

const server = new T3Server("kill");
const app = join(root, "kill-app");
let run: Run;
before(async () => {
  await server.start();
  await server.cli("project", "add", server.project);
  await server.addThread("Target", "words 1 gap 0");
  const code = /token=([A-Z0-9]{12})/.exec(await server.link(server.port, "orchestration:operate"))![1]!;
  run = new Run(app, "pair", new Person().wait(3_000).choose(BUTTON).pair(`127.0.0.1:${server.port}`, code).wait(5_000), { watched: true, act: "all" });
  assert.equal(await run.done, 0, run.output);
});
after(async () => { run?.kill(); await stopAll(); });

const given = (text: string): number => server.agent().filter((l) => l.prompt?.includes(text)).length;
const state = (): string => readFileSync(join(app, "state/live.json"), "utf8");

// Negative: this long before the press, while the words are under review.
for (const [n, delay] of [-250, 0, 10, 20, 35, 60, 100, 200, 500].entries()) test(`killed ${delay} ms after the press: at most once, and never lost`, async () => {
  const words = `kill number ${n} words 1 gap 0`;
  const p = new Person().wait(4_000).choose(card(0)).look(NOWHERE).wait(1_000).look(card(0)).hold("talk", 600).wait(1_200).look(WORDS).wait(300);
  const press = p.at;
  const trace = p.press("select").wait(20_000).trace().replace(`${press} down=select`, `${press} down=select note=pressed`);
  p.trace = () => trace;
  run = new Run(app, `k${n}`, p, { watched: true, act: "all", words });
  if (delay < 0) { await run.heard("the thread", (m) => m.find((x) => x.t === "view")); await wait(4_000); }
  else { await run.reached("pressed"); await wait(delay); }
  run.kill();
  await run.done;
  const left = run.asked().some((m) => m.t === "do");
  await wait(300);
  run = new Run(app, `k${n}-again`, new Person().wait(9_000), { watched: true, act: "all", words: "nobody says this" });
  assert.equal(await run.done, 0, run.output);
  const got = given(words), kept = state().includes(words);
  console.log(`# ${delay} ms: reached the core ${left}, prompts ${got}, kept ${kept}, asked again ${run.asked().some((m) => m.t === "query")}, said ${run.said().flatMap((m) => m.t === "ack" ? [m.state + (m.reason ? `/${m.reason}` : "")] : [])}`);
  assert.ok(got <= 1, `${got} times`);
  assert.equal(got === 1 || kept, true, "the words are nowhere");
  assert.equal(got === 1 && kept && /"drafts":\[\{[^\]]*kill number/.test(state()), false, "delivered, and offered again");
  assert.equal(run.asked().filter((m) => m.t === "do").length, 0, "a send without a press");
});
