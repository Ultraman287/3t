/**
 * Real parts for the live tests: T3 servers of their own, on loopback, each with its own home and data, and the built core
 * started the way the app starts it. Nothing here touches a server or login of the person running it.
 *
 *   T3_SERVER   the `t3` program of a T3 release
 *   CORE        the built core.mjs
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer as createHttp, request } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { Ui, until, wait } from "../ui.ts";

const need = (name: string): string => process.env[name] ?? (() => { throw new Error(`${name} is not set, see core/test/live/README.md`); })();
const run = promisify(execFile);

export const root = mkdtempSync(join(tmpdir(), "3t-live-"));
const stops: (() => void | Promise<void>)[] = [() => rmSync(root, { recursive: true, force: true })];
export async function stopAll(): Promise<void> {
  for (const stop of stops.splice(0).reverse()) await stop();
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => probe.once("listening", r));
  const { port } = probe.address() as { port: number };
  await new Promise((r) => probe.close(r));
  return port;
}

export class T3Server {
  readonly home: string;
  readonly project: string;
  port = 0;
  #child: ChildProcess | null = null;
  #t3: string;

  constructor(name: string, t3 = need("T3_SERVER"), settings: object = {}) {
    this.#t3 = t3;
    this.home = join(root, name);
    this.project = join(this.home, "project");
    mkdirSync(join(this.home, "t3/userdata"), { recursive: true });
    mkdirSync(this.project);
    const agent = join(import.meta.dirname, "fake-agent.mjs");
    writeFileSync(
      join(this.home, "t3/userdata/settings.json"),
      JSON.stringify({ ...settings, responseStreamingMode: "paragraph", providerInstances: { fake: { driver: "acpRegistry", displayName: "Fake", enabled: true, config: { source: "local", commandPath: process.execPath, commandArgs: [process.env.FAKE_AGENT ?? agent] } } } }),
    );
    stops.push(() => this.stop());
  }

  get #options() {
    // Nothing of the caller's environment, so that no other T3 can be found.
    const env = { HOME: this.home, PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, LANG: "C.UTF-8", T3CODE_TELEMETRY_ENABLED: "false", DO_NOT_TRACK: "1", T3CODE_TELEMETRY_HOST: "http://127.0.0.1:9" };
    return { cwd: this.project, env };
  }

  /** Another host than loopback only where nothing else can reach it, see tests/way. */
  async start(host = "127.0.0.1"): Promise<void> {
    this.port ||= await freePort();
    this.#child = spawn(this.#t3, ["serve", "--host", host, "--port", String(this.port), "--base-dir", join(this.home, "t3"), "--no-browser"], { ...this.#options, stdio: "ignore", detached: true });
    for (let i = 0; ; i++) {
      const up = await fetch(`http://127.0.0.1:${this.port}/.well-known/t3/environment`).then((r) => r.ok, () => false);
      if (up) return;
      if (i > 200) throw new Error("the T3 server did not start");
      await wait(100);
    }
  }

  async stop(): Promise<void> {
    const child = this.#child;
    if (child === null) return;
    this.#child = null;
    // Its agents are in the same group.
    const signal = (s: NodeJS.Signals): void => { try { process.kill(-child.pid!, s); } catch { /* gone */ } };
    signal("SIGTERM");
    await Promise.race([new Promise((r) => child.once("exit", r)), wait(5_000)]);
    signal("SIGKILL");
  }

  async cli(...args: string[]): Promise<string> {
    const { stdout } = await run(this.#t3, [...args, "--base-dir", join(this.home, "t3")], { ...this.#options, timeout: 40_000 });
    return stdout;
  }

  /** The link goes from here to the core and nowhere else. */
  async link(port = this.port, ...scopes: string[]): Promise<string> {
    const out = await this.cli("pair", "--label", "frame-test", ...["orchestration:read", ...scopes].flatMap((s) => ["--scope", s]));
    const found = /https?:\/\/\S*token=[A-Za-z0-9]+/.exec(out)?.[0];
    if (found === undefined) throw new Error("no pairing link");
    const link = new URL(found);
    link.protocol = "http:";
    link.host = `127.0.0.1:${port}`;
    return link.href;
  }

  /** What the fake agent was given and answered. */
  agent(): { prompt?: string; answer?: { outcome?: { outcome: string; optionId?: string }; action?: string; content?: Record<string, unknown> } }[] {
    try {
      return readFileSync(join(this.home, "agent.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }

  /** Ends every login, as its owner can in T3. */
  async revokeAll(): Promise<void> {
    const out = await this.cli("auth", "session", "list", "--json");
    const all = JSON.parse(out.slice(out.search(/[[{]/)));
    for (const s of (Array.isArray(all) ? all : all.sessions) as { sessionId: string }[]) await this.cli("auth", "session", "revoke", s.sessionId);
  }

  addThread(title: string, prompt: string): Promise<string> {
    return this.cli("thread", "start", this.project, prompt, "--title", title, "--provider", "fake", "--model", "default");
  }
}

/**
 * Stands before a server and changes what it says, for answers a real one gives only after weeks or in another version.
 * `rewrite` sees every body that is not part of a socket.
 */
export class Front {
  port = 0;
  rewrite: (path: string, body: string) => string = (_path, body) => body;
  asked: string[] = [];
  /** While shut, what goes that way in a socket is held back. */
  shut = { up: false, down: false };
  #held: [Duplex, Buffer][] = [];
  #sockets = new Set<() => void>();
  #server;

  /** Breaks every socket. What was held back is lost, as in a broken network. */
  cut(): void {
    this.#held = [];
    this.shut = { up: false, down: false };
    for (const drop of this.#sockets) drop();
  }

  constructor(server: T3Server) {
    this.#server = createHttp((req, res) => {
      const path = req.url!.split("?")[0]!;
      this.asked.push(path);
      const { "accept-encoding": _encoding, ...headers } = req.headers;
      const up = request({ host: "127.0.0.1", port: server.port, path: req.url, method: req.method, headers }, (answer) => {
        const parts: Buffer[] = [];
        answer.on("data", (d) => parts.push(d));
        answer.on("end", () => {
          const { "content-length": _length, "transfer-encoding": _transfer, ...rest } = answer.headers;
          res.writeHead(answer.statusCode!, rest).end(this.rewrite(path, Buffer.concat(parts).toString("utf8")));
        });
      });
      up.on("error", () => res.destroy());
      req.pipe(up);
    });
    this.#server.on("upgrade", (req, socket, head) => {
      const up = connect(server.port, "127.0.0.1", () => {
        up.write(`${req.method} ${req.url} HTTP/1.1\r\n${req.rawHeaders.map((h, i) => (i % 2 ? `${h}\r\n` : `${h}: `)).join("")}\r\n`);
        up.write(head);
        const way = (from: Duplex, to: Duplex, name: "up" | "down"): void => void from.on("data", (d: Buffer) => {
          if (this.shut[name]) this.#held.push([to, d]);
          else to.write(d);
        });
        way(socket, up, "up");
        way(up, socket, "down");
        this.#sockets.add(drop);
        up.once("close", () => this.#sockets.delete(drop));
      });
      const drop = (): void => (up.destroy(), void socket.destroy());
      up.on("error", drop).on("close", drop);
      socket.on("error", drop).on("close", drop);
    });
    stops.push(() => { this.#server.close(); this.#server.closeAllConnections(); });
  }

  async start(): Promise<void> {
    this.#server.listen(0, "127.0.0.1");
    await new Promise((r) => this.#server.once("listening", r));
    this.port = (this.#server.address() as { port: number }).port;
  }
}

export class Core {
  readonly dir: string;
  ui!: Ui;
  log = "";
  child!: ChildProcess;
  run = "";
  #args: string[];

  constructor(name: string, ...args: string[]) {
    this.#args = args;
    this.dir = join(root, name);
    stops.push(() => void this.child?.kill("SIGKILL"));
  }

  /** `run` is this start of the app, which the numbers of its actions begin with. */
  async start(run = `run-${randomUUID()}`): Promise<Ui> {
    this.run = run;
    // Node makes a socket pair for a "pipe" and gives the child one end, as the app does.
    this.child = spawn(process.execPath, [need("CORE"), "--state", this.dir, ...this.#args], { stdio: ["ignore", "ignore", "pipe", "pipe"] });
    this.child.stderr!.on("data", (d) => (this.log += d));
    this.ui = new Ui(this.child.stdio[3] as Duplex as Socket, { t: "hello", v: 2, run });
    await this.ui.until("the first list of machines", () => this.ui.of("envs")[0], 20_000);
    return this.ui;
  }

  /** Ends it as a power cut would. */
  async kill(): Promise<void> {
    const gone = new Promise((r) => this.child.once("exit", r));
    this.child.kill("SIGKILL");
    await gone;
  }

  /** Ends the socket, as a crashed app would, and waits for the core to leave by itself. */
  async stop(): Promise<number | null> {
    const gone = new Promise<number | null>((r) => this.child.once("exit", r));
    this.ui.socket.destroy();
    return Promise.race([gone, wait(5_000).then(() => { throw new Error("the core did not stop"); })]);
  }

  async pair(server: T3Server, link?: string) {
    const u = `u${Math.random()}`;
    this.ui.send({ t: "pair", u, url: link ?? (await server.link()) });
    const end = await this.ui.until("the end of pairing", () => this.ui.last("pairing", (p) => p.u === u && (p.step === "done" || p.step === "failed")), 20_000);
    return end;
  }
}

/** Another client of the same server, such as a phone: T3's wire without any of the core. */
export class Phone {
  #socket: WebSocket;
  #waiting = new Map<string, (exit: { _tag: string; value?: unknown; cause?: unknown }) => void>();
  #next = 0;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.addEventListener("message", ({ data }) => {
      for (const m of [JSON.parse(String(data))].flat() as { _tag: string; requestId: string; exit: { _tag: string } }[]) if (m._tag === "Exit") this.#waiting.get(m.requestId)?.(m.exit);
    });
    stops.push(() => socket.close());
  }

  static async connect(server: T3Server, ...scopes: string[]): Promise<Phone> {
    const token = (await server.cli("auth", "session", "issue", "--token-only", "--label", "phone", ...scopes.flatMap((s) => ["--scope", s]))).trim().split("\n").at(-1)!;
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws?orchestrationProtocol=2`, { headers: { authorization: `Bearer ${token}` } } as never);
    await new Promise((r, no) => { socket.addEventListener("open", r, { once: true }); socket.addEventListener("error", no, { once: true }); });
    return new Phone(socket);
  }

  async ask<T = unknown>(tag: string, payload: object): Promise<{ ok: T } | { error: string }> {
    const id = String(++this.#next);
    const exit = new Promise<{ _tag: string; value?: unknown; cause?: unknown }>((done) => this.#waiting.set(id, done));
    this.#socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    const got = await Promise.race([exit, wait(15_000).then(() => { throw new Error(`no answer to ${tag}`); })]);
    return got._tag === "Success" ? { ok: got.value as T } : { error: JSON.stringify(got.cause) };
  }
  do(command: object): Promise<{ ok: unknown } | { error: string }> {
    return this.ask("orchestration.dispatchCommand", { commandId: randomUUID(), ...command });
  }
  async thread(threadId: string): Promise<Projection> {
    const [records, items] = await Promise.all([["runs", "runtimeRequests", "plans"], ["messages", "turnItems"]].map((fields) => this.ask<Projection>("orchestration.getThreadProjection", { threadId, acceptPrunedOffWindowMessages: true, fields })));
    if (!("ok" in records!) || !("ok" in items!)) throw new Error(JSON.stringify([records, items]).slice(0, 500));
    return { ...records.ok, messages: items.ok.messages, turnItems: items.ok.turnItems };
  }
}
type Row = Record<string, unknown> & { id: string; status: string };
export interface Projection {
  thread: Record<string, unknown>;
  runs: Row[];
  runtimeRequests: Row[];
  plans: Row[];
  messages: (Row & { text: string })[];
  turnItems: Row[];
}
export { until };
