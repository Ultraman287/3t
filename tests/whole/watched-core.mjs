/**
 * Stands between the app and the real core and writes down what passes, one line each: "< " from the app, "> " from the core.
 *   node watched-core.mjs PROGRAM LOG [ARG...]      with the app's socket as descriptor 3, as the core has it
 * Pairing links are not written.
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { Socket } from "node:net";

const [program, log, ...args] = process.argv.slice(2);
const app = new Socket({ fd: 3, readable: true, writable: true });
const child = spawn(program, args, { stdio: ["ignore", "inherit", "inherit", "pipe"] });
const core = child.stdio[3];

function pass(from, to, mark) {
  let held = "";
  from.on("data", (bytes) => {
    if (!to.write(bytes)) {
      // A slow reader must be felt by the writer, or flow control would not be tested.
      from.pause();
      to.once("drain", () => from.resume());
    }
    const lines = (held + bytes.toString("latin1")).split("\n");
    held = lines.pop();
    for (const line of lines) appendFileSync(log, `${Date.now()} ${mark} ${Buffer.from(line, "latin1").toString("utf8").replace(/"url":"[^"]*#token[^"]*"/, '"url":"(link)"')}\n`);
  });
  from.on("error", () => {});
  from.on("close", () => to.destroy());
}
pass(app, core, "<");
pass(core, app, ">");
child.on("exit", (code) => process.exit(code ?? 1));
