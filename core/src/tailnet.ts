/**
 * Tailscale inside this app, for machines that are only reachable through it: the official programs under ~/3t/tailscale, in
 * userspace networking, so without root and without any change to the headset's own network.
 *
 * There is no proxy port. Tailscale's own proxy would listen on loopback without a password, for every program and every web page
 * on the headset. Instead connections are made through tailscaled's local API, a socket in a folder that only this user can open
 * (it is what `tailscale nc` uses). Only the tailnet's own addresses go this way.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { request } from "node:http";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { connect as connectTls } from "node:tls";
import { privateDir, readPrivate, writePrivate } from "./files.ts";
import { type Log, nameOf } from "./log.ts";

export type TailnetState = "missing" | "off" | "starting" | "sign_in" | "approve" | "on" | "failed";
export interface TailnetStatus {
  state: TailnetState;
  /** Where its owner signs this headset in. */
  url?: string;
  /** This headset's name in the tailnet. */
  name?: string;
  text?: string;
}

const TAILNET = new BlockList();
TAILNET.addSubnet("100.64.0.0", 10, "ipv4");
TAILNET.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

/** The addresses that Tailscale gives out. Nothing else may take this way. */
export function isTailnetHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  // The list also knows an IPv4 address inside an IPv6 one.
  return h.endsWith(".ts.net") || (isIP(h) !== 0 && TAILNET.check(h, isIP(h) === 6 ? "ipv6" : "ipv4"));
}

/** What Node's own fetch and WebSocket take as `dispatcher`. */
interface Dispatcher { close(): Promise<void> }
type Connector = (o: { hostname: string; port: string; protocol: string; servername?: string }, done: (e: Error | null, socket: Duplex | null) => void) => void;

/** Node does not export the class, only an instance of it, once fetch has been touched. */
function agentWith(connect: Connector): Dispatcher {
  void globalThis.Response;
  const mine = (globalThis as Record<symbol, unknown>)[Symbol.for("undici.globalDispatcher.1")] as { constructor: new (o: object) => Dispatcher };
  return new mine.constructor({ connect });
}

/** From tailscaled's status. Everything is checked for: it is another program's answer. */
interface Status { BackendState?: string; AuthURL?: string; Self?: { DNSName?: string; HostName?: string } }

const SOON = 1_000;
const SELDOM = 10_000;
const CONNECT_MS = 15_000;
/** After it stopped by itself. */
const AGAIN_MS = 30_000;

export interface TailnetOptions {
  /** Holds bin/tailscaled and bin/tailscale, and everything they write. */
  dir: string;
  /** This headset's name in the tailnet, before its owner changes it. */
  name: string;
  log: Log;
  changed(status: TailnetStatus): void;
}

export class Tailnet {
  #o: TailnetOptions;
  #status: TailnetStatus;
  #wanted = false;
  #daemon: ChildProcess | null = null;
  #up: ChildProcess | null = null;
  #timer: NodeJS.Timeout | undefined;
  /** Rises with each start and stop: what belongs to an earlier one no longer counts. */
  #round = 0;
  #agent: Dispatcher | undefined;
  /** The last one has let go of its socket. */
  #ended: Promise<unknown> = Promise.resolve();

  constructor(o: TailnetOptions) {
    this.#o = o;
    this.#status = { state: this.#installed() ? "off" : "missing" };
    if (this.#installed() && this.#remembered()) this.set(true);
  }

  get status(): TailnetStatus {
    return this.#status;
  }

  /** Turns it on or off, also for the next start. Off ends the program; the sign-in is kept on the disk. */
  set(on: boolean): void {
    if (!this.#installed()) return this.#say({ state: "missing" });
    try {
      writePrivate(join(privateDir(this.#o.dir), "wanted.json"), JSON.stringify({ on }));
    } catch (e) {
      this.#o.log(`tailscale: the choice was not saved (${nameOf(e)})`);
    }
    if (on && this.#wanted && this.#status.state !== "failed") return;
    this.close();
    if (!on) return this.#say({ state: "off" });
    this.#wanted = true;
    this.#say({ state: "starting" });
    void this.#start(this.#round);
  }

  close(): void {
    this.#round++;
    this.#wanted = false;
    clearTimeout(this.#timer);
    this.#up?.kill("SIGKILL");
    // Asked, it gives up its connections and its socket. It dies with the core in any case.
    const old = this.#daemon;
    if (old !== null && old.exitCode === null && old.signalCode === null && old.pid !== undefined) {
      const force = setTimeout(() => old.kill("SIGKILL"), 3_000);
      this.#ended = new Promise((done) => old.once("exit", () => (clearTimeout(force), done(null))));
      old.kill("SIGTERM");
    }
    this.#up = this.#daemon = null;
  }

  /**
   * `fetch` that reaches the tailnet's addresses through Tailscale and all others as always. It follows no redirect: T3 sends none, and
   * the machine that answers would choose what this headset asks next, on its own loopback, at home or in the tailnet.
   */
  readonly fetch: typeof globalThis.fetch = (input, init) => {
    const { hostname } = new URL(input instanceof Request ? input.url : input);
    const dispatcher = this.dispatcherFor(hostname);
    return globalThis.fetch(input, { ...init, redirect: "error", ...(dispatcher === undefined ? {} : { dispatcher }) } as RequestInit);
  };

  /**
   * For Node's fetch and WebSocket. Undefined: go directly. Where Tailscale is installed, a tailnet address never goes directly,
   * not even while Tailscale is off: whoever runs the Wi-Fi could answer for it.
   */
  dispatcherFor(host: string): Dispatcher | undefined {
    if (this.#status.state === "missing" || !isTailnetHost(host)) return undefined;
    return (this.#agent ??= agentWith((o, done) => {
      const port = Number(o.port) || (o.protocol === "https:" ? 443 : 80);
      this.connect(o.hostname, port, o.protocol === "https:").then((s) => done(null, s), (e: Error) => done(e, null));
    }));
  }

  /** A connection to a tailnet address. With `secure` the certificate must be the host's own, as in any other connection. */
  async connect(hostname: string, port: number, secure: boolean): Promise<Duplex> {
    const host = hostname.replace(/^\[|\]$/g, "");
    if (!isTailnetHost(host)) throw new Error("not a tailnet address");
    if (this.#status.state !== "on") throw new Error(`Tailscale is ${this.#status.state}`);
    const raw = await this.#dial(host, port);
    if (!secure) return raw;
    return new Promise((done, fail) => {
      const socket = connectTls({ socket: raw, servername: host, ALPNProtocols: ["http/1.1"] });
      const late = setTimeout(() => socket.destroy(new Error("timed out")), CONNECT_MS);
      socket.once("secureConnect", () => (clearTimeout(late), socket.off("error", fail), done(socket)));
      socket.once("error", (e) => (clearTimeout(late), raw.destroy(), fail(e)));
    });
  }

  // ------------------------------------------------------------------------------------------------------------ programs

  #path(name: string): string {
    return join(this.#o.dir, name);
  }

  #installed(): boolean {
    try {
      for (const name of ["bin/tailscaled", "bin/tailscale"]) accessSync(this.#path(name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  #remembered(): boolean {
    try {
      return (JSON.parse(readPrivate(this.#path("wanted.json")) ?? "{}") as { on?: unknown }).on === true;
    } catch {
      return false;
    }
  }

  #say(status: TailnetStatus): void {
    if (JSON.stringify(status) === JSON.stringify(this.#status)) return;
    if (status.state !== this.#status.state) this.#o.log(`tailscale: ${status.state}`);
    this.#status = status;
    this.#o.changed(status);
  }

  #spawn(name: string, args: string[]): ChildProcess {
    const env = {
      HOME: this.#o.dir, PATH: "/usr/bin:/bin", LANG: "C.UTF-8",
      // No log of what this headset connects to for Tailscale's makers, and no request to the router to open a port.
      TS_NO_LOGS_NO_SUPPORT: "true", TS_DISABLE_PORTMAPPER: "true",
    };
    // setpriv has the kernel end it when the core dies, however the core dies.
    return spawn("/usr/bin/setpriv", ["--pdeathsig", "KILL", "--no-new-privs", this.#path(name), ...args], { cwd: this.#o.dir, env, stdio: "ignore" });
  }

  #fail(round: number, text: string): void {
    if (round !== this.#round) return;
    this.close();
    this.#say({ state: "failed", text });
    this.#timer = setTimeout(() => this.set(true), AGAIN_MS);
  }

  async #start(round: number): Promise<void> {
    await this.#ended;
    if (round !== this.#round) return;
    // One of an earlier core dies with it, but not in the same moment.
    for (let i = 0; i < 30 && (await this.#read()) !== undefined; i++) await new Promise((r) => setTimeout(r, 100));
    if (round !== this.#round) return;
    const daemon = this.#spawn("bin/tailscaled", ["--tun=userspace-networking", `--statedir=${this.#path("state")}`, `--socket=${this.#path("sock")}`, "--port=0", "--no-logs-no-support"]);
    this.#daemon = daemon;
    const over = (): void => this.#fail(round, "Tailscale stopped");
    daemon.once("error", over).once("exit", over);
    for (let i = 0; i < 50 && round === this.#round && (await this.#read()) === undefined; i++) await new Promise((r) => setTimeout(r, 100));
    if (round !== this.#round) return;
    this.#signIn(round);
    void this.#watch(round);
  }

  /** `tailscale up` sets every rule anew, whatever was set before, and asks for a sign-in only when there is none. */
  #signIn(round: number): void {
    const up = this.#spawn("bin/tailscale", [
      `--socket=${this.#path("sock")}`, "up", "--reset", "--shields-up", "--ssh=false", "--accept-routes=false", "--exit-node=", "--accept-dns=false",
      `--hostname=${this.#o.name}`,
    ]);
    this.#up = up;
    up.once("error", () => {}).once("exit", (code) => {
      if (this.#up !== up) return;
      this.#up = null;
      if (code !== 0) this.#fail(round, "Tailscale could not be set up");
    });
  }

  async #watch(round: number, missed = 0): Promise<void> {
    const status = await this.#read();
    if (round !== this.#round) return;
    if (missed >= 5) return this.#fail(round, "Tailscale does not answer");
    if (status !== undefined) {
      const next = said(status);
      if (next.state === "sign_in" && this.#status.state === "on") this.#signIn(round);
      this.#say(next);
    }
    this.#timer = setTimeout(() => void this.#watch(round, status === undefined ? missed + 1 : 0), status !== undefined && this.#status.state === "on" ? SELDOM : SOON);
  }

  // ----------------------------------------------------------------------------------------------------------- local API

  #ask(method: string, path: string, headers: Record<string, string> = {}) {
    return request({ socketPath: this.#path("sock"), host: "local-tailscaled.sock", method, path: `/localapi/v0/${path}`, headers });
  }

  #read(): Promise<Status | undefined> {
    return new Promise((done) => {
      const ask = this.#ask("GET", "status?peers=false");
      ask.setTimeout(3_000, () => ask.destroy());
      ask.once("error", () => done(undefined)).once("response", (r) => {
        let text = "";
        r.setEncoding("utf8").on("data", (d: string) => (text += text.length < 1_000_000 ? d : "")).once("error", () => done(undefined)).once("end", () => {
          try {
            done(JSON.parse(text) as Status);
          } catch {
            done(undefined);
          }
        });
      });
      ask.end();
    });
  }

  #dial(host: string, port: number): Promise<Duplex> {
    return new Promise((done, fail) => {
      const ask = this.#ask("POST", "dial", { Connection: "upgrade", Upgrade: "ts-dial", "Dial-Host": host, "Dial-Port": String(port) });
      const late = setTimeout(() => ask.destroy(new Error("timed out")), CONNECT_MS);
      ask.once("error", (e) => (clearTimeout(late), fail(e)));
      ask.once("response", (r) => (clearTimeout(late), r.resume(), fail(new Error("not reachable in the tailnet"))));
      ask.once("upgrade", (_r, socket, head) => {
        clearTimeout(late);
        if (head.length > 0) socket.unshift(head);
        done(socket);
      });
      ask.end();
    });
  }
}

function said(s: Status): TailnetStatus {
  const name = String(s.Self?.DNSName || s.Self?.HostName || "").replace(/\.$/, "");
  switch (s.BackendState) {
    case "Running": return { state: "on", ...(name === "" ? {} : { name }) };
    case "NeedsMachineAuth": return { state: "approve" };
    case "NeedsLogin": {
      const url = typeof s.AuthURL === "string" && /^https:\/\/[\x21-\x7e]{1,500}$/.test(s.AuthURL) ? s.AuthURL : undefined;
      return url === undefined ? { state: "starting" } : { state: "sign_in", url };
    }
    default: return { state: "starting" };
  }
}
