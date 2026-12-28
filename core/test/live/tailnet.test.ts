/** Pairing and reading over a tailnet address: T3's own fetch and WebSocket both go through Tailscale, here a stand-in for it. */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Core, root, stopAll, T3Server } from "./rig.ts";

const server = new T3Server("tail");
const dir = join(root, "tailscale");
const core = new Core("tail-core", "--tailscale", dir);
const say = (o: object): void => writeFileSync(join(dir, "says.json"), JSON.stringify(o));
const dialled = (): string => { try { return readFileSync(join(dir, "dialled"), "utf8"); } catch { return ""; } };

before(async () => {
  mkdirSync(join(dir, "bin"), { recursive: true });
  for (const name of ["tailscaled", "tailscale"]) {
    writeFileSync(join(dir, "bin", name), `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dirname, "../stand-in-tailscale.mjs")}' ${name} "$@"\n`);
    chmodSync(join(dir, "bin", name), 0o755);
  }
  await server.start();
  await server.cli("project", "add", server.project);
});
after(stopAll);

test("a link with a tailnet address: refused while not signed in, then paired, read, lost and found again", async () => {
  const ui = await core.start();
  await ui.until("its state", () => ui.last("tailnet")?.state === "off");
  const link = new URL(await server.link());
  link.host = "100.64.0.9:3773";
  assert.equal((await core.pair(server, link.href)).reason, "needs_tailnet");
  say({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/0123456789abcd" });
  ui.send({ t: "tailnet_set", on: true });
  const ask = await ui.until("the sign-in address", () => ui.last("tailnet", (m) => m.state === "sign_in"), 10_000);
  assert.ok(ask.qr!.length >= 21 && ask.qr!.every((r) => r.length === ask.qr!.length));
  assert.equal((await core.pair(server, link.href)).reason, "needs_tailnet");
  assert.equal(dialled(), "", "nothing was sent");

  say({ BackendState: "Running", Self: { DNSName: "steam-frame.tail1.ts.net." }, ports: { 3773: server.port } });
  await ui.until("it to be on", () => ui.last("tailnet")?.state === "on", 10_000);
  // The link as T3 prints it for its own apps, too. The refusals before did not spend the code.
  const end = await core.pair(server, `t3code://pair?pairingUrl=${encodeURIComponent(link.href)}`);
  assert.equal(end.step, "done", end.reason);
  const online = () => ui.envs.get(end.env!)?.phase === "online" && ui.rows.get(end.env!)?.sync === "live";
  await ui.until("the machine", online, 20_000);
  assert.ok(new Set(dialled().trim().split("\n")).size === 1 && dialled().startsWith("100.64.0.9 3773\n"));

  await server.addThread("Through the tailnet", "words 3 gap 5");
  await ui.until("the row", () => [...ui.rows.get(end.env!)!.items.values()].some((r) => r.title === "Through the tailnet"), 15_000);

  ui.send({ t: "tailnet_set", on: false });
  await ui.until("the machine to be away", () => !online(), 20_000);
  const began = Date.now();
  ui.send({ t: "tailnet_set", on: true });
  await ui.until("the machine again", online, 25_000);
  console.log(`back after ${Date.now() - began} ms`);
  assert.doesNotMatch(core.log, /100\.64|token=|login\.tailscale/);
});
