/** A new headset pairs by looking at T3's code. See run.sh. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { root, stopAll, T3Server } from "../../core/test/live/rig.ts";
import { BUTTON, LAST, NOWHERE, Person, SCAN } from "../whole/aim.ts";
import { Run } from "../whole/app.ts";

const server = new T3Server("desk");
before(async () => {
  // Reachable from "elsewhere", as a real one is; this network has no elsewhere.
  await server.start("0.0.0.0");
  await server.cli("project", "add", server.project);
});
after(stopAll);

/** The modules of the code that `t3 pair` draws with half blocks, dark on light or light on dark. */
function modules(drawn: string): string[] {
  const lines = drawn.split("\n").map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")).filter((l) => /[█▀▄]/.test(l) && /^[\s█▀▄]+$/.test(l));
  const width = Math.max(...lines.map((l) => l.length));
  const rows = lines.flatMap((l) => ["█▀", "█▄"].map((dark) => [...l.padEnd(width)].map((c) => (dark.includes(c) ? "#" : ".")).join("")));
  // Down to the code itself.
  const used = rows.filter((r) => r.includes("#"));
  const left = Math.min(...used.map((r) => r.indexOf("#")));
  const right = Math.max(...used.map((r) => r.lastIndexOf("#")));
  return used.map((r) => r.slice(left, right + 1));
}

test("scan, look at the address, press, paired", async () => {
  const drawn = await server.cli("pair", "--label", "frame-test", "--scope", "orchestration:read");
  const rows = modules(drawn);
  assert.equal(rows.length, rows[0]!.length, "a square code");
  mkdirSync(join(root, "qr"));
  writeFileSync(join(root, "qr/code"), `real\n${rows.join("\n")}\n`);
  const picture = join(root, "qr/room.pgm");
  execFileSync(process.env.QR_TEST!, ["--picture", picture, join(root, "qr/code")]);
  const person = new Person().wait(3_000).choose(BUTTON).picture("ways").choose(SCAN).look(NOWHERE).wait(1_500).picture("found").choose(LAST).look(NOWHERE).wait(5_000).picture("paired");
  const run = new Run(join(root, "app"), "scan", person, { watched: true }, { T3_SIM_QR: picture, LD_LIBRARY_PATH: process.env.ZXING_LIB ?? "" });
  assert.equal(await run.done, 0, run.output);
  assert.equal(run.asked().filter((m) => m.t === "pair").length, 1);
  assert.ok(run.said().some((m) => m.t === "pairing" && m.step === "done"), JSON.stringify(run.said().filter((m) => m.t === "pairing")));
  assert.ok(run.said().some((m) => m.t === "env" && m.item.phase === "online"));
  assert.ok(readFileSync(join(root, "app/state/core/catalog.json"), "utf8").includes(`http://192.0.2.2:${server.port}`));
  assert.ok(!run.output.includes("token=") && !readFileSync(join(root, "app/state/live.json"), "utf8").includes("token="));
  console.log(run.report());
});
