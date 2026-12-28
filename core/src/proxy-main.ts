/**
 * The proxy as a process, one for each run of the browser (shim/web.c starts it):
 *
 *   node proxy.mjs     descriptor 3: a listening socket that only the browser can reach; standard input: held open by the app
 *
 * A byte on standard input cuts every open connection: a file a page waits for has then failed, and the page can go on. An `n` also says
 * that a new page begins, which owes nothing for the one before.
 * The end of standard input means that the app is gone, also after `kill -9`.
 */
import { publicProxy } from "./proxy.ts";

const open = new Set<import("node:net").Socket>();
const proxy = publicProxy();
proxy
  .on("error", () => process.exit(1))
  .on("connection", (s) => open.add(s.on("close", () => open.delete(s))))
  .listen({ fd: 3 });
process.stdin
  .on("error", () => process.exit(0))
  .on("close", () => process.exit(0))
  .on("data", (said: Buffer) => {
    open.forEach((s) => s.destroy());
    if (said.includes("n")) proxy.renew();
  });
