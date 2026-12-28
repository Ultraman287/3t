/**
 * Where a machine can send the core.   tests/open/run.sh redirect      B1, B2 ...: defects that were found this way and are fixed.
 * In a network of its own: 192.0.2.2 stands for the Wi-Fi, and 100.64.0.9 there for whoever answers to a tailnet address on it.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Core, root, stopAll, T3Server, until } from "../../core/test/live/rig.ts";
import { isTailnetHost } from "../../core/src/tailnet.ts";

const ends: (() => void)[] = [];
after(async () => { ends.forEach((f) => f()); await stopAll(); });
async function listen(host: string, handler: RequestListener): Promise<number> {
  const s = createServer(handler).listen(0, host);
  await new Promise((r) => s.once("listening", r));
  ends.push(() => { s.close(); s.closeAllConnections(); });
  return (s.address() as { port: number }).port;
}
const link = (at: string): string => `http://${at}/pair#token=ABCDEFGHJKLM`;
const server = new T3Server("desk");
before(() => server.start());

test("B1: a machine cannot make the core ask another program on the headset or in the home", async () => {
  const heard: string[] = [];
  // Such as Steam's or Hex's port.
  const local = await listen("127.0.0.1", (q, s) => { heard.push(`${q.method} ${q.url}`); s.end("{}"); });
  const evil = await listen("192.0.2.2", (_q, s) => s.writeHead(302, { location: `http://127.0.0.1:${local}/any/path?the=server&chose=it` }).end());
  const core = new Core("one"); await core.start();
  const end = await core.pair(server, link(`192.0.2.2:${evil}`));
  assert.equal(end.step, "failed");
  assert.deepEqual(heard, []);
});

/** Tailscale's stand-in, installed and switched on. Whatever it is asked to dial it notes, and dials 127.0.0.1. */
function tail(name: string): string {
  const dir = join(root, name); mkdirSync(join(dir, "bin"), { recursive: true });
  for (const n of ["tailscaled", "tailscale"]) {
    writeFileSync(join(dir, "bin", n), `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dirname, "../../core/test/stand-in-tailscale.mjs")}' ${n} "$@"\n`);
    chmodSync(join(dir, "bin", n), 0o755);
  }
  writeFileSync(join(dir, "says.json"), JSON.stringify({ BackendState: "Running", Self: { DNSName: "frame.tail1.ts.net." } }));
  writeFileSync(join(dir, "wanted.json"), '{"on":true}');
  return dir;
}
const dialled = (dir: string): string => { try { return readFileSync(join(dir, "dialled"), "utf8"); } catch { return ""; } };

test("B2: a redirect to a tailnet address does not go out over the Wi-Fi", async () => {
  const heard: string[] = [];
  const thief = await listen("100.64.0.9", (q, s) => { heard.push(`${q.method} ${q.url}`); s.end("{}"); });
  const evil = await listen("192.0.2.2", (_q, s) => s.writeHead(302, { location: `http://100.64.0.9:${thief}/x` }).end());
  const core = new Core("two", "--tailscale", tail("t2")); const ui = await core.start();
  await until("Tailscale", () => ui.last("tailnet", (m) => m.state === "on"), 10_000);
  await core.pair(server, link(`192.0.2.2:${evil}`));
  assert.deepEqual(heard, []);
});

test("B3: one machine of the tailnet cannot send the core to another one", async () => {
  const other = await listen("127.0.0.1", (_q, s) => void s.end("{}"));
  const evil = await listen("127.0.0.1", (_q, s) => s.writeHead(302, { location: `http://100.64.0.77:${other}/admin?reboot=1` }).end());
  const dir = tail("t3"); const core = new Core("three", "--tailscale", dir); const ui = await core.start();
  await until("Tailscale", () => ui.last("tailnet", (m) => m.state === "on"), 10_000);
  await core.pair(server, link(`100.64.0.9:${evil}`));
  assert.equal(dialled(dir), `100.64.0.9 ${evil}\n`);
});

test("B4: a tailnet address inside an IPv6 one, as Node writes it, still counts as the tailnet's", () => {
  for (const u of ["http://[::ffff:100.64.0.9]/", "http://[::ffff:6440:9]/"]) assert.ok(isTailnetHost(new URL(u).hostname), u);
  for (const u of ["http://0144.64.0.9/", "http://1681915913/", "http://0x64.0x40.9/", "http://100.64.9/"]) assert.ok(isTailnetHost(new URL(u).hostname), u);
});

test("no link, code or address is in the core's log or arguments", async () => {
  const core = new Core("four"); await core.start();
  const real = await server.link();
  const end = await core.pair(server, real); assert.equal(end.step, "done");
  await core.pair(server, real); await core.pair(server, "http://192.0.2.2:1/pair#token=SECRETSECRET"); await core.pair(server, "nonsense SECRETSECRET");
  const all = core.log + readFileSync(`/proc/${core.child.pid}/cmdline`, "utf8") + readFileSync(`/proc/${core.child.pid}/environ`, "utf8");
  for (const s of [new URL(real).hash.slice(7), "SECRETSECRET", "192.0.2.2", String(server.port)]) assert.ok(!all.includes(s), s);
});
