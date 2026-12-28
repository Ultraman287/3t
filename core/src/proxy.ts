/**
 * The only way out for web pages: a SOCKS5 proxy that reaches public addresses on ports 80 and 443 and nothing else.
 * After T3's own `apps/server/src/htmlRender/publicProxy.ts`, and stricter: an allow-list for IPv6, whole local subnets, limits.
 *
 * It runs in a process of its own (`proxy-main.ts`), so a busy page cannot stall the core and nothing here is near a login.
 * The browser gets a listening socket and no network. Everything a client sends is hostile.
 */
import { Resolver } from "node:dns/promises";
import { BlockList, connect as netConnect, createServer, isIP, type Server, type Socket } from "node:net";
import { networkInterfaces as osInterfaces } from "node:os";

const PORTS = [80, 443];

export const PROXY_LIMITS = {
  /** Chrome itself opens at most 32 through one proxy. */
  connections: 64,
  /** From the first byte to the finished request, for a name, and for a connection. */
  helloMs: 10_000,
  lookupMs: 10_000,
  connectMs: 10_000,
  /** Without a byte either way; and in all. */
  idleMs: 120_000,
  lifeMs: 900_000,
  /** Bytes both ways, over all connections: this many at once, and this many more each second. */
  burst: 256 * 1024 * 1024,
  perSecond: 256 * 1024,
} as const;

const HIDDEN_V4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
  ["168.63.129.16", 32], // Azure's metadata service, in public space
] as const) HIDDEN_V4.addSubnet(network, prefix, "ipv4");

/** Of IPv6 only global unicast is public, and parts of that carry IPv4 addresses, are for documents or are not routed. */
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
const HIDDEN_V6 = new BlockList();
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) HIDDEN_V6.addSubnet(network, prefix, "ipv6");
/** Networks with IPv6 only reach IPv4 through this prefix. */
const NAT64 = new BlockList();
NAT64.addSubnet("64:ff9b::", 96, "ipv6");

type Interfaces = typeof osInterfaces;

/** The networks this device is part of: with IPv6, even the neighbours at home have global addresses. */
function ownNetworks(interfaces: Interfaces): BlockList {
  const own = new BlockList();
  for (const i of Object.values(interfaces()).flat()) {
    if (!i) continue;
    const type = i.family === "IPv6" ? "ipv6" : "ipv4";
    own.addAddress(i.address, type);
    const prefix = Number(i.cidr?.split("/")[1]);
    // An address from DHCPv6 comes alone, as a /128. Its network is a /64 like every other. Not so ::1: the /64 around it has all of IPv4.
    const wide = type === "ipv6" && GLOBAL_V6.check(i.address, type) ? Math.min(prefix, 64) : prefix;
    if (prefix > 0) own.addSubnet(i.address, wide, type);
  }
  return own;
}

/** The last 32 bits of an IPv6 address as IPv4. */
function embedded(address: string): string {
  const dotted = /:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (dotted) return dotted[1]!;
  // The URL parser writes the one canonical form, in groups of hex digits.
  const [head = "", tail] = new URL(`http://[${address}]/`).hostname.slice(1, -1).split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  const [high, low] = groups.slice(-2).map((g) => Number.parseInt(g, 16)) as [number, number];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export function isPublic(address: string, interfaces: Interfaces = osInterfaces): boolean {
  const family = isIP(address);
  if (family === 0 || address.includes("%")) return false;
  const type = family === 6 ? "ipv6" : "ipv4";
  if (ownNetworks(interfaces).check(address, type)) return false;
  if (family === 4) return !HIDDEN_V4.check(address, type);
  if (NAT64.check(address, type)) return isPublic(embedded(address), interfaces);
  return GLOBAL_V6.check(address, type) && !HIDDEN_V6.check(address, type);
}

/**
 * Names that only mean something at home or in a tailnet. They are not even looked up: which of them have an answer would tell a page
 * what machines there are.
 */
export function isLocalName(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return !name.includes(".") || /\.(?:local|localhost|localdomain|lan|home|internal|intranet|private|corp|arpa|test|onion|ts\.net)$/.test(name);
}

export interface Address { address: string; family: number }

export interface ProxyOptions {
  limits?: Partial<Record<keyof typeof PROXY_LIMITS, number>>;
  // For tests.
  lookup?: (host: string, over: AbortSignal) => Promise<Address[]>;
  connect?: (addresses: Address[], port: number) => Socket;
  interfaces?: Interfaces;
}

/**
 * Not the system's `getaddrinfo`: that has four threads, cannot be stopped, and names that nobody waits for any more would hold up those
 * of the next page. A resolver for each name, so that one can be given up alone and a change of network is noticed.
 */
async function lookupAll(host: string, over: AbortSignal): Promise<Address[]> {
  const resolver = new Resolver({ timeout: 2_500, tries: 3 });
  const stop = (): void => resolver.cancel();
  over.addEventListener("abort", stop);
  try {
    const [six, four] = await Promise.allSettled([resolver.resolve6(host), resolver.resolve4(host)]);
    const found = [[six, 6], [four, 4]] as const;
    return found.flatMap(([r, family]) => (r.status === "fulfilled" ? r.value.map((address) => ({ address, family })) : []));
  } finally {
    over.removeEventListener("abort", stop);
  }
}

/** Tries the given addresses and no other: the name is not looked up again, so an answer that changes meanwhile changes nothing. */
const connectTo = (addresses: Address[], port: number): Socket =>
  netConnect({
    host: "checked.invalid", port, autoSelectFamily: true,
    lookup: (_host, options, done) => (options.all ? done(null, addresses) : done(null, addresses[0]!.address, addresses[0]!.family)),
  });

/** Until `over`, whether or not the work itself listens to it. */
const until = <T>(over: AbortSignal, work: Promise<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    const stop = (): void => reject(new Error("given up"));
    over.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => over.removeEventListener("abort", stop));
  });

type Request = { command: number; host: string; port: number; rest: Buffer };

/** RFC 1928. Undefined: not a request. */
function readRequest(d: Buffer): Request | "short" | undefined {
  if (d.length < 5) return "short";
  if (d[0] !== 5 || d[2] !== 0) return undefined;
  const end = d[3] === 1 ? 10 : d[3] === 3 ? 7 + d[4]! : d[3] === 4 ? 22 : -1;
  if (end < 0) return undefined;
  if (d.length < end) return "short";
  const host = d[3] === 1 ? [...d.subarray(4, 8)].join(".")
    : d[3] === 3 ? d.toString("latin1", 5, 5 + d[4]!)
    : Array.from({ length: 8 }, (_, i) => d.readUInt16BE(4 + i * 2).toString(16)).join(":");
  return { command: d[1]!, host, port: d.readUInt16BE(end - 2), rest: d.subarray(end) };
}

const reply = (code: number): Buffer => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
const NOT_ALLOWED = 2;
const UNREACHABLE = 4;
const NOT_SUPPORTED = 7;

/** A client sends at most this much before it has its answer. */
const EARLY = 64 * 1024;

export interface PublicProxy extends Server {
  /** Another page: it has all of the bytes to itself. */
  renew(): void;
}

export function publicProxy(o: ProxyOptions = {}): PublicProxy {
  const limits = { ...PROXY_LIMITS, ...o.limits };
  const lookup = o.lookup ?? lookupAll;
  const connect = o.connect ?? connectTo;
  const interfaces = o.interfaces ?? osInterfaces;

  let left: number = limits.burst;
  let filledAt = performance.now();
  const spend = (bytes: number): boolean => {
    const now = performance.now();
    left = Math.min(limits.burst, left + ((now - filledAt) / 1000) * limits.perSecond);
    filledAt = now;
    const enough = left >= bytes;
    // Never below nothing: a debt would be paid by whatever comes next.
    left = enough ? left - bytes : 0;
    return enough;
  };

  /** Every address of the name must be public: one that also has a private one is somebody's trick. */
  const checked = async (host: string, over: AbortSignal): Promise<Address[] | undefined> => {
    const family = isIP(host);
    if (family === 0 && isLocalName(host)) return undefined;
    const found = family !== 0 ? [{ address: host, family }] : await until(over, lookup(host, over));
    return found.length > 0 && found.every((a) => isPublic(a.address, interfaces)) ? found : undefined;
  };

  const server = createServer((client) => {
    client.on("error", () => client.destroy());
    const over = setTimeout(() => client.destroy(), limits.lifeMs);
    client.on("close", () => clearTimeout(over));
    client.setTimeout(limits.helloMs, () => client.destroy());

    const refuse = (code: number): void => void client.end(reply(code), () => client.destroy());

    const serve = async (r: Request): Promise<void> => {
      const looking = new AbortController();
      const stop = (): void => looking.abort();
      const late = setTimeout(stop, limits.lookupMs);
      client.once("close", stop);
      const addresses = await checked(r.host, looking.signal).catch(() => null);
      clearTimeout(late);
      client.off("close", stop);
      if (client.destroyed) return;
      if (!addresses) return refuse(addresses === null ? UNREACHABLE : NOT_ALLOWED);
      const upstream = connect(addresses, r.port);
      const slow = setTimeout(() => upstream.destroy(), limits.connectMs);
      let connected = false;
      client.on("close", () => upstream.destroy());
      upstream.on("error", () => upstream.destroy());
      upstream.on("close", () => {
        clearTimeout(slow);
        if (connected) client.destroySoon(); else refuse(UNREACHABLE);
      });
      upstream.once("connect", () => {
        clearTimeout(slow);
        connected = true;
        const count = (d: Buffer): void => {
          client.setTimeout(limits.idleMs);
          if (!spend(d.length)) client.destroy();
        };
        client.off("data", onEarly).on("data", count);
        upstream.on("data", count);
        client.write(reply(0));
        const first = Buffer.concat([r.rest, ...early]);
        if (!spend(first.length)) return void client.destroy();
        upstream.write(first);
        client.pipe(upstream);
        upstream.pipe(client);
      });
    };

    // While the connection is made. It goes on being read, because only so is it noticed when the client gives up.
    const early: Buffer[] = [];
    let waiting = 0;
    const onEarly = (d: Buffer): void => {
      early.push(d);
      if ((waiting += d.length) > EARLY) client.destroy();
    };

    let data = Buffer.alloc(0);
    let greeted = false;
    const onData = (d: Buffer): void => {
      data = Buffer.concat([data, d]);
      if (data.length > EARLY) return void client.destroy();
      if (!greeted) {
        if (data[0] === 5 && (data.length < 2 || data.length < 2 + data[1]!)) return;
        // 0: no password.
        if (data[0] !== 5 || !data.subarray(2, 2 + data[1]!).includes(0)) return void client.end(Buffer.from([5, 0xff]));
        data = data.subarray(2 + data[1]!);
        greeted = true;
        client.write(Buffer.from([5, 0]));
      }
      const request = readRequest(data);
      if (request === "short") return;
      client.off("data", onData).on("data", onEarly);
      client.setTimeout(limits.lookupMs + limits.connectMs + 1_000);
      if (request?.command !== 1) return refuse(NOT_SUPPORTED);
      if (!PORTS.includes(request.port)) return refuse(NOT_ALLOWED);
      void serve(request);
    };
    client.on("data", onData);
  });
  server.maxConnections = limits.connections;
  return Object.assign(server, { renew: (): void => void (left = limits.burst) });
}
