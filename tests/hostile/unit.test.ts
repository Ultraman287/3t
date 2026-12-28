/**
 * Hostile input to single parts of the core. No network, no T3. Each test says what must hold; a failing one is a defect.
 *   node --test tests/hostile/unit.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { after, test } from "node:test";
import { AssetFiles } from "../../core/src/assets.ts";
import type { Asset } from "../../core/src/backend.ts";
import { Previews } from "../../core/src/preview.ts";
import { LIMITS } from "../../core/src/protocol.ts";
import { Server } from "../../core/src/server.ts";
import { agent, FakeBackend, machine, row } from "../../core/test/fake-backend.ts";
import { Ui, until, wait } from "../../core/test/ui.ts";

const dir = mkdtempSync(join(tmpdir(), "3t-hostile-"));
const stops: (() => void)[] = [() => rmSync(dir, { recursive: true, force: true })];
after(() => stops.reverse().forEach((f) => f()));

function rig(hello?: object | null) {
  const backend = new FakeBackend();
  const logs: string[] = [];
  const server = new Server(backend, (l) => logs.push(l));
  const up = new PassThrough(), down = new PassThrough();
  server.serve(Duplex.from({ readable: up, writable: down }));
  const ui = new Ui(Duplex.from({ readable: down, writable: up }), hello);
  stops.push(() => server.stop("stopping"));
  return { backend, ui, logs };
}

test("a disk that fills up during a write leaves the old login, not half of the new one", { skip: process.platform === "win32" }, () => {
  const path = join(dir, "catalog.json");
  const files = join(import.meta.dirname, "../../core/src/files.ts");
  const save = (n: number) => `import{writePrivate}from${JSON.stringify(files)};writePrivate(${JSON.stringify(path)},"x".repeat(${n}))`;
  execFileSync(process.execPath, ["--input-type=module", "-e", save(3_000)]);
  // A file size limit gives the same short write as the last free block of a disk.
  const r = spawnSync("bash", ["-c", 'ulimit -f 4; exec "$0" --input-type=module -e "$1"', process.execPath, save(9_000)], { encoding: "utf8" });
  const left = readFileSync(path).length;
  assert.ok(left === 3_000 || left === 9_000, `the file has ${left} bytes, and the writer ended with ${r.status}`);
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith("catalog.json.")), []);
});

test("one machine with an id beyond the limit does not hide the others", async () => {
  const { backend, ui, logs } = rig();
  backend.machines = [machine("good"), { ...machine("bad"), id: "x".repeat(LIMITS.id + 1) }];
  backend.list("good", [row("t")]);
  await wait(300);
  assert.ok(ui.envs.has("good"), `machines shown: ${ui.envs.size}; log: ${logs.join("; ")}`);
});

test("a thread whose id is beyond the limit is shown or at least counted", async () => {
  const { backend, ui } = rig();
  backend.machines = [machine("m")];
  backend.list("m", [row("t"), row("y".repeat(LIMITS.id + 1))]);
  await ui.until("rows", () => ui.rows.get("m")?.complete);
  await wait(100);
  assert.ok(ui.rows.get("m")!.items.size === 2 || ui.of("notice").length > 0, "it vanished without a word");
});

test("a file whose address never comes fails in time", async () => {
  const told: Asset[] = [];
  const files = new AssetFiles(join(dir, "files"), (a) => told.push(a), () => {}, { timeoutMs: 100 });
  stops.push(() => files.close());
  files.fetch("m", "r", () => new Promise(() => {}));
  await wait(400);
  assert.equal(told.at(-1)?.state, "failed");
});

test("last words are read again after the clock was set back", async () => {
  let reads = 0;
  const previews = new Previews(async () => String(++reads), () => {});
  const day = 86_400_000, now = 10 * day;
  previews.look([{ key: "t", version: "1", working: true }], now);
  await until("the first", () => previews.get("t") === "1");
  previews.look([{ key: "t", version: "2", working: true }], now - day);
  previews.look([{ key: "t", version: "3", working: true }], now - day + 60_000);
  await wait(20);
  assert.equal(previews.get("t"), "2", "a working thread keeps its old words until the clock catches up");
});

test("no line of the interface gets a write through, stops the session or is quoted in the log", async () => {
  const { backend, ui, logs } = rig();
  backend.machines = [machine("m")];
  backend.list("m", [row("t")]);
  await ui.until("rows", () => ui.rows.get("m")?.complete);
  const secret = "SECRET-WORDS";
  let n = 0;
  for (const op of ["send", "answer", "stop", "visit", "launch", "group", "__proto__", "constructor", "", null, {}]) ui.raw(JSON.stringify({ t: "do", u: `u${n++}`, env: "m", thread: "t", op, args: { text: secret } }));
  for (const line of [
    "", "null", "[]", "0", '"x"', "{", `{"t":"${secret}"}`, '{"t":"__proto__"}', '{"t":"toString"}', '{"__proto__":{"t":"do"}}', `{"t":"pair","u":"p","url":7,"x":"${secret}"}`,
    `{"t":"open","env":"m"}`, `{"t":"open","env":"none","thread":"none"}`, `{"t":"older","env":"none","thread":"t"}`, `{"t":"detail","env":"m","thread":"t","item":"${"i".repeat(300)}"}`,
    "[".repeat(60_000), `{"t":"ping","n":-1}`, `{"t":"ping","n":1e400}`, `{"t":"hello","v":2,"run":"again"}`, '{"t":"send","u":"q","text":"x"}',
  ]) ui.raw(line);
  ui.send({ t: "ping", n: 77 });
  await ui.until("the last answer", () => ui.last("pong", (p) => p.n === 77));
  await wait(100);
  const acks = ui.of("ack");
  assert.ok(acks.length >= n);
  assert.ok(acks.every((a) => a.state === "refused"), JSON.stringify(acks));
  assert.ok(!logs.join("\n").includes(secret), "text in the log");
});

test("a flood of commands costs no memory", async () => {
  const { ui } = rig();
  await ui.until("welcome", () => ui.welcome);
  global.gc?.();
  const before = process.memoryUsage().rss;
  for (let i = 0; i < 50_000; i++) ui.send({ t: "open", env: "none", thread: `t${i}` });
  ui.send({ t: "ping", n: 5 });
  await ui.until("the end", () => ui.last("pong"), 20_000);
  const grown = Math.round((process.memoryUsage().rss - before) / 2 ** 20);
  assert.ok(grown < 200, `${grown} MiB`);
});

test("a title with control and direction characters stays one line of valid text", async () => {
  const { oneLine } = await import("../../core/src/text.ts");
  const hostile = "ok\u001b]0;owned\u0007\u202Egnp.exe\r\n{\"t\":\"bye\"}\u0000\uD800";
  const { backend, ui } = rig();
  backend.machines = [machine("m")];
  backend.list("m", [{ ...row("t"), title: oneLine(hostile, LIMITS.short) }]);
  backend.set("m", "t", { items: [agent("a", hostile)] });
  await ui.until("the row", () => ui.row("m", "t"));
  assert.equal(ui.bye, undefined);
  assert.doesNotMatch(ui.row("m", "t")!.title, /[\r\n\0]/);
});
