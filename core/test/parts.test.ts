import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { AssetFiles } from "../src/assets.ts";
import type { Asset } from "../src/backend.ts";
import { writePrivate } from "../src/files.ts";
import { kindOf } from "../src/image.ts";
import { nameOf } from "../src/log.ts";
import { Previews, summarise } from "../src/preview.ts";
import { keepEnd, keepStart, shortId } from "../src/text.ts";
import { until, wait } from "./ui.ts";

const posix = process.platform !== "win32";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const open: (() => void)[] = [];
afterEach(() => {
  for (const f of open.splice(0).reverse()) f();
});
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "3t-"));
  open.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("cuts keep whole characters and count what is missing", () => {
  const s = "a\u00e9\u{1F680}z";
  for (let max = 0; max <= 8; max++) {
    const { text, cut } = keepEnd(s, max);
    assert.ok(text.isWellFormed() && !text.includes("\uFFFD") && Buffer.byteLength(text) <= max);
    assert.equal(cut + Buffer.byteLength(text), Buffer.byteLength(s));
  }
  assert.equal(keepStart("\u{1F680}".repeat(100), 20), `${"\u{1F680}".repeat(4)}\u2026`);
  assert.equal(shortId("short"), "short");
  assert.ok(Buffer.byteLength(shortId("\u{1F680}".repeat(200))) <= 256);
});

test("last words are plain and short", () => {
  assert.equal(summarise("## Done\n\nI **fixed** the `index` in [db.ts](a/b.ts). Tests pass. More follows."), "Done I fixed the index in db.ts. Tests pass.");
  const s = summarise("\u{1F680}".repeat(400));
  assert.ok(Buffer.byteLength(s) <= 480 && s.isWellFormed());
});

test("last words are read again only for what is new, two at a time", async () => {
  const read: string[] = [];
  let busy = 0;
  let most = 0;
  let changed = 0;
  const p = new Previews(async (key) => {
    read.push(key);
    most = Math.max(most, ++busy);
    await wait(5);
    busy--;
    if (key === "bad") throw new Error();
    return `words of ${key}`;
  }, () => changed++);
  const list = (version: string, working = false) => ["a", "b", "c", "bad"].map((key) => ({ key, version, working }));
  for (let i = 0; i < 6; i++) p.look(list("1"), 1_000), await wait(15);
  assert.deepEqual(read.sort(), ["a", "b", "bad", "c"]);
  assert.deepEqual([most, changed, p.get("a"), p.get("bad")], [2, 3, "words of a", undefined]);
  p.look(list("2", true), 2_000);
  await wait(15);
  assert.equal(read.length, 4, "a working thread changes all the time");
  p.look(list("2"), 2_000);
  assert.equal(read.length, 6);
  await wait(15);
  p.look(list("3").map((l) => ({ ...l, away: l.key === "a" })), 100_000);
  assert.deepEqual([read.slice(6).includes("a"), p.get("a")], [false, "words of a"], "a machine that is away keeps its words");
});

test("names of errors say nothing about their content", () => {
  assert.equal(nameOf(new TypeError("token=abc")), "TypeError");
  assert.equal(nameOf({ _tag: "ConnectionBlockedError", reason: "authentication", detail: "http://x" }), "ConnectionBlockedError authentication");
  assert.equal(nameOf({ _tag: "x y://z" }), "unknown error");
});

test("private files are replaced whole and are for this user only", () => {
  const path = join(folder(), "sub/login.json");
  writePrivate(path, "one");
  writePrivate(path, "two");
  assert.equal(readFileSync(path, "utf8"), "two");
  assert.deepEqual(readdirSync(dirname(path)), ["login.json"]);
  if (posix) assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("a file is what its bytes say", () => {
  assert.deepEqual(kindOf(PNG, false), { mime: "image/png", extension: "png", width: 1, height: 1 });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 20, 0, 30, 1, 1, 0x11, 0]);
  assert.deepEqual(kindOf(jpeg, false), { mime: "image/jpeg", extension: "jpg", width: 30, height: 20 });
  assert.equal(kindOf(Buffer.from("<svg onload=x>"), false), null);
  assert.equal(kindOf(Buffer.from("<p>"), true)!.mime, "text/html");
});

async function serve(answer: RequestListener): Promise<string> {
  const server = createServer(answer).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  open.push(() => (server.close(), server.closeAllConnections()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

function files(limits: ConstructorParameters<typeof AssetFiles>[3] = {}) {
  const told: Asset[] = [];
  const dir = folder();
  mkdirSync(join(dir, "left-over"));
  writeFileSync(join(dir, "left-over/old.png"), "x");
  const f = new AssetFiles(dir, (a) => told.push(a), () => {}, limits);
  open.push(() => f.close());
  const get = async (url: string, page = false, ref = "r"): Promise<Asset> => {
    const from = told.length;
    f.fetch("m", ref, async () => ({ url, page }));
    return until("the file", () => told.slice(from).find((a) => a.state !== "loading"));
  };
  return { f, told, dir, get };
}

test("a picture becomes a private file, and an older one goes after a while", async () => {
  const base = await serve((_req, res) => res.end(PNG));
  const { get, dir, f } = files({ graceMs: 40 });
  assert.equal(readdirSync(dir).length, 1, "what an earlier core left is deleted");
  const first = await get(base);
  assert.deepEqual([first.state, first.mime, first.bytes, first.width], ["ready", "image/png", PNG.length, 1]);
  if (posix) assert.equal(statSync(first.path!).mode & 0o777, 0o600);
  const second = await get(base);
  assert.notEqual(second.path, first.path);
  assert.ok(statSync(first.path!));
  await until("the older file to go", () => !readdirSync(dirname(first.path!)).some((n) => first.path!.endsWith(n)));
  f.forget("m");
  await until("all to go", () => readdirSync(dirname(first.path!)).length === 0);
  f.close();
  assert.deepEqual(readdirSync(dir), []);
});

test("redirects stay with the same server, and sizes are counted", async () => {
  let stolen = false;
  const other = await serve((_req, res) => ((stolen = true), res.end(PNG)));
  const base = await serve((req, res) => {
    if (req.url === "/away") res.writeHead(302, { location: `${other}/x` }).end();
    else if (req.url === "/near") res.writeHead(302, { location: "/png" }).end();
    else if (req.url === "/round") res.writeHead(302, { location: "/round" }).end();
    else if (req.url === "/big") for (let i = 0; i < 50; i++) i === 49 ? res.end(PNG) : res.write(Buffer.alloc(1_000));
    else if (req.url === "/gone") res.writeHead(404).end();
    else if (req.url === "/closed") res.writeHead(403).end();
    else res.end(req.url === "/text" ? "hello" : PNG);
  });
  const { get } = files({ image: 20_000 });
  const reason = async (path: string) => (await get(base + path)).reason;
  assert.equal(await reason("/away"), "other");
  assert.equal(stolen, false);
  assert.equal((await get(`${base}/near`)).state, "ready");
  assert.deepEqual([await reason("/round"), await reason("/big"), await reason("/gone"), await reason("/closed"), await reason("/text")], ["other", "too_large", "gone", "scope", "other"]);
  assert.equal((await get("http://127.0.0.1:9/")).reason, "offline");
});

test("the total is bounded, and the oldest files go first", async () => {
  const base = await serve((_req, res) => res.end(PNG));
  const { get } = files({ total: PNG.length * 2 });
  const first = await get(base, false, "1");
  await get(base, false, "2");
  await get(base, false, "3");
  await until("the oldest to go", () => readdirSync(dirname(first.path!)).length === 2);
});
