import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttp, type RequestListener } from "node:http";
import { connect, createServer, type AddressInfo, Socket } from "node:net";
import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import { afterEach, test } from "node:test";
import { type Address, isPublic, type ProxyOptions, publicProxy } from "../src/proxy.ts";

const open: (() => void)[] = [];
afterEach(() => {
  for (const f of open.splice(0).reverse()) f();
});
const none = () => ({});
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const v4 = (a: string): Buffer => Buffer.from([1, ...a.split(".").map(Number)]);
const v6 = (a: string): Buffer => {
  const [head = "", tail = ""] = a.split("::");
  const l = head ? head.split(":") : [];
  const r = tail ? tail.split(":") : [];
  const b = Buffer.alloc(17);
  b[0] = 4;
  [...l, ...Array<string>(8 - l.length - r.length).fill("0"), ...r].forEach((g, i) => b.writeUInt16BE(Number.parseInt(g, 16), 1 + i * 2));
  return b;
};
const name = (h: string): Buffer => Buffer.concat([Buffer.from([3, h.length]), Buffer.from(h, "latin1")]);

/** A web server on loopback that stands for every public address, and the proxy in front of it. */
async function rig(handler: RequestListener, names: Record<string, string[] | "hangs"> = {}, o: ProxyOptions = {}) {
  const web = createHttp(handler);
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  open.push(() => { web.closeAllConnections(); web.close(); });
  const reached: string[] = [];
  const lookups: string[] = [];
  const proxy = publicProxy({
    interfaces: none,
    lookup: async (host) => {
      lookups.push(host);
      const found = names[host];
      if (found === "hangs") return new Promise<Address[]>(() => {});
      if (!found) throw new Error("ENOTFOUND");
      return found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    },
    connect: (addresses, port) => {
      reached.push(`${addresses.map((a) => a.address)} ${port}`);
      return connect((web.address() as AddressInfo).port, "127.0.0.1");
    },
    ...o,
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  open.push(() => proxy.close());
  const port = (proxy.address() as AddressInfo).port;
  /** The answer's code, or -1 when the proxy just closed; the socket stays open. */
  const ask = (host: Buffer, to = 443, command = 1): Promise<{ code: number; socket: Socket }> =>
    new Promise((resolve) => {
      const socket = connect(port, "127.0.0.1");
      open.push(() => socket.destroy());
      const p = Buffer.alloc(2);
      p.writeUInt16BE(to);
      let got = Buffer.alloc(0);
      socket.on("error", () => {});
      socket.on("close", () => resolve({ code: got[3] ?? -1, socket }));
      const seen = (d: Buffer): void => {
        got = Buffer.concat([got, d]);
        if (got.length < 12) return;
        socket.off("data", seen);
        resolve({ code: got[3]!, socket });
      };
      socket.on("data", seen);
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 5, command, 0]), host, p]));
    });
  return { port, ask, reached, lookups, proxy };
}

const read = (socket: Socket): Promise<string> =>
  new Promise((resolve) => {
    let s = "";
    socket.on("data", (d) => (s += d.toString("latin1")));
    socket.on("close", () => resolve(s));
  });

const HIDDEN = [
  "0.0.0.0", "10.0.0.1", "100.64.0.1", "100.100.100.200", "100.127.255.255", "127.0.0.1", "127.255.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255",
  "192.0.0.192", "192.0.2.1", "192.168.1.1", "198.18.0.1", "198.19.255.255", "198.51.100.7", "203.0.113.9", "224.0.0.251", "239.255.255.250", "240.0.0.1", "255.255.255.255",
  "168.63.129.16",
  "::", "::1", "::7f00:1", "::127.0.0.1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:1.1.1.1", "::ffff:0:7f00:1",
  "64:ff9b::7f00:1", "64:ff9b::10.0.0.1", "64:ff9b::a9fe:a9fe", "64:ff9b::6440:1", "64:ff9b:1::1.1.1.1", "2001::1", "2001:0:7f00:1::", "2001:db8::1", "2002:7f00:1::1", "2002:101:101::1", "3fff::1",
  "fc00::1", "fd7a:115c:a1e0::1", "fd00:ec2::254", "fe80::1", "fe80::1%eth0", "fec0::1", "ff02::1", "100::1", "4000::1",
  "1.1.1", "01.1.1.1", "2130706433", "0x7f000001", "localhost", "",
];

test("only public addresses are public", () => {
  for (const a of HIDDEN) assert.equal(isPublic(a, none), false, a);
  for (const a of ["1.1.1.1", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "223.255.255.254", "2606:4700:4700::1111", "2a00:1450::1", "64:ff9b::101:101", "64:ff9b::1.1.1.1"]) assert.equal(isPublic(a, none), true, a);
});

test("this device and its neighbours are not public, whatever their address", () => {
  const nic = (address: string, family: "IPv4" | "IPv6", cidr: string) => ({ address, family, cidr, netmask: "", mac: "", internal: false, scopeid: 0 }) as NetworkInterfaceInfo;
  const here = () => ({ wlan0: [nic("8.8.4.7", "IPv4", "8.8.4.0/24"), nic("2601:abcd:1:2::5", "IPv6", "2601:abcd:1:2::/64")] });
  for (const a of ["8.8.4.7", "8.8.4.200", "2601:abcd:1:2::5", "2601:abcd:1:2:9:9:9:9", "64:ff9b::808:407"]) assert.equal(isPublic(a, here), false, a);
  for (const a of ["8.8.8.8", "2601:abcd:1:3::1"]) assert.equal(isPublic(a, here), true, a);
  for (const i of Object.values(networkInterfaces()).flat()) assert.equal(isPublic(i!.address), false);
  // This machine has ::1 and perhaps an address of its own from DHCPv6: neither may hide the whole of IPv4.
  for (const one of ["1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isPublic(one), true, one);
});

test("addresses that are not public are refused in every spelling, and never tried", async () => {
  const r = await rig((_q, s) => s.end("ok"));
  const four = HIDDEN.filter((a) => /^\d+(\.\d+){3}$/.test(a) && !a.startsWith("01"));
  const six = HIDDEN.filter((a) => a.includes("::") && !a.includes(".") && !a.includes("%"));
  for (const a of four) assert.equal((await r.ask(v4(a))).code, 2, a);
  for (const a of six) assert.equal((await r.ask(v6(a))).code, 2, a);
  for (const a of [...four, ...six, "::ffff:127.0.0.1", "64:ff9b::10.0.0.1"]) assert.equal((await r.ask(name(a))).code, 2, `as a name: ${a}`);
  assert.deepEqual(r.reached, []);
});

test("the system's own resolver turns odd spellings and local names into addresses that are refused", async () => {
  // Some resolvers answer for names that nobody has, with a public address. That gives nothing away; a private one would.
  const tried: string[] = [];
  const proxy = publicProxy({ connect: (addresses) => (tried.push(...addresses.map((a) => a.address)), new Socket().destroy()) });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  open.push(() => proxy.close());
  const ask = (host: string): Promise<number> =>
    new Promise((resolve) => {
      const s = connect((proxy.address() as AddressInfo).port, "127.0.0.1");
      let got = Buffer.alloc(0);
      s.on("data", (d) => (got = Buffer.concat([got, d]))).on("error", () => {}).on("close", () => resolve(got[3] ?? -1));
      s.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), name(host), Buffer.from([1, 187])]));
    });
  for (const host of ["localhost", "2130706433", "0x7f000001", "0x7f.1", "0177.0.0.1", "127.1", "10.1", "0", "localhost.", "LOCALHOST"]) {
    const code = await ask(host);
    // 2: refused; 4: this system does not know the spelling.
    assert.ok(code === 2 || code === 4 || tried.length > 0, `${host}: ${code}`);
  }
  for (const a of tried) assert.ok(isPublic(a), a);
});

test("a name is refused when one of its addresses is private, looked up once, and connected as checked", async () => {
  const names: Record<string, string[]> = {
    "lan.example": ["192.168.1.1"], "both.example": ["1.1.1.1", "10.0.0.1"], "both6.example": ["2606:4700::1", "fd00::1"], "good.example": ["1.1.1.1", "2606:4700::1"], "empty.example": [],
  };
  const r = await rig((_q, s) => s.end("hello"), names);
  for (const n of ["lan.example", "both.example", "both6.example"]) assert.equal((await r.ask(name(n))).code, 2, n);
  assert.equal((await r.ask(name("empty.example"))).code, 2);
  assert.equal((await r.ask(name("unknown.example"))).code, 4);
  assert.deepEqual(r.reached, []);
  const good = await r.ask(name("good.example"));
  assert.equal(good.code, 0);
  assert.deepEqual(r.reached, ["1.1.1.1,2606:4700::1 443"]);
  assert.equal(r.lookups.filter((n) => n === "good.example").length, 1);
  // Rebinding: the next look finds another answer, and is judged by it.
  names["good.example"] = ["127.0.0.1"];
  assert.equal((await r.ask(name("good.example"))).code, 2);
});

test("only ports 80 and 443, only connections, only SOCKS5 without a password", async () => {
  const r = await rig((_q, s) => s.end("ok"));
  for (const port of [0, 22, 25, 53, 3478, 3773, 8080, 8443, 65535]) assert.equal((await r.ask(v4("1.1.1.1"), port)).code, 2, String(port));
  for (const command of [0, 2, 3, 9]) assert.equal((await r.ask(v4("1.1.1.1"), 443, command)).code, 7, `command ${command}`);
  assert.equal((await r.ask(Buffer.from([9, 1, 1, 1, 1]))).code, 7);
  assert.deepEqual(r.reached, []);
  for (const line of ["GET http://1.1.1.1/ HTTP/1.1\r\n\r\n", "CONNECT 1.1.1.1:443 HTTP/1.1\r\n\r\n", "\x04\x01\x01\xbb\x01\x01\x01\x01\0", "\x05\x01\x02"]) {
    const s = connect(r.port, "127.0.0.1");
    s.write(line, "latin1");
    assert.equal((await read(s)).slice(0, 2), "\x05\xff", JSON.stringify(line));
  }
  assert.equal((await r.ask(v4("1.1.1.1"), 80)).code, 0);
  assert.equal((await r.ask(v6("2606:4700::1"), 443)).code, 0);
});

test("requests and answers go through whole, also when they come in pieces", async () => {
  const big = "x".repeat(3_000_000);
  const r = await rig((q, s) => void s.setHeader("connection", "close").end(q.url === "/big" ? big : `you asked ${q.headers.host}`), { "cdn.example": ["1.1.1.1"] });
  const a = await r.ask(name("cdn.example"), 80);
  a.socket.write("GET /big HTTP/1.1\r\nHost: cdn.example\r\n\r\n");
  assert.ok((await read(a.socket)).endsWith(big));
  const s = connect(r.port, "127.0.0.1");
  const all = Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), name("cdn.example"), Buffer.from([0, 80]), Buffer.from("GET / HTTP/1.1\r\nHost: cdn.example\r\n\r\n")]);
  const text = read(s);
  for (const b of all) { s.write(Buffer.from([b])); await wait(1); }
  assert.ok((await text).endsWith("you asked cdn.example"));
});

test("a redirect to a private address is a new connection, and is refused", async () => {
  const r = await rig((_q, s) => void s.writeHead(302, { location: "http://192.168.1.1/admin", connection: "close" }).end(), { "go.example": ["1.1.1.1"] });
  const a = await r.ask(name("go.example"), 80);
  a.socket.write("GET / HTTP/1.1\r\nHost: go.example\r\n\r\n");
  const to = new URL(/location: (.*)\r/i.exec(await read(a.socket))![1]!);
  assert.equal((await r.ask(name(to.hostname), 80)).code, 2);
  assert.deepEqual(r.reached, ["1.1.1.1 80"]);
});

test("silence, slow names and endless answers end", async () => {
  const short = { helloMs: 150, lookupMs: 150, connectMs: 150, idleMs: 200, lifeMs: 1_200 };
  const endless: RequestListener = (q, s) => {
    if (q.url === "/silent") return;
    const t = setInterval(() => s.write("tick"), 50);
    s.on("close", () => clearInterval(t));
  };
  const names = { "a.example": ["1.1.1.1"], "slow.example": "hangs" as const };
  const r = await rig(endless, names, { limits: short });
  const quiet = connect(r.port, "127.0.0.1");
  let from = Date.now();
  await read(quiet);
  assert.ok(Date.now() - from < 1_000, "a client that says nothing");
  from = Date.now();
  assert.equal((await r.ask(name("slow.example"))).code, 4);
  assert.ok(Date.now() - from < 1_000, "a name that is never answered");
  for (const [path, least, most] of [["/silent", 100, 1_000], ["/forever", 900, 2_500]] as const) {
    const { socket } = await r.ask(name("a.example"), 80);
    from = Date.now();
    socket.write(`GET ${path} HTTP/1.1\r\nHost: a\r\n\r\n`);
    await read(socket);
    const took = Date.now() - from;
    assert.ok(took > least && took < most, `${path}: ${took} ms`);
  }
  // A server that never accepts.
  const stuck = await rig(endless, names, { limits: short, connect: () => connect({ host: "a", port: 1, lookup: () => {} }) });
  assert.equal((await stuck.ask(name("a.example"))).code, 4);
});

test("bytes are limited over all connections", async () => {
  const r = await rig((_q, s) => { const go = (): void => { while (!s.destroyed && s.write("x".repeat(65_536))); }; s.on("drain", go); go(); }, { "a.example": ["1.1.1.1"] }, { limits: { burst: 2_000_000, perSecond: 0 } });
  let bytes = 0;
  await Promise.all([1, 2, 3].map(async () => {
    const { socket } = await r.ask(name("a.example"), 80);
    socket.on("data", (d) => (bytes += d.length));
    socket.write("GET / HTTP/1.1\r\nHost: a\r\n\r\n");
    await new Promise((done) => socket.on("close", done));
  }));
  assert.ok(bytes > 500_000 && bytes <= 2_000_000, String(bytes));
  // Nothing is left for the next one.
  const { socket } = await r.ask(name("a.example"), 80);
  socket.write("GET / HTTP/1.1\r\nHost: a\r\n\r\n");
  assert.equal(await read(socket), "");
  // The next page starts with all of it again.
  r.proxy.renew();
  const next = (await r.ask(name("a.example"), 80)).socket;
  next.write("GET / HTTP/1.1\r\nHost: a\r\n\r\n");
  assert.ok((await read(next)).length > 100_000);
});

test("a thousand connections at once: the limit holds, and it still serves afterwards", async () => {
  const r = await rig(() => {}, { "a.example": ["1.1.1.1"] }, { limits: { connections: 40 } });
  const all = await Promise.all(Array.from({ length: 1_000 }, () => r.ask(name("a.example"))));
  assert.equal(all.filter((a) => a.code === 0).length, 40);
  for (const a of all) a.socket.destroy();
  await wait(100);
  assert.equal((await r.ask(name("a.example"))).code, 0);
});

test("as a process: it may read nothing, serves an inherited socket, and ends with its standard input", { skip: process.platform === "win32" }, async () => {
  const listener = createServer();
  await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
  const { port } = listener.address() as AddressInfo;
  const src = new URL("../src/", import.meta.url).pathname;
  // As shim/web.c starts it, but for the folder: there it is one file.
  const child = spawn(process.execPath, ["--permission", `--allow-fs-read=${src}*`, "--max-old-space-size=48", `${src}proxy-main.ts`], { stdio: ["pipe", "ignore", "pipe", (listener as unknown as { _handle: { fd: number } })._handle.fd], env: {} });
  let said = "";
  child.stderr!.on("data", (d) => (said += d));
  const ended = new Promise((r) => child.on("exit", r));
  listener.close();
  await wait(100);
  const s = connect(port, "127.0.0.1");
  let got = Buffer.alloc(0);
  s.on("data", (d) => (got = Buffer.concat([got, d])));
  s.write(Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0]), name("127.0.0.1"), Buffer.from([1, 187])]));
  await new Promise((r) => s.on("close", r).on("error", () => {}));
  assert.deepEqual([...got.subarray(0, 4)], [5, 0, 5, 2], said);
  // One byte cuts what is open and nothing else.
  const waiting = connect(port, "127.0.0.1");
  await new Promise((r) => waiting.on("connect", r));
  await wait(50);
  child.stdin!.write("x");
  await new Promise((r) => waiting.on("close", r).on("error", () => {}).resume());
  assert.equal(child.exitCode, null);
  child.stdin!.end();
  assert.equal(await ended, 0);
});
