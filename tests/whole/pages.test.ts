/** A page that an agent publishes with T3's own html_render, from a real server to a panel of the real app. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { root, stopAll, T3Server } from "../../core/test/live/rig.ts";
import { BUTTON, card, NOWHERE, Person } from "./aim.ts";
import { Run } from "./app.ts";

const server = new T3Server("one");
const app = join(root, "app");
let thread = "";

before(async () => {
  await server.start();
  await server.cli("project", "add", server.project);
  thread = (await server.addThread("Show the numbers", "frame-page frame-tool words 12 gap 5")).trim();
});
after(stopAll);

test("a page arrives as a file and opens in the reader's place", async () => {
  const code = /token=([A-Z0-9]{12})/.exec(await server.link())![1]!;
  const pair = new Run(app, "p1-pair", new Person().wait(3_000).choose(BUTTON).pair(`127.0.0.1:${server.port}`, code).wait(5_000));
  assert.equal(await pair.done, 0, pair.output);

  const person = new Person().wait(4_000).choose(card(0)).look(NOWHERE).wait(2_500).picture("card");
  person.choose(PAGE_CARD).wait(6_000).picture("page").choose(ADD_ONE).wait(400).picture("pressed").press("back").wait(300).picture("closed");
  const run = new Run(app, "p2-page", person);
  const page = await run.heard("the page", (l) => l.flatMap((m) => (m.t === "items" && m.thread === thread ? m.items : [])).find((i) => i.kind === "visual"));
  assert.ok(page.kind === "visual" && page.title === "Latency by day", JSON.stringify(page));
  const file = await run.heard("its file", (l) => l.find((m) => m.t === "asset" && m.ref === page.ref && m.state !== "loading"));
  assert.ok(file.t === "asset" && file.state === "ready" && file.mime === "text/html", JSON.stringify(file));
  assert.match(readFileSync(file.path!, "utf8"), /Where the numbers come from/);
  assert.equal(statSync(file.path!).mode & 0o077, 0);
  assert.equal(await run.done, 0, run.output);
  assert.ok(!existsSync(file.path!), "the page stays on the disk");
  console.log(`# ${run.report()}`);
});

/** Where the card and the page's button are, for a thread with nothing else in it. */
const PAGE_CARD = "0,5";
const ADD_ONE = "-14,7";
