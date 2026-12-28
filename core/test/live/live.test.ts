import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Core, Front, stopAll, T3Server } from "./rig.ts";

const one = new T3Server("one");
const two = new T3Server("two");
const core = new Core("core");
let env = "";

before(async () => {
  await Promise.all([one.start(), two.start()]);
  await Promise.all([one.cli("project", "add", one.project), two.cli("project", "add", two.project)]);
});
after(stopAll);

const online = (id: string) => core.ui.until("the machine to be online", () => core.ui.envs.get(id)?.phase === "online" && core.ui.rows.get(id)?.sync === "live", 20_000);

test("pairing asks for reading only and stores the login for this user alone", async () => {
  const ui = await core.start();
  assert.deepEqual(ui.of("envs")[0]!.items, []);
  const end = await core.pair(one);
  assert.equal(end.step, "done", end.reason);
  assert.equal(end.insecure, true);
  env = end.env!;
  await online(env);
  await ui.until("the scopes", () => ui.envs.get(env)?.scopes);
  assert.deepEqual(ui.envs.get(env)!.scopes, ["orchestration:read"]);
  for (const name of ["catalog.json", "key.json"]) assert.equal(statSync(join(core.dir, name)).mode & 0o777, 0o600, name);
  assert.equal(statSync(core.dir).mode & 0o777, 0o700);
  assert.match(readFileSync(join(core.dir, "catalog.json"), "utf8"), /Dpop/);
});

test("a thread shows up, streams, and its last words reach the card", async () => {
  const { ui } = core;
  await one.addThread("Streaming", "words 60 gap 25");
  const row = await ui.until("the row", () => [...(ui.rows.get(env)?.items.values() ?? [])].find((r) => r.title === "Streaming"), 15_000);
  ui.send({ t: "open", env, thread: row.id });
  const open = ui.thread(env, row.id);
  await ui.until("the thread to be live", () => open.view?.state === "live", 15_000);
  await ui.until("text to grow", () => ui.of("append").length > 0, 15_000);
  const answer = await ui.until("the answer", () => open.items.find((i) => i.kind === "agent" && i.streaming !== true && i.state === "done"), 20_000);
  assert.match(answer.text!, /^the index stalls[^]*🚀/);
  assert.equal(open.items[0]!.kind, "user");
  await ui.until("the preview", () => ui.row(env, row.id)?.preview, 15_000);
  assert.match(ui.row(env, row.id)!.preview!, /^the index stalls/);
  ui.send({ t: "close", env, thread: row.id });
});

test("a tool's picture becomes a private file", async () => {
  const { ui } = core;
  await one.addThread("Picture", "frame-tool words 3 gap 5");
  const row = await ui.until("the row", () => [...ui.rows.get(env)!.items.values()].find((r) => r.title === "Picture"), 15_000);
  ui.send({ t: "open", env, thread: row.id });
  // T3 leaves out the result until somebody asks for it.
  const tool = await ui.until("the tool", () => ui.thread(env, row.id).items.find((i) => i.kind === "tool" && i.title === "Look at the page" && i.state === "done"), 15_000);
  ui.send({ t: "detail", env, thread: row.id, item: tool.id });
  assert.equal((await ui.until("its result", () => ui.last("detail_is"))).ok, true);
  const image = await ui.until("the picture", () => ui.thread(env, row.id).items.find((i) => i.kind === "image"), 15_000);
  assert.equal(image.kind, "image");
  ui.send({ t: "fetch", env, ref: (image as { ref: string }).ref });
  const asset = await ui.until("the file", () => { const a = ui.assets.get(`${env} ${(image as { ref: string }).ref}`); return a?.state !== "loading" && a; }, 15_000);
  assert.deepEqual([asset.state, asset.mime, asset.width, asset.height], ["ready", "image/png", 1, 1]);
  assert.equal(statSync(asset.path!).mode & 0o777, 0o600);
});

test("a second server is independent of the first, and a used link is refused", async () => {
  const { ui } = core;
  const link = await two.link(undefined, "filesystem:read");
  const end = await core.pair(two, link);
  assert.equal(end.step, "done", end.reason);
  await online(end.env!);
  assert.equal(ui.envs.size, 2);
  assert.equal((await core.pair(two, link)).reason, "already_paired");
  // One question a machine, and one list of both.
  await two.addThread("Elsewhere", "words 12 gap 5");
  await ui.until("its row", () => [...(ui.rows.get(end.env!)?.items.values() ?? [])].some((r) => r.title === "Elsewhere" && r.status === "ready"), 15_000);
  ui.send({ t: "find", u: "find-1", text: "index stalls" });
  const found = await ui.until("what was found", () => { const f = ui.last("found"); return f?.waiting === 0 && f; }, 15_000);
  assert.equal(found.missed, undefined);
  assert.deepEqual(new Set(found.items.filter((f) => f.from !== "title").map((f) => f.env)), new Set([env, end.env!]));
  assert.match(found.items[0]!.snippet!, /index stalls/);
  await one.stop();
  await ui.until("the first to be missed", () => ui.envs.get(env)?.phase === "reconnecting" && ui.rows.get(env)?.sync === "cached", 20_000);
  assert.equal(ui.envs.get(end.env!)!.phase, "online");
  assert.ok(ui.rows.get(env)!.items.size >= 2, "cached rows stay");
  await one.start();
  ui.send({ t: "retry", env });
  await online(env);
});

test("a core started again shows cached rows while the server is away, and connects without pairing", async () => {
  const before = [...core.ui.rows.get(env)!.items.values()].map((r) => r.title).sort();
  await new Promise((r) => setTimeout(r, 1_500));
  await one.stop();
  assert.equal(await core.stop(), 0);
  assert.deepEqual(readdirSync(join(core.dir, "files")), [], "fetched files are deleted");
  const ui = await core.start();
  await ui.until("cached rows", () => ui.rows.get(env)?.sync === "cached" && ui.rows.get(env)!.items.size > 0, 15_000);
  assert.deepEqual([...ui.rows.get(env)!.items.values()].map((r) => r.title).sort(), before);
  await one.start();
  ui.send({ t: "wake", why: "network" });
  await online(env);
});

test("a revoked login blocks the machine, and pairing again repairs it", async () => {
  const { ui } = core;
  await one.revokeAll();
  const blocked = await ui.until("the block", () => { const e = ui.envs.get(env); return e?.phase === "blocked" && e; }, 25_000);
  assert.deepEqual([blocked.reason, blocked.fix], ["revoked", "pair"]);
  const end = await core.pair(one);
  assert.equal(end.step, "done", end.reason);
  await online(env);
});

test("forgetting removes the login and the cache", async () => {
  const { ui } = core;
  ui.send({ t: "forget", u: "f1", env });
  await ui.until("the answer", () => ui.last("ack", (a) => a.u === "f1"));
  assert.equal(ui.last("ack")!.state, "recorded");
  assert.ok(!ui.envs.has(env));
  assert.ok(!readFileSync(join(core.dir, "catalog.json"), "utf8").includes(env));
  assert.equal(readdirSync(join(core.dir, "cache")).length, 1);
});

test("a server that is too old or too new is refused before the link is spent", async () => {
  const front = new Front(one);
  await front.start();
  const link = await one.link(front.port);
  for (const [version, reason] of [[1, "server_too_old"], [99, "server_too_new"]] as const) {
    front.rewrite = (path, body) => (path === "/.well-known/t3/environment" ? JSON.stringify({ ...JSON.parse(body), orchestrationProtocolVersion: version }) : body);
    const end = await core.pair(one, link);
    assert.deepEqual([end.step, end.reason], ["failed", reason]);
  }
  assert.ok(front.asked.every((path) => path === "/.well-known/t3/environment"));
  front.rewrite = (_path, body) => body;
  assert.equal((await core.pair(one, link)).step, "done", "the same link still works");
});

test("an expired login is told apart from a revoked one", async () => {
  const front = new Front(two);
  const other = new Core("other");
  await front.start();
  const ui = await other.start();
  const { env: id } = await other.pair(two, await two.link(front.port));
  await ui.until("the machine", () => ui.envs.get(id!)?.phase === "online", 20_000);
  front.rewrite = (_path, body) => body.replaceAll("session_revoked", "session_expired");
  await two.revokeAll();
  const blocked = await ui.until("the block", () => { const e = ui.envs.get(id!); return e?.phase === "blocked" && e; }, 25_000);
  assert.deepEqual([blocked.reason, blocked.fix], ["expired", "pair"]);
  await other.stop();
});

test("bad links and a cancelled pairing leave nothing behind", async () => {
  const { ui } = core;
  const before = readFileSync(join(core.dir, "catalog.json"), "utf8");
  assert.equal((await core.pair(one, "not a link")).reason, "bad_link");
  assert.equal((await core.pair(one, "http://127.0.0.1:9/pair#token=ABCDEF")).reason, "unreachable");
  const silent = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => silent.once("listening", r));
  ui.send({ t: "pair", u: "c", url: `http://127.0.0.1:${(silent.address() as { port: number }).port}/pair#token=ABCDEF` });
  await ui.until("it to wait", () => ui.last("pairing", (p) => p.u === "c" && p.step === "reaching"));
  ui.send({ t: "pair", u: "d", url: "http://127.0.0.1:9/pair#token=ABCDEF" });
  await ui.until("the second to be turned away", () => ui.last("pairing", (p) => p.u === "d")?.reason === "busy");
  ui.send({ t: "pair_cancel", u: "c" });
  await ui.until("the end", () => ui.last("pairing", (p) => p.u === "c")?.reason === "cancelled");
  silent.close();
  assert.equal(readFileSync(join(core.dir, "catalog.json"), "utf8"), before);
});

test("nothing of a thread, a link or a login is in the log", () => {
  assert.doesNotMatch(core.log, /index stalls|Streaming|Asking|token=|127\.0\.0\.1|words \d/);
  const catalog = JSON.parse(readFileSync(join(core.dir, "catalog.json"), "utf8"));
  for (const { credential } of catalog.credentials) assert.ok(!core.log.includes(credential.accessToken ?? credential.token));
});
