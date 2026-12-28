/** Tailscale inside this app, with stand-ins for its two programs: what is started, what goes through it and what must not. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isTailnetHost, Tailnet, type TailnetState } from "../src/tailnet.ts";

const STAND_IN = join(import.meta.dirname, "stand-in-tailscale.mjs");
const endings: (() => void)[] = [];
after(() => endings.forEach((end) => end()));

function installed(says: object = {}) {
  const dir = mkdtempSync(join(tmpdir(), "t3tail-"));
  mkdirSync(join(dir, "bin"));
  for (const name of ["tailscaled", "tailscale"]) {
    writeFileSync(join(dir, "bin", name), `#!/bin/sh\nexec '${process.execPath}' '${STAND_IN}' ${name} "$@"\n`);
    chmodSync(join(dir, "bin", name), 0o755);
  }
  const say = (o: object): void => writeFileSync(join(dir, "says.json"), JSON.stringify(o));
  say(says);
  endings.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, say };
}
function open(dir: string) {
  const seen: TailnetState[] = [];
  const logged: string[] = [];
  const net = new Tailnet({ dir, name: "frame-test", log: (l: string) => void logged.push(l), changed: (s) => void seen.push(s.state) });
  endings.push(() => net.close());
  return { net, seen, logged };
}
async function until(what: () => boolean, ms = 8_000): Promise<void> {
  for (const end = Date.now() + ms; !what(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error(`not in ${ms} ms: ${what}`);
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; } };
const pidOf = (dir: string): number => Number(readFileSync(join(dir, "pid"), "utf8"));
const text = (dir: string, name: string): string => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
async function listen(server: Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  endings.push(() => (server.closeAllConnections(), void server.close()));
  return (server.address() as AddressInfo).port;
}
const RUNNING = { BackendState: "Running", Self: { DNSName: "frame-test.tail1.ts.net." } };

test("only Tailscale's own addresses count as the tailnet", () => {
  for (const h of ["100.64.0.1", "100.127.255.254", "mac.tail1.ts.net", "MAC.Tail1.TS.net.", "[fd7a:115c:a1e0::1]"]) assert.ok(isTailnetHost(h), h);
  for (const h of ["100.63.0.1", "100.128.0.1", "10.0.0.1", "127.0.0.1", "ts.net", "evilts.net", "mac.ts.net.example", "[fd7b::1]", "100.64.0.1.example"]) assert.ok(!isTailnetHost(h), h);
});

test("not installed: nothing is started and every address goes directly", () => {
  const { net, seen } = open("/nonexistent");
  assert.equal(net.status.state, "missing");
  net.set(true);
  assert.deepEqual(seen, []);
  assert.equal(net.dispatcherFor("100.64.0.1"), undefined);
});

test("start, sign-in address, approval, on, and off", async () => {
  const { dir, say } = installed({ BackendState: "NoState" });
  const { net, seen, logged } = open(dir);
  assert.equal(net.status.state, "off");
  await assert.rejects(net.fetch("http://100.64.0.1:3773/"));
  net.set(true);
  await until(() => text(dir, "ran").includes('"up"'));
  say({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/0123456789abcd" });
  await until(() => net.status.state === "sign_in");
  assert.equal(net.status.url, "https://login.tailscale.com/a/0123456789abcd");
  await assert.rejects(net.fetch("http://100.64.0.1:3773/"), (e: Error) => /sign_in/.test(String(e.cause)));
  say({ BackendState: "NeedsMachineAuth" });
  await until(() => net.status.state === "approve");
  say(RUNNING);
  await until(() => net.status.state === "on");
  assert.deepEqual(net.status, { state: "on", name: "frame-test.tail1.ts.net" });
  assert.deepEqual(seen, ["starting", "sign_in", "approve", "on"]);
  assert.ok(!logged.join().includes("login.tailscale.com"), "the sign-in address is not logged");

  const [daemon, up] = text(dir, "ran").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  assert.ok(daemon!.includes("--tun=userspace-networking"));
  assert.ok(!daemon!.some((a) => /socks5|http-proxy/.test(a)), "no proxy port");
  for (const rule of ["--reset", "--shields-up", "--ssh=false", "--accept-routes=false", "--exit-node=", "--accept-dns=false"]) assert.ok(up!.includes(rule), rule);

  const pid = pidOf(dir);
  net.set(false);
  assert.equal(net.status.state, "off");
  await until(() => !alive(pid));
  // The choice is kept for the next start.
  assert.equal(open(dir).net.status.state, "off");
  net.set(true);
  await until(() => net.status.state === "on");
  net.close();
  const next = open(dir);
  await until(() => next.net.status.state === "on");
});

test("fetch and WebSocket go through it, with their headers; other addresses do not", async () => {
  const server = createServer((req, res) => res.end(`${req.headers.host} ${req.headers.authorization}`));
  server.on("upgrade", (req, socket) => {
    socket.on("error", () => {});
    import("node:crypto").then(({ createHash }) => {
      const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      const said = Buffer.from(String(req.headers.authorization));
      socket.write(`HTTP/1.1 101 x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.write(Buffer.concat([Buffer.from([0x81, said.length]), said]));
    });
  });
  const port = await listen(server);
  const { dir } = installed(RUNNING);
  const { net } = open(dir);
  net.set(true);
  await until(() => net.status.state === "on");
  const answer = await net.fetch(`http://100.64.0.9:${port}/x`, { headers: { authorization: "Bearer a" } });
  assert.equal(await answer.text(), `100.64.0.9:${port} Bearer a`);
  assert.equal(text(dir, "dialled"), `100.64.0.9 ${port}\n`);

  const dispatcher = net.dispatcherFor("mac.tail1.ts.net");
  const socket = new (WebSocket as unknown as new (u: string, o: object) => WebSocket)(`ws://mac.tail1.ts.net:${port}/ws`, { headers: { authorization: "Bearer b" }, dispatcher });
  const heard = await new Promise((done, fail) => { socket.onmessage = (m) => done(m.data); socket.onerror = () => fail(new Error("socket")); });
  assert.equal(heard, "Bearer b");
  socket.close();
  assert.match(text(dir, "dialled"), new RegExp(`mac.tail1.ts.net ${port}\n$`));

  const before = text(dir, "dialled");
  assert.equal(net.dispatcherFor("127.0.0.1"), undefined);
  await (await net.fetch(`http://127.0.0.1:${port}/`)).text();
  assert.equal(text(dir, "dialled"), before);
  await assert.rejects(net.connect("10.0.0.1", port, false), /not a tailnet address/);
  await assert.rejects(net.fetch("http://100.64.0.9:1/"));
});

test("a machine behind it must still prove its name", async () => {
  const own = mkdtempSync(join(tmpdir(), "t3cert-"));
  endings.push(() => rmSync(own, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=x", "-addext", "subjectAltName=DNS:mac.tail1.ts.net", "-keyout", join(own, "key"), "-out", join(own, "cert")], { stdio: "ignore" });
  const port = await listen(createTlsServer({ key: readFileSync(join(own, "key")), cert: readFileSync(join(own, "cert")) }, (_q, res) => res.end("ok")));
  const { dir } = installed(RUNNING);
  const { net } = open(dir);
  net.set(true);
  await until(() => net.status.state === "on");
  await assert.rejects(net.fetch(`https://mac.tail1.ts.net:${port}/`), (e: Error & { cause?: { code?: string } }) => e.cause?.code === "DEPTH_ZERO_SELF_SIGNED_CERT");
  // The same certificate trusted, in a process of its own since Node reads the list once.
  const script = `import { Tailnet } from ${JSON.stringify(join(import.meta.dirname, "../src/tailnet.ts"))};
    const net = new Tailnet({ dir: ${JSON.stringify(dir)}, name: "x", log() {}, changed() {} });
    while (net.status.state !== "on") await new Promise((r) => setTimeout(r, 50));
    for (const h of ["mac", "other"]) console.log(await net.fetch("https://" + h + ".tail1.ts.net:${port}/").then((r) => r.text(), (e) => e.cause?.code));
    process.exit(0);`;
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, NODE_EXTRA_CA_CERTS: join(own, "cert") }, stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  await new Promise((r) => child.once("close", r));
  assert.deepEqual(out.trim().split("\n"), ["ok", "ERR_TLS_CERT_ALTNAME_INVALID"]);
});

test("it stops by itself: said, and tried again only later", async () => {
  const { dir } = installed(RUNNING);
  const { net } = open(dir);
  net.set(true);
  await until(() => net.status.state === "on");
  process.kill(pidOf(dir), "SIGKILL");
  await until(() => net.status.state === "failed");
  assert.equal(net.status.text, "Tailscale stopped");
  net.set(true);
  await until(() => net.status.state === "on");
});

test("nothing is left when the core is killed", async () => {
  const { dir } = installed({ BackendState: "NeedsLogin" });
  const { spawn } = await import("node:child_process");
  const script = `import { Tailnet } from ${JSON.stringify(join(import.meta.dirname, "../src/tailnet.ts"))};
    new Tailnet({ dir: ${JSON.stringify(dir)}, name: "x", log() {}, changed() {} }).set(true); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
  await until(() => text(dir, "ran").includes('"up"'));
  const mine = execFileSync("pgrep", ["-f", dir]).toString().trim().split("\n").map(Number).filter((p) => p !== child.pid);
  assert.ok(mine.length >= 2);
  child.kill("SIGKILL");
  await until(() => !mine.some(alive), 3_000);
});
