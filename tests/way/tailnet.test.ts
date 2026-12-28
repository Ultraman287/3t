/** The core over a real tailnet: the real Tailscale on both sides and a private control server. See run.sh. */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { Core, root, stopAll, T3Server, until } from "../../core/test/live/rig.ts";

const run = promisify(execFile);
const { HEADSCALE, TAILSCALE } = process.env as Record<string, string>;
const at = (name: string): string => join(root, name);
const CONTROL = "https://127.0.0.1:8443";
const server = new T3Server("desk");
const core = new Core("core", "--tailscale", at("ours"));
const children: { kill(s: NodeJS.Signals): boolean }[] = [];
const hs = async (...args: string[]): Promise<string> => (await run(HEADSCALE!, ["-c", at("hs.yaml"), ...args])).stdout;
const theirs = (...args: string[]) => run(`${TAILSCALE}/tailscale`, [`--socket=${at("theirs.sock")}`, ...args], { env: { ...process.env, SSL_CERT_FILE: at("cert.pem") }, timeout: 15_000 });
let key = "";

before(async () => {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", at("key.pem"), "-out", at("cert.pem")], { stdio: "ignore" });
  writeFileSync(at("hs.yaml"), `
server_url: ${CONTROL}
listen_addr: 127.0.0.1:8443
tls_cert_path: ${at("cert.pem")}
tls_key_path: ${at("key.pem")}
noise: { private_key_path: ${at("noise.key")} }
prefixes: { v4: 100.64.0.0/10, v6: "fd7a:115c:a1e0::/48" }
derp:
  server: { enabled: true, region_id: 999, region_code: t, region_name: t, stun_listen_addr: "127.0.0.1:3478", private_key_path: ${at("derp.key")}, automatically_add_embedded_derp_region: true, ipv4: 127.0.0.1 }
  urls: []
  paths: []
disable_check_updates: true
database: { type: sqlite, sqlite: { path: ${at("hs.db")} } }
dns: { magic_dns: true, base_domain: tail1.ts.net, override_local_dns: false, nameservers: { global: [] } }
unix_socket: ${at("hs.sock")}
policy: { mode: file, path: "" }
`);
  children.push(spawn(HEADSCALE!, ["-c", at("hs.yaml"), "serve"], { stdio: ["ignore", "ignore", process.env.LOUD ? "inherit" : "ignore"] }));
  await until("the control server", () => hs("users", "create", "t").then(() => true, () => false), 15_000);
  key = (await hs("preauthkeys", "create", "--user", "1", "--reusable")).trim().split("\n").at(-1)!.trim();
  const env = { ...process.env, SSL_CERT_FILE: at("cert.pem"), HOME: root };
  children.push(spawn(`${TAILSCALE}/tailscaled`, ["--tun=userspace-networking", `--statedir=${at("theirs")}`, `--socket=${at("theirs.sock")}`, "--port=0", "--no-logs-no-support"], { env, stdio: ["ignore", "ignore", process.env.LOUD ? "inherit" : "ignore"] }));
  await until("the other machine", () => theirs("up", `--login-server=${CONTROL}`, `--auth-key=${key}`, "--hostname=desk", "--accept-dns=false").then(() => true, () => false), 30_000);
  // Ours, exactly as the core starts it, but for the control server.
  mkdirSync(at("ours/bin"), { recursive: true });
  writeFileSync(at("ours/bin/tailscaled"), `#!/bin/sh\nexport SSL_CERT_FILE=${at("cert.pem")}\nexec ${TAILSCALE}/tailscaled "$@"\n`);
  writeFileSync(at("ours/bin/tailscale"), `#!/bin/sh\nexport SSL_CERT_FILE=${at("cert.pem")}\nk=; [ -e ${at("key")} ] && k=--auth-key=file:${at("key")}\nexec ${TAILSCALE}/tailscale "$@" --login-server=${CONTROL} $k\n`);
  for (const n of ["tailscaled", "tailscale"]) chmodSync(at(`ours/bin/${n}`), 0o755);
  await server.start();
  await server.cli("project", "add", server.project);
});
after(async () => { await stopAll(); for (const c of children) c.kill("SIGKILL"); });

test("sign in, pair by address and by name, read a thread; nothing comes in", async () => {
  const ui = await core.start();
  ui.send({ t: "tailnet_set", on: true });
  const ask = await ui.until("the sign-in address", () => ui.last("tailnet", (m) => m.state === "sign_in"), 20_000);
  assert.ok(ask.url!.startsWith(`${CONTROL}/register/`), "a real sign-in address");
  ui.send({ t: "tailnet_set", on: false });
  writeFileSync(at("key"), key);
  ui.send({ t: "tailnet_set", on: true });
  const on = await ui.until("the tailnet", () => { const m = ui.last("tailnet"); return m?.state === "on" && m; }, 30_000);
  assert.equal(on.name, "steam-frame.tail1.ts.net");

  const desk = (await theirs("ip", "-4")).stdout.trim();
  const link = new URL(await server.link());
  link.host = `${desk}:${server.port}`;
  const end = await core.pair(server, link.href);
  assert.equal(end.step, "done", `${end.reason} ${end.text}`);
  const online = () => ui.envs.get(end.env!)?.phase === "online" && ui.rows.get(end.env!)?.sync === "live";
  await ui.until("the machine", online, 20_000);
  await server.addThread("Through the tailnet", "words 3 gap 5");
  await ui.until("the row", () => [...ui.rows.get(end.env!)!.items.values()].some((r) => r.title === "Through the tailnet"), 15_000);

  ui.send({ t: "forget", u: "f", env: end.env! });
  await ui.until("it to be gone", () => !ui.envs.has(end.env!));
  const named = new URL(await server.link());
  named.host = `desk.tail1.ts.net:${server.port}`;
  const again = await core.pair(server, named.href);
  assert.equal(again.step, "done", `${again.reason} ${again.text}`);

  // Shields up: this machine has something on that very port, and the other one cannot reach it.
  const ours = (await run(`${TAILSCALE}/tailscale`, [`--socket=${at("ours/sock")}`, "ip", "-4"])).stdout.trim();
  await assert.rejects(run("timeout", ["5", `${TAILSCALE}/tailscale`, `--socket=${at("theirs.sock")}`, "nc", ours, String(server.port)], { timeout: 6_000 }));
  const prefs = JSON.parse((await run(`${TAILSCALE}/tailscale`, [`--socket=${at("ours/sock")}`, "debug", "prefs"])).stdout);
  assert.deepEqual([prefs.ShieldsUp, prefs.RunSSH, prefs.RouteAll, prefs.CorpDNS, prefs.ExitNodeID, prefs.AdvertiseRoutes], [true, false, false, false, "", null]);
  const pid = execFileSync("pgrep", ["-f", `^${TAILSCALE}/tailscaled .*${at("ours")}`]).toString().trim();
  console.log(`tailscaled, signed in: ${/VmRSS:\s+(.*)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]}`);
  const listening = execFileSync("ss", ["-Hltnp"]).toString().split("\n").filter((l) => l.includes(`pid=${pid},`));
  // One TCP port, on loopback only: Tailscale's own between machines, which turns away all that is not one of them.
  assert.ok(listening.length <= 1 && listening.every((l) => l.includes(" 0.0.0.0%lo:")), listening.join());
  for (const l of listening) await assert.rejects(fetch(`http://127.0.0.1:${/%lo:(\d+)/.exec(l)![1]}/`));
  core.child.kill("SIGKILL");
  await until("Tailscale to be gone with the core", () => { try { return /^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return true; } }, 3_000);
});

test("T3 puts one address into its link, that of the local network before that of a tailnet", async () => {
  const origin = async (t3: T3Server): Promise<string> => new URL(/https?:\/\/\S*token=\w+/.exec(await t3.cli("pair", "--label", "x"))![0]).origin;
  assert.equal(await origin(server), `http://127.0.0.1:${server.port}`);
  execFileSync("ip", ["addr", "add", "100.64.200.1/32", "dev", "d0"]);
  const wide = new T3Server("wide");
  await wide.start("0.0.0.0");
  assert.equal(await origin(wide), `http://192.0.2.2:${wide.port}`);
  execFileSync("ip", ["addr", "del", "192.0.2.2/24", "dev", "d0"]);
  assert.equal(await origin(wide), `http://100.64.200.1:${wide.port}`);
});
