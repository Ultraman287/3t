/**
 * The core: T3's client-runtime behind a line of JSON. The app starts it with one end of a socket pair as descriptor 3:
 *
 *   node core.mjs --state DIR [--label NAME] [--act none|all|thread:ID[,ID]] [--only PROJECT] [--tailscale DIR]
 *   node core.mjs --state DIR --dev-socket PATH      development only: listens on a socket that any program of this user can open
 */
import { initializeGT } from "gt-i18n";
import { chmodSync, fstatSync, rmSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { parseArgs } from "node:util";
import { Allowed } from "./acts.ts";
import { privateDir } from "./files.ts";
import { lockFolder } from "./lock.ts";
import { nameOf, stderrLog as log } from "./log.ts";
import { encodeLine } from "./protocol.ts";
import { Server } from "./server.ts";
import { T3Client } from "./t3/client.ts";

const { values: o } = parseArgs({ options: { state: { type: "string" }, label: { type: "string", default: "Steam Frame" }, act: { type: "string", default: "none" }, only: { type: "string" }, tailscale: { type: "string" }, "dev-socket": { type: "string" } } });
const allowed = Allowed.parse(o.act);
if (o.state === undefined || allowed === undefined) {
  process.stderr.write("usage: core --state DIR [--label NAME] [--act none|all|thread:ID[,ID]] [--only PROJECT] [--tailscale DIR] [--dev-socket PATH]\n");
  process.exit(2);
}
// Files made anywhere in this process are for this user only.
process.umask(0o077);

let client: T3Client | undefined;
let server: Server | undefined;
let leaving = false;
function leave(code: number, reason: "stopping" | "crash"): void {
  if (leaving) return;
  leaving = true;
  server?.stop(reason);
  client?.stop();
  log(`stopped (${reason})`);
  // Gives the goodbye time to leave the buffer.
  setTimeout(() => process.exit(code), 50);
}
process.on("SIGTERM", () => leave(0, "stopping"));
process.on("SIGINT", () => leave(0, "stopping"));
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (e: unknown) => {
    log(`${event}: ${nameOf(e)}`);
    leave(1, "crash");
  });
}

const dev = o["dev-socket"];
if (dev === undefined) {
  try {
    if (!fstatSync(3).isSocket()) throw new Error();
  } catch {
    log("descriptor 3 is not a socket");
    process.exit(2);
  }
}

// T3's messages go through its translation library, which throws until it knows a language.
void initializeGT({ defaultLocale: "en", locales: ["en"] });
const app = dev === undefined ? new Socket({ fd: 3, readable: true, writable: true }) : undefined;

/** The client, or why there can be none, in words for a person. */
async function begin(state: string): Promise<T3Client | string> {
  try {
    const dir = privateDir(state);
    if (!(await lockFolder(dir))) return "Another copy of this app is running";
    return await T3Client.start({ dir, label: o.label, log, allowed: allowed!, only: o.only, tailscale: o.tailscale });
  } catch (e) {
    return `Its folder on this headset cannot be used (${nameOf(e)})`;
  }
}

const started = await begin(o.state);
if (typeof started === "string") {
  log(`not started: ${started}`);
  leaving = true;
  // Without a word the app would start one core after another and could not tell the person why.
  app?.on("error", () => {});
  app?.end(encodeLine("core", { t: "bye", reason: "crash", text: started }));
  setTimeout(() => process.exit(1), 200);
} else {
  client = started;
  server = new Server(client, log);
  if (app !== undefined) server.serve(app, () => leave(0, "stopping"));
  else {
    rmSync(dev!, { force: true });
    createServer((socket) => server!.serve(socket)).listen(dev, () => chmodSync(dev!, 0o600));
    log("development socket open");
  }
  log(`started in ${Math.round(performance.now())} ms`);
}
