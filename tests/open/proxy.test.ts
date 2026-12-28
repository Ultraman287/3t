/**
 * Attacks on the pages' way out (core/src/proxy.ts) that its own tests do not have.   tests/open/run.sh proxy
 * A test named A1, A2 ... stands for a defect that was found this way and is fixed.
 */
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { after, afterEach, test } from "node:test";
import { type Address, isPublic, type ProxyOptions, publicProxy } from "../../core/src/proxy.ts";

const ends: (() => void)[] = [];
afterEach(() => { for (const f of ends.splice(0).reverse()) f(); });
const none = () => ({});
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const nic = (address: string, cidr: string) => ({ address, family: address.includes(":") ? "IPv6" : "IPv4", cidr, netmask: "", mac: "", internal: false, scopeid: 0 }) as NetworkInterfaceInfo;
const listen = (s: ReturnType<typeof createServer>): Promise<number> => new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));

/** The proxy before a server on loopback that stands for every public address. */
async function rig(serve: (s: Socket) => void, o: ProxyOptions = {}) {
  const web = createServer({ allowHalfOpen: false }, (s) => { s.on("error", () => {}); serve(s); });
  const to = await listen(web);
  const reached: string[] = [];
  const proxy = publicProxy({
    interfaces: none, lookup: async () => [{ address: "1.1.1.1", family: 4 }],
    connect: (a, port) => { reached.push(`${a[0]!.address} ${port}`); return connect(to, "127.0.0.1"); }, ...o,
  });
  const port = await listen(proxy);
  ends.push(() => proxy.close(), () => web.close());
  return { port, reached };
}
const hello = (host: string | Buffer, port = 443, more = Buffer.alloc(0)): Buffer => {
  const h = Buffer.isBuffer(host) ? host : Buffer.from(host, "latin1");
  return Buffer.concat([Buffer.from([5, 1, 0, 5, 1, 0, 3, h.length]), h, Buffer.from([port >> 8, port & 255]), more]);
};
/** The code of the answer, -1 when it was only closed, and the open socket. */
const ask = (port: number, bytes: Buffer): Promise<{ code: number; socket: Socket }> => new Promise((done) => {
  const socket = connect(port, "127.0.0.1"); let got = Buffer.alloc(0);
  ends.push(() => socket.destroy());
  const seen = (d: Buffer): void => { got = Buffer.concat([got, d]); if (got.length >= 12) { socket.off("data", seen); done({ code: got[3]!, socket }); } };
  socket.on("error", () => {}).on("close", () => done({ code: got[3] ?? -1, socket })).on("data", seen).write(bytes);
});

test("odd names: NUL, spaces, brackets, ports, an escaped address and an empty one reach nothing", async () => {
  const connected: string[] = [];
  const proxy = publicProxy({ connect: (a) => { connected.push(...a.map((x) => x.address)); const s = connect(9, "127.0.0.1"); s.on("error", () => {}); return s; } });
  const port = await listen(proxy); ends.push(() => proxy.close());
  for (const n of ["127.0.0.1\0.example.com", "\0", "", " 127.0.0.1", "127.0.0.1 ", "[::1]", "[::1]:3773", "127.0.0.1:3773", "127.0.0.1/", "127.0.0.1#", "%31%32%37.0.0.1", "127.0.0.1.", "127%2e0.0.1", "0x7f.0.0.1", "017700000001",
    "::ffff:127.0.0.1", "::1%lo", "0:0:0:0:0:0:0:1", "::ffff:0:0", "a@127.0.0.1", "ip6-localhost", "localhost.localdomain", "\u00b9\u00b2\u00b7.0.0.1", "x".repeat(255)]) {
    const { code } = await ask(port, hello(n));
    assert.ok([2, 4, -1].includes(code), `${JSON.stringify(n)}: ${code}`);
  }
  assert.deepEqual(connected, []);
});

test("a second request hidden behind the first is only data for the first one's server", async () => {
  let heard = Buffer.alloc(0);
  const r = await rig((s) => s.on("data", (d) => (heard = Buffer.concat([heard, d]))));
  const second = hello("127.0.0.1", 3773);
  assert.equal((await ask(r.port, hello("a.example", 443, second))).code, 0);
  await wait(100);
  assert.deepEqual(heard, second);
  assert.deepEqual(r.reached, ["1.1.1.1 443"]);
});

test("A1: a neighbour is not public when this device got its IPv6 address by DHCP, which gives /128", () => {
  // What a kernel shows after DHCPv6: the address alone. That the network is a /64 stands in the routes, which nobody asks.
  const here = () => ({ wlan0: [nic("192.168.1.5", "192.168.1.5/24"), nic("2001:4860:1:2::1f3", "2001:4860:1:2::1f3/128")] });
  assert.equal(isPublic("2001:4860:1:2::1f3", here), false, "this device");
  assert.equal(isPublic("2001:4860:1:2::1", here), false, "its router");
  assert.equal(isPublic("2001:4860:1:2::a", here), false, "a neighbour");
});

test("A2: what was sent beyond the limit is no debt that takes the network from every later page", async () => {
  // 1 MB at once, then 1 MB a second: a quarter second after the limit there should be room for a small request again.
  const r = await rig((s) => { s.on("data", (d) => d.length < 100 && s.end("ok")); }, { limits: { burst: 1_000_000, perSecond: 1_000_000 } });
  const flood = async (): Promise<void> => {
    const { code, socket } = await ask(r.port, hello("a.example"));
    if (code !== 0) return;
    // More than is taken in at once, as the body of a POST.
    await new Promise<void>((done) => { socket.on("close", () => done()).write(Buffer.alloc(200_000)); setTimeout(() => socket.destroy(), 500); });
  };
  const from = performance.now(); let n = 0;
  while (performance.now() - from < 3_000) { await Promise.all(Array.from({ length: 32 }, flood)); n += 32; }
  const works = async (): Promise<boolean> => {
    const { code, socket } = await ask(r.port, hello("a.example"));
    if (code !== 0) return false;
    return new Promise((done) => { socket.on("data", () => done(true)).on("close", () => done(false)).write("GET /"); });
  };
  const end = performance.now(); let ok = false;
  while (!ok && performance.now() - end < 20_000) ok = await works() || (await wait(250), false);
  const took = Math.round(performance.now() - end);
  console.log(`# ${n} connections in 3 s; ${ok ? `the next small request worked after ${took} ms` : "no request worked for 20 s"}`);
  assert.ok(ok && took < 1_500, `${took} ms`);
});

test("A3: names of the home network are not even looked up: their answers tell a page which machines there are", async () => {
  const asked: string[] = [];
  const r = await rig(() => {}, { lookup: async (h) => { asked.push(h); return h.startsWith("there") ? [{ address: "192.168.1.9", family: 4 }] : Promise.reject(new Error("ENOTFOUND")); } });
  for (const n of ["there.local", "not.local", "there", "there.lan", "there.home.arpa", "there.internal", "there.tail1234.ts.net"]) await ask(r.port, hello(n));
  assert.deepEqual(asked, []);
});

test("A4: names that nobody waits for any more do not hold up those of the next page", { skip: process.platform !== "linux" || process.env.BLACK_HOLE !== "1" }, async () => {
  // In a network of its own whose name server hears everything and answers only for good.example (run.sh). The real getaddrinfo.
  const dns = createSocket("udp4");
  dns.on("message", (m, from) => {
    if (!m.includes(Buffer.from("good"))) return;
    const q = m.subarray(12, 12 + m.subarray(12).indexOf(0) + 5);
    const head = Buffer.from([m[0]!, m[1]!, 0x81, 0x80, 0, 1, 0, q.readUInt16BE(q.length - 4) === 1 ? 1 : 0, 0, 0, 0, 0]);
    const a = q.readUInt16BE(q.length - 4) === 1 ? Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, 1, 1, 1, 1]) : Buffer.alloc(0);
    dns.send(Buffer.concat([head, q, a]), from.port, from.address);
  });
  await new Promise<void>((r) => dns.bind(53, "127.0.0.1", r)); ends.push(() => dns.close());
  assert.equal((await lookup("good.example")).address, "1.1.1.1");
  const r = await rig((s) => s.end("ok"), { lookup: undefined });
  // The page: 32 names at a time, as many as Chrome opens, for ten seconds. Then it is closed.
  let n = 0; const from = performance.now();
  while (performance.now() - from < 10_000) {
    const all = Array.from({ length: 32 }, () => { const s = connect(r.port, "127.0.0.1"); s.on("error", () => {}).write(hello(`s${n++}.slow.example`)); return s; });
    await wait(500); for (const s of all) s.destroy();
  }
  const end = performance.now(); let code = -1;
  while (code !== 0 && performance.now() - end < 40_000) code = (await ask(r.port, hello("good.example"))).code;
  const took = Math.round(performance.now() - end);
  console.log(`# ${n} slow names in 10 s; ${code === 0 ? `the next page's name was found after ${took} ms` : `40 s later no name is found`}`);
  assert.ok(code === 0 && took < 2_000, `${took} ms`);
});
after(() => setTimeout(() => process.exit(), 200).unref());
