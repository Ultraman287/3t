/**
 * What goes beside the words, against a real T3 server: a picture with a message, and an agent's browser tab looked at live
 * by a login that may only read and send. The tab needs T3's own headless browser: PREVIEW_BROWSER is a folder that holds
 * its versions, as <server's folder>/tools/chrome-headless-shell/<platform> does. Without it that test is left out.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { Core, Phone, root, stopAll, T3Server, until } from "./rig.ts";

const OPERATE = "orchestration:operate";
const server = new T3Server("pages", undefined, { defaultRuntimeMode: "approval-required" });
const core = new Core("pages-core", "--act", "all");
let env = "";
let id = "";
after(stopAll);

test("a picture goes with a message, once, and T3 gives the same bytes back", async () => {
  await server.start();
  await server.cli("project", "add", server.project);
  const ui = await core.start();
  assert.ok(ui.welcome!.features.includes("pictures"));
  env = (await core.pair(server, await server.link(undefined, OPERATE))).env!;
  await server.addThread("Pages", "words 3 gap 0");
  id = (await ui.until("the row", () => [...(ui.rows.get(env)?.items.values() ?? [])].find((r) => r.title === "Pages" && r.can?.includes("send")), 30_000)).id;
  ui.send({ t: "open", env, thread: id });
  await ui.until("the thread", () => ui.thread(env, id).view?.state === "live", 20_000);

  const picture = join(root, "seen.png");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  writeFileSync(picture, png);
  const press = (n: number, path: string): string => {
    const u = `${core.run}.${n}`;
    ui.send({ t: "do", u, env, thread: id, op: "send", args: { text: `look at this ${n}`, mode: "auto", picture: path } });
    return u;
  };
  const end = (u: string, state: string) => until(`${u} to be ${state}`, () => ui.last("ack", (a) => a.u === u && a.state === state), 25_000);
  const u = press(1, picture);
  press(1, picture);
  await end(u, "delivered");
  const { ref } = await ui.until("the picture's own entry", () => ui.thread(env, id).items.find((i) => i.kind === "image" && i.ref?.startsWith("attachment/"))) as { ref: string };
  ui.send({ t: "fetch", env, ref });
  const file = await ui.until("the picture", () => ui.last("asset", (a) => a.ref === ref && a.state === "ready"), 15_000);
  assert.deepEqual(readFileSync(file.path!), png);

  assert.match((await end(press(2, join(root, "nothing.png")), "refused")).text!, /picture is not there/);
  assert.equal(server.agent().filter((l) => l.prompt?.includes("look at this 2")).length, 0);
});

test("a picture that an agent shows by its path loads, if the link allowed files, and says why if not", async () => {
  await server.addThread("Shown", "frame-show words 3 gap 0");
  const see = async (name: string, ...scopes: string[]) => {
    const own = new Core(name, "--act", "all");
    const ui = await own.start();
    const at = (await own.pair(server, await server.link(undefined, OPERATE, ...scopes))).env!;
    const row = await ui.until("the row", () => [...(ui.rows.get(at)?.items.values() ?? [])].find((r) => r.title === "Shown"), 30_000);
    ui.send({ t: "open", env: at, thread: row.id });
    const { ref } = await ui.until("the picture", () => ui.thread(at, row.id).items.find((i) => i.kind === "image" && i.title === "A dot"), 25_000) as { ref: string };
    ui.send({ t: "fetch", env: at, ref });
    return ui.until("an end", () => ui.last("asset", (a) => a.ref === ref && a.state !== "loading"), 15_000);
  };
  const [with_, without] = await Promise.all([see("files-core", "filesystem:read"), see("nofiles-core")]);
  assert.equal(with_.state, "ready", with_.text);
  assert.equal(with_.mime, "image/png");
  assert.deepEqual([without.state, without.reason], ["failed", "scope"]);
});

test("an agent's browser tab is seen live, and only while it is looked at", { skip: process.env.PREVIEW_BROWSER ? false : "PREVIEW_BROWSER is not set" }, async () => {
  const tools = join(server.home, "t3/tools/chrome-headless-shell");
  mkdirSync(tools, { recursive: true });
  symlinkSync(process.env.PREVIEW_BROWSER!, join(tools, "linux64"));
  const page = createServer((_q, r) => void r.setHeader("content-type", "text/html").end("<title>Counter</title><body style='font:90px sans-serif'><script>setInterval(()=>document.body.textContent=Date.now(),50)</script>"));
  await new Promise<void>((r) => page.listen(0, "127.0.0.1", r));
  after(() => (page.closeAllConnections(), void page.close()));
  const phone = await Phone.connect(server, "orchestration:read", OPERATE, "preview:operate");
  const opened = await phone.ask("preview.open", { threadId: id, url: `http://127.0.0.1:${(page.address() as AddressInfo).port}/`, runtime: "server" });
  assert.ok("ok" in opened, JSON.stringify(opened));
  const { ui } = core;
  const tab = await ui.until("the tab", () => ui.thread(env, id).items.find((i) => i.kind === "browser" && i.ref), 20_000) as { ref: string };
  ui.send({ t: "watch", env, ref: tab.ref, on: true });
  await ui.until("some pictures", () => ui.of("frame").filter((f) => f.state === "ready").length > 8 || ui.last("frame", (f) => f.state === "failed"), 60_000);
  const last = ui.last("frame")!;
  assert.equal(last.state, "ready", last.text);
  assert.ok(statSync(last.path!).size > 1_000);
  if (process.env.KEEP) writeFileSync(process.env.KEEP, readFileSync(last.path!));
  ui.send({ t: "watch", env, ref: tab.ref, on: false });
  await new Promise((r) => setTimeout(r, 500));
  const count = ui.of("frame").length;
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(ui.of("frame").length, count);
});
