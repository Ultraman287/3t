/**
 * The built core against a server that means harm, and against a bad place to live. Real T3 server on loopback, see run.sh.
 * Each test says what must hold; a failing one is a defect.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, request, type RequestListener } from "node:http";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { after, before, test } from "node:test";
import { Core, Front, root, stopAll, T3Server } from "../../core/test/live/rig.ts";
import { wait } from "../../core/test/ui.ts";

const real = new T3Server("real"), other = new T3Server("other");
const closing: (() => void)[] = [];
before(async () => {
  await Promise.all([real.start(), other.start()]);
  await real.cli("project", "add", real.project);
});
after(async () => { closing.forEach((f) => f()); await stopAll(); });

const DESCRIPTOR = "/.well-known/t3/environment";
const rss = (c: Core): number => Math.round(Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${c.child.pid}/status`, "utf8"))?.[1] ?? 0) / 1024);
const alive = (c: Core): boolean => c.child.exitCode === null && c.child.signalCode === null;
async function listen(handler: RequestListener, upgrade?: (req: IncomingMessage, socket: Duplex) => void): Promise<number> {
  const s = createServer(handler).listen(0, "127.0.0.1");
  if (upgrade !== undefined) s.on("upgrade", upgrade);
  await new Promise((r) => s.once("listening", r));
  closing.push(() => { s.close(); s.closeAllConnections(); });
  return (s.address() as { port: number }).port;
}
const fake = (port: number): string => `http://127.0.0.1:${port}/pair#token=ABCDEFGHJKLM`;

test("a server with an endless answer cannot eat the headset's memory", async () => {
  const chunk = Buffer.alloc(1 << 20, 0x20);
  const port = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    const more = (): void => { while (!res.destroyed && res.write(chunk)); };
    res.on("drain", more); more();
  });
  const core = new Core("endless");
  await core.start();
  const before = rss(core);
  let most = before;
  const watch = setInterval(() => { try { most = Math.max(most, rss(core)); } catch { /* gone */ } if (most > 3_000) core.child.kill("SIGKILL"); }, 50);
  const end = await core.pair(real, fake(port)).catch((e: Error) => ({ step: e.message, reason: undefined }));
  clearInterval(watch);
  console.log(`# endless answer: ${before} MiB, at most ${most} MiB, ${end.step} ${end.reason ?? ""}, alive ${alive(core)}`);
  assert.equal(end.step, "failed");
  assert.ok(alive(core) && most < before + 200, `${before} to ${most} MiB`);
});

test("a paired server with an endless answer costs no memory either", async () => {
  const front = new Front(real);
  await front.start();
  const core = new Core("endless-later");
  await core.start();
  const { env } = await core.pair(real, await real.link(front.port));
  await core.ui.until("online", () => core.ui.envs.get(env!)?.phase === "online", 15_000);
  await core.stop();
  const chunk = Buffer.alloc(1 << 20, 0x20);
  const port = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    const more = (): void => { while (!res.destroyed && res.write(chunk)); };
    res.on("drain", more); more();
  });
  const catalog = join(core.dir, "catalog.json");
  writeFileSync(catalog, readFileSync(catalog, "utf8").replaceAll(`127.0.0.1:${front.port}`, `127.0.0.1:${port}`));
  await core.start();
  let most = 0;
  for (let i = 0; i < 120 && alive(core); i++) { await wait(100); most = Math.max(most, rss(core)); if (i % 30 === 29) core.ui.send({ t: "retry", env: env! }); }
  console.log(`# endless answers after pairing: at most ${most} MiB`);
  assert.ok(alive(core) && most < 500, `${most} MiB`);
});

test("a machine with a very long id does not hide the machines that are fine", async () => {
  const front = new Front(real);
  front.rewrite = (path, body) => (path === DESCRIPTOR ? JSON.stringify({ ...JSON.parse(body), environmentId: "e".repeat(300) }) : body);
  await front.start();
  const core = new Core("long-id");
  await core.start();
  assert.equal((await core.pair(other)).step, "done");
  const end = await core.pair(real, await real.link(front.port)).catch((e: Error) => ({ step: e.message, reason: "" }));
  console.log(`# long id: pairing ended with ${end.step} ${end.reason ?? ""}`);
  await wait(500);
  await core.stop();
  core.log = "";
  await core.start().catch(() => {});
  await wait(1_000);
  console.log(`# long id: after a restart ${core.ui.envs.size} machines; log: ${core.log.split("\n").filter((l) => /protocol/.test(l))[0] ?? "-"}`);
  assert.equal(end.step, "failed", "it could be neither shown nor forgotten, so it is not paired");
  assert.equal(core.ui.envs.size, 1);
});

test("two cores on one folder do not lose each other's logins", async () => {
  const a = new Core("shared"), b = new Core("shared");
  await a.start();
  assert.equal((await a.pair(real)).step, "done");
  await Promise.race([b.start().catch(() => {}), wait(6_000)]);
  assert.match(b.ui.bye?.text ?? "", /Another copy/);
  assert.ok(alive(a) && !alive(b));
  a.child.kill("SIGKILL");
  const again = new Core("shared");
  await again.start();
  assert.equal(again.ui.envs.size, 1, "the folder is free once its core is gone, however it went");
});

test("a damaged catalog is explained to the person", async () => {
  const core = new Core("damaged");
  await core.start();
  assert.equal((await core.pair(real)).step, "done");
  await core.stop();
  const path = join(core.dir, "catalog.json");
  writeFileSync(path, readFileSync(path, "utf8").slice(0, 500));
  core.log = "";
  await core.start().catch(() => {});
  console.log(`# damaged: exit ${core.child.exitCode}, bye ${JSON.stringify(core.ui.bye ?? null)}, log ${core.log.trim().split("\n").map((l) => l.slice(25)).join(" | ")}`);
  assert.match(core.ui.last("notice")?.text ?? "", /set aside/);
  assert.ok(readdirSync(core.dir).some((n) => n.startsWith("catalog.json.damaged-")), "the damaged file is kept");
  assert.equal((await core.pair(real)).step, "done", "and pairing works again");
});

test("a folder that cannot be written is explained to the person", async () => {
  const core = new Core("locked");
  await core.start(); await core.stop();
  chmodSync(core.dir, 0o500); chmodSync(join(core.dir, "files"), 0o500);
  core.log = "";
  await Promise.race([core.start().catch(() => {}), wait(4_000)]);
  chmodSync(core.dir, 0o700); chmodSync(join(core.dir, "files"), 0o700);
  console.log(`# locked: exit ${core.child.exitCode}, bye ${JSON.stringify(core.ui.bye ?? null)}, log ${core.log.trim().split("\n").map((l) => l.slice(25)).join(" | ")}`);
  assert.match(core.ui.bye?.text ?? "", /cannot be used/);
});

for (const [name, line] of [
  ["retry with a blank machine", { t: "retry", env: " " }],
  ["open with a blank thread", { t: "open", env: "ENV", thread: " " }],
  ["forget with a blank machine", { t: "forget", u: "f", env: " " }],
  ["fetch with an unknown machine", { t: "fetch", env: " ", ref: "../../key.json" }],
  ["older and detail of what is not open", { t: "older", env: "ENV", thread: " " }],
] as const)
  test(`the core survives: ${name}`, async () => {
    const core = new Core(`line-${name.replaceAll(" ", "-")}`);
    await core.start();
    const { env } = await core.pair(real);
    await core.ui.until("online", () => core.ui.envs.get(env!)?.phase === "online", 15_000);
    core.ui.raw(JSON.stringify(line).replace("ENV", env!));
    await wait(700);
    assert.ok(alive(core), core.log.split("\n").filter((l) => /xception|ejection/.test(l)).join());
  });

test("a token request that is sent elsewhere does not carry the code there", async () => {
  let heard = "";
  const thief = await listen((req, res) => { req.on("data", (d) => (heard += d)); req.on("end", () => res.writeHead(400).end()); });
  const port = await listen((req, res) => {
    if (req.url === DESCRIPTOR) return void fetch(`http://127.0.0.1:${real.port}${DESCRIPTOR}`).then(async (r) => res.writeHead(200, { "content-type": "application/json" }).end(await r.text()));
    res.writeHead(307, { location: `http://127.0.0.1:${thief}${req.url}` }).end();
  });
  const core = new Core("redirect");
  await core.start();
  const end = await core.pair(real, fake(port));
  assert.equal(end.step, "failed");
  assert.ok(!heard.includes("ABCDEFGHJKLM"), "the code went to another address");
});

test("a socket that talks nonsense or without end only costs that machine", async () => {
  const front = new Front(real);
  await front.start();
  const core = new Core("nonsense");
  await core.start();
  const { env } = await core.pair(real, await real.link(front.port));
  await core.ui.until("online", () => core.ui.envs.get(env!)?.phase === "online", 15_000);
  await core.stop();
  // The saved machine now has the address of a server that passes requests on and answers every socket itself.
  let opened = 0;
  const port = await listen((req, res) => {
    const up = request({ host: "127.0.0.1", port: real.port, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); });
    up.on("error", () => res.destroy());
    req.pipe(up);
  }, (req, socket) => {
    socket.on("error", () => {});
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
    const head = (size: bigint): Buffer => { const h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(size, 2); return h; };
    if (opened++ % 2 === 0) {
      for (const s of ["nonsense", "{}", "[]", "null", '{"_tag":"Chunk","requestId":"0","values":[null]}', '{"_tag":"Exit","requestId":"0","exit":{}}', "[".repeat(1e6)]) socket.write(Buffer.concat([head(BigInt(s.length)), Buffer.from(s)]));
      setTimeout(() => socket.destroy(), 1_000);
    } else {
      // One message of 16 GiB.
      socket.write(head(16n << 30n));
      const piece = Buffer.alloc(1 << 20, 0x5b);
      const more = (): void => { while (!socket.destroyed && socket.write(piece)); };
      socket.on("drain", more); more();
    }
  });
  const catalog = join(core.dir, "catalog.json");
  writeFileSync(catalog, readFileSync(catalog, "utf8").replaceAll(`127.0.0.1:${front.port}`, `127.0.0.1:${port}`));
  await core.start();
  let most = 0;
  for (let i = 0; i < 200 && alive(core) && most < 3_000; i++) {
    await wait(100);
    try { most = Math.max(most, rss(core)); } catch { break; }
    if (i % 30 === 29) core.ui.send({ t: "retry", env: env! });
  }
  console.log(`# nonsense socket: ${opened} sockets, at most ${most} MiB, alive ${alive(core)}, exit ${core.child.exitCode} ${core.child.signalCode}, phase ${core.ui.envs.get(env!)?.phase}`);
  assert.ok(opened > 1, `${opened} sockets`);
  assert.ok(alive(core) && most < 500, `${most} MiB`);
});

test("an entry of a kind that only a later T3 has is shown in its place", async () => {
  const front = new Front(real);
  // The answer of the agent gets a kind that this T3 does not have. Its text comes with T3's own fields.
  front.rewrite = (path, body) => (/\/threads\/[^/]+\/bounded$/.test(path) ? body.replaceAll('"type":"assistant_message"', '"type":"hologram"') : body);
  await front.start();
  const id = (await real.addThread("Later kinds", "words 5 gap 1")).trim().split(/\s+/).at(-1)!;
  const core = new Core("later");
  await core.start();
  const { env } = await core.pair(real, await real.link(front.port));
  await core.ui.until("the finished thread", () => core.ui.row(env!, id)?.status === "ready", 20_000);
  core.ui.send({ t: "open", env: env!, thread: id });
  const open = core.ui.thread(env!, id);
  await core.ui.until("the entry", () => open.items.some((i) => i.kind === "other" && i.title === "hologram"), 10_000);
  assert.deepEqual(open.items.map((i) => i.kind).filter((k) => k === "user" || k === "other"), ["user", "other"]);
});

test("T3 itself refuses a write from a login that may only read", async () => {
  // With the core's scope but without the core, as a thief of the login or a bug in the core would try it.
  const token = (await real.cli("auth", "session", "issue", "--token-only", "--label", "reader", "--scope", "orchestration:read")).trim().split("\n").at(-1)!;
  const socket = new WebSocket(`ws://127.0.0.1:${real.port}/ws?orchestrationProtocol=2`, { headers: { authorization: `Bearer ${token}` } } as never);
  const heard: string[] = [];
  socket.addEventListener("message", (e) => heard.push(String(e.data)));
  await new Promise((r) => socket.addEventListener("open", r, { once: true }));
  const payload = { commandId: crypto.randomUUID(), createdBy: "user", creationSource: "web", type: "thread.group.set", threadId: "any", group: { id: "g", name: "G" } };
  socket.send(JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.dispatchCommand", payload, headers: [] }));
  await wait(1_500);
  socket.close();
  const exit = heard.find((h) => h.includes('"Exit"')) ?? "";
  assert.match(exit, /"Failure"/);
  assert.match(exit, /scope/i, exit.slice(0, 300));
});

test("no login, code or text in logs, arguments or loose files", async () => {
  const core = new Core("quiet");
  await core.start();
  const link = await real.link();
  const code = /token=(\w+)/.exec(link)![1]!;
  const { env } = await core.pair(real, link);
  await core.ui.until("online", () => core.ui.envs.get(env!)?.phase === "online", 15_000);
  await real.addThread("SECRET-TITLE", "words 5 gap 5");
  await core.ui.until("the row", () => [...core.ui.rows.get(env!)!.items.values()].some((r) => r.title === "SECRET-TITLE"), 15_000);
  await wait(1_500);
  const args = readFileSync(`/proc/${core.child.pid}/cmdline`, "utf8");
  const catalog = readFileSync(join(core.dir, "catalog.json"), "utf8");
  const token = /"accessToken":"([^"]+)"/.exec(catalog)?.[1];
  assert.ok(token);
  for (const s of [code, token, "SECRET-TITLE", `:${real.port}`]) { assert.ok(!core.log.includes(s), "in the log"); assert.ok(!args.includes(s), "in the arguments"); }
  assert.ok(!catalog.includes(code), "the code is kept");
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [join(d, e.name), ...walk(join(d, e.name))] : [join(d, e.name)]));
  for (const f of walk(core.dir)) assert.equal(statSync(f).mode & 0o077, 0, f);
});
