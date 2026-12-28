/**
 * Ten minutes (or MINUTES) of the whole app with a thread that never stops writing. Prints memory, open files and processes
 * every 30 s, then the app's own report. It judges nothing: memory that levels off is good, a steady climb is a leak.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { root, stopAll, T3Server } from "../../core/test/live/rig.ts";
import { until, wait } from "../../core/test/ui.ts";
import { Person } from "../whole/aim.ts";
import { childrenOf, memoryOf, Run } from "../whole/app.ts";
import { Owner } from "../whole/owner.ts";

const minutes = Number(process.env.MINUTES ?? 10);
const server = new T3Server("soak");
try {
  await server.start();
  await server.cli("project", "add", server.project);
  const id = (await server.addThread("Soak", "words 5 gap 5")).trim();
  const owner = await Owner.of(server);
  // Pairs first, so that the long run starts as an ordinary one. The link goes through standard input, never an argument.
  const { Core } = await import("../../core/test/live/rig.ts");
  const first = new Core("soak-app/state/core");
  await first.start();
  const paired = await first.pair(server);
  if (paired.step !== "done") throw new Error(`pairing: ${paired.reason}`);
  await wait(1_500);
  await first.stop();

  // Opens the only card, goes back, and opens it again, twice a minute.
  const steps = ["0 gaze=0,0"];
  for (let t = 4_000; t < minutes * 60_000 - 5_000; t += 30_000) {
    steps.push(`${t} gaze=-28,13`, `${t + 500} down=select`, `${t + 550} down=`, `${t + 900} gaze=0,0`, `${t + 9_000} scroll=1`, `${t + 11_000} scroll=0`, `${t + 25_000} down=back`, `${t + 25_050} down=`);
  }
  steps.push(`${minutes * 60_000} gaze=0,0`);
  const run = new Run(join(root, "soak-app"), "soak", { trace: () => `${steps.join("\n")}\n` } as Person, {});
  const core = await until("the core", () => childrenOf(run.child.pid!)[0]);
  let over = false;
  void run.done.then(() => (over = true));
  const files = (pid: number): number => readdirSync(`/proc/${pid}/fd`).length;
  const cpu = (pid: number): number => { const f = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /, "").split(" "); return (Number(f[11]) + Number(f[12])) / 100; };
  const began = Date.now();
  for (let n = 0; !over; n++) {
    // About 200 words in 25 s, so that one answer follows the other.
    if (n % 6 === 0) await owner.send(id, "words 500 gap 50").catch(() => {});
    if (n % 6 === 1) {
      const now = childrenOf(run.child.pid!);
      console.log(`${Math.round((Date.now() - began) / 1000)} s: app ${memoryOf(run.child.pid!)} MiB ${files(run.child.pid!)} fds ${cpu(run.child.pid!)} s cpu; core ${memoryOf(now[0]!)} MiB ${files(now[0]!)} fds ${cpu(now[0]!)} s cpu; same core: ${now[0] === core}`);
    }
    await wait(5_000);
  }
  console.log(run.output.trim().split("\n").slice(-6).join("\n"));
  owner.close();
} finally {
  await stopAll();
}
