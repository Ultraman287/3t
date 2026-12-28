/** core/src/proxy-main.ts with an internet of its own: every name is one public address, and that address is a server in here. */
import { createServer as http } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { type Address, publicProxy } from "../../core/src/proxy.ts";

const BIG = Buffer.alloc(8 << 20);
const web = http((q, s) => { if (q.url === "/big") return void s.writeHead(200, { "access-control-allow-origin": "*" }).end(BIG); q.resume().on("end", () => s.end()); if (q.url!.startsWith("/x.svg")) s.writeHead(200, { "content-type": "image/svg+xml", "access-control-allow-origin": "*" }).end('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'); });
await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
/** A name server that never answers for some names. The proxy gives up on those by itself. */
let waiting = 0;
const lookup = async (host: string, over: AbortSignal): Promise<Address[]> => {
  if (!host.startsWith("slow")) return [{ address: "1.1.1.1", family: 4 }];
  waiting++;
  await new Promise<void>((r) => (over.aborted ? r() : over.addEventListener("abort", () => r(), { once: true })));
  waiting--;
  throw new Error("ENOTFOUND");
};
const open = new Set<import("node:net").Socket>(); let n = 0;
const proxy = publicProxy({ lookup, connect: () => (n++, connect((web.address() as AddressInfo).port, "127.0.0.1")) });
proxy.on("connection", (s) => open.add(s.on("close", () => open.delete(s)))).listen({ fd: 3 });
setInterval(() => console.error(`# proxy: ${n} connections, ${waiting} names wait`), 5_000).unref();
process.stdin.on("error", () => process.exit(0)).on("close", () => process.exit(0)).on("data", (said: Buffer) => { open.forEach((s) => s.destroy()); if (said.includes("n")) proxy.renew(); });
