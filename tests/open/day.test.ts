/**
 * An ordinary day in a few minutes: the real app and core, a T3 server with a scripted agent, the real browser for pages, the
 * real Tailscale (switched on, its control server a closed port here), dictation, sending. What it costs, and what it leaves behind.   See run.sh.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { root, stopAll, T3Server } from "../../core/test/live/rig.ts";
import { wait } from "../../core/test/ui.ts";
import { BUTTON, card, NOWHERE, Person, WORDS } from "../whole/aim.ts";
import { Run } from "../whole/app.ts";

const MINUTES = Number(process.env.MINUTES ?? 5), STARTS = Number(process.env.STARTS ?? 100);
const server = new T3Server("day");
const app = join(root, "app");
const threads: string[] = [];
const PAGE_CARD = "0,5", ADD_ONE = "-14,7";

/** A person who also uses the stick. */
class Day extends Person {
  #more: [number, string][] = [];
  scroll(way: number, ms: number): this { this.#more.push([this.at, `scroll=${way}`], [this.at + ms, "scroll=0"]); return this.wait(ms + 50); }
  override trace(): string {
    const all = super.trace().split("\n").filter(Boolean).map((l): [number, string] => [Number(l.split(" ")[0]), l.slice(l.indexOf(" ") + 1)]);
    return `${[...all.slice(0, -1), ...this.#more].sort((a, b) => a[0] - b[0]).map((l) => l.join(" ")).join("\n")}\n${this.at + 100}\n`;
  }
}
const slotOf = (id: string): number => (JSON.parse(readFileSync(join(app, "state/live.json"), "utf8")).order as { id: string }[]).findIndex((k) => k.id === id);

interface Proc { pid: number; name: string; args: string; pss: number; files: number; cpu: number }
const S = `/sys/fs/cgroup/user.slice/user-${process.getuid!()}.slice/user@${process.getuid!()}.service/app.slice`;
const scopes = (pid: number): string[] => { try { return readdirSync(S).filter((n) => n.startsWith(`t3web-${pid}-`)); } catch { return []; } };
/** The app's processes: its descendants, and what is in its browser's scope. */
function all(pid: number): Proc[] {
  const parents = new Map<number, number>();
  for (const n of readdirSync("/proc")) if (/^\d+$/.test(n)) try { parents.set(Number(n), Number(readFileSync(`/proc/${n}/stat`, "utf8").replace(/^.*\) /, "").split(" ")[1])); } catch { /* gone */ }
  const mine = new Set([pid]);
  for (let more = true; more;) { more = false; for (const [p, up] of parents) if (mine.has(up) && !mine.has(p)) more = !!mine.add(p); }
  for (const s of scopes(pid)) try { for (const p of readFileSync(join(S, s, "cgroup.procs"), "utf8").split("\n")) if (Number(p)) mine.add(Number(p)); } catch { /* gone */ }
  return [...mine].flatMap((p) => {
    try {
      const args = readFileSync(`/proc/${p}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      const cpu = readFileSync(`/proc/${p}/stat`, "utf8").replace(/^.*\) /, "").split(" ");
      const name = p === pid ? "app" : /core\.mjs/.test(args) && !/watched/.test(args) ? "core" : /tailscale\/bin|tailscaled? --/.test(args) ? "tailscale" : /proxy\.mjs/.test(args) ? "proxy" : /watched-core/.test(args) ? "test" : /chrome-headless|bwrap/.test(args) ? "browser" : "other";
      return [{ pid: p, name, args, files: readdirSync(`/proc/${p}/fd`).length, cpu: Number(cpu[11]) + Number(cpu[12]), pss: Number(/^Pss: +(\d+)/m.exec(readFileSync(`/proc/${p}/smaps_rollup`, "utf8"))![1]) / 1024 }];
    } catch { return []; }
  });
}
/** Anything alive that was started with a folder of this test, but for T3 servers, their agents and this. */
const left = (): string[] => readdirSync("/proc").filter((n) => /^\d+$/.test(n) && Number(n) !== process.pid).flatMap((n) => {
  try {
    if (/\) Z /.test(readFileSync(`/proc/${n}/stat`, "utf8"))) return [];
    const args = readFileSync(`/proc/${n}/cmdline`, "utf8").replaceAll("\0", " ");
    return `${args}${readFileSync(`/proc/${n}/environ`, "utf8")}`.includes(app) ? [`${n} ${args.slice(0, 120)}`] : [];
  } catch { return []; }
});
/** Files of the app's folder, without those of this test itself. */
const files = (): string[] => walk(app).map((f) => f.slice(app.length + 1)).filter((f) => !/^d\d-/.test(f));
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));

before(async () => {
  await server.start();
  await server.cli("project", "add", server.project);
  for (const [title, prompt] of [["Show the numbers", "frame-page frame-tool words 12 gap 5"], ["Goes on", "words 60000 gap 30"], ["Short", "words 400 gap 0"]] as const) threads.push((await server.addThread(title, prompt)).trim());
  if (process.env.TAILSCALE) {
    mkdirSync(join(app, "tailscale/bin"), { recursive: true, mode: 0o700 });
    // It must talk to nobody: the way to sign in leads to a closed port of this machine.
    for (const [n, more] of [["tailscaled", ""], ["tailscale", " --login-server=http://127.0.0.1:9"]] as const)
      writeFileSync(join(app, "tailscale/bin", n), `#!/bin/sh\nexec "${process.env.TAILSCALE}/${n}" "$@"${more}\n`, { mode: 0o755 });
    writeFileSync(join(app, "tailscale/wanted.json"), '{"on":true}', { mode: 0o600 });
  }
  const code = /token=([A-Z0-9]{12})/.exec(await server.link(server.port, "orchestration:operate"))![1]!;
  const pair = new Run(app, "d0-pair", new Person().wait(3_000).choose(BUTTON).pair(`127.0.0.1:${server.port}`, code).wait(6_000), { watched: true, act: "all" });
  assert.equal(await pair.done, 0, pair.output);
});
after(stopAll);

test(`${MINUTES} minutes of everything`, async () => {
  const [page, busy, short] = threads.map(slotOf) as [number, number, number];
  const p = new Day().wait(4_000);
  for (let i = 0; p.at < MINUTES * 60_000; i++) {
    p.choose(card(page)).look(NOWHERE).wait(1_500).choose(PAGE_CARD).wait(2_500).choose(ADD_ONE).wait(300).look("0,0").scroll(-1, 600).scroll(1, 600);
    if (i % 4 === 0) p.picture(`page-${i}`);
    // Words for the thread at work while the page is open: every third time they are sent.
    p.look(card(busy)).hold("talk", 900).wait(900).look(WORDS).wait(400).press(i % 3 === 0 ? "select" : "cancel").wait(700);
    p.press("back").wait(300).press("back").wait(400).look("0,0").scroll(-1, 700).scroll(1, 700);
    p.choose(card(busy)).look("0,0").wait(1_500).scroll(1, 900).scroll(-1, 900).press("select").wait(700).press("back").wait(300).look("0,-21.4").wait(300).press("back").wait(300);
    if (i % 4 === 1) p.picture(`busy-${i}`);
    p.choose(card(short)).look("0,0").wait(500).scroll(1, 1_200).scroll(-1, 1_200).press("mode").wait(300).press("mode").press("back").wait(300);
  }
  const run = new Run(app, "d1-day", p, { watched: true, act: "all", words: "one more thing words 5 gap 0" });
  const seen: { at: number; of: Record<string, { pss: number; files: number; n: number }> }[] = []; const cpu = new Map<string, Map<number, number>>();
  const look = setInterval(() => {
    const of: Record<string, { pss: number; files: number; n: number }> = {};
    for (const x of all(run.child.pid!)) {
      const o = (of[x.name] ??= { pss: 0, files: 0, n: 0 }); o.pss += x.pss; o.files += x.files; o.n++;
      (cpu.get(x.name) ?? cpu.set(x.name, new Map()).get(x.name)!).set(x.pid, x.cpu);
      assert.ok(!/token=|accessToken|[A-Z0-9]{12}#/.test(x.args));
    }
    seen.push({ at: Date.now() - run.began, of });
  }, 2_000);
  const code = await run.done; clearInterval(look);
  assert.equal(code, 0, run.output.slice(-3_000));
  const s = (Date.now() - run.began) / 1_000;
  for (const name of ["app", "core", "proxy", "browser", "tailscale", "other"]) {
    const of = seen.flatMap((x) => (x.of[name] ? [x.of[name]!] : [])); if (of.length === 0) { console.log(`# ${name}: never seen`); continue; }
    const part = (from: number, to: number): number => { const v = of.slice(Math.floor(of.length * from), Math.ceil(of.length * to)).map((o) => o.pss); return Math.round(v.reduce((a, b) => a + b, 0) / v.length); };
    console.log(`# ${name}: ${part(0, 0.25)}, ${part(0.25, 0.5)}, ${part(0.5, 0.75)}, ${part(0.75, 1)} MiB by quarters, most ${Math.round(Math.max(...of.map((o) => o.pss)))}; files ${of[0]!.files} to ${of.at(-1)!.files}, most ${Math.max(...of.map((o) => o.files))}; ${Math.max(...of.map((o) => o.n))} processes; CPU ${([...cpu.get(name)!.values()].reduce((a, b) => a + b, 0) / s).toFixed(1)} % of one core`);
  }
  const [head, ...rows] = readFileSync(join(process.env.PICTURES!, "d1-day/timing.csv"), "utf8").trim().split("\n").map((l) => l.split(","));
  const col = (n: string): number[] => rows.map((r) => Number(r[head!.indexOf(n)])).filter((v) => !Number.isNaN(v));
  const ms = col("app_cpu_ms").slice(72).sort((a, b) => a - b), layers = Math.max(...col("visible"));
  console.log(`# ${run.report()}\n# at most ${layers} layers; app work p99 ${ms[Math.floor(ms.length * 0.99)]} ms, worst ${ms.at(-1)} ms, ${ms.filter((x) => x > 2).length} of ${ms.length} frames over 2 ms`);
  assert.ok(seen.some((x) => x.of.browser) || !process.env.T3_WEB_DIR, "the browser ran");
  const did = run.asked().filter((m) => m.t === "do"), acks = run.said().filter((m) => m.t === "ack");
  console.log(`# sent ${did.length}, last word on each: ${did.map((d) => acks.filter((a) => a.t === "ack" && a.u === (d as { u: string }).u).at(-1)).map((a) => (a?.t === "ack" ? a.state : "none")).join(" ")}`);
  assert.ok(layers <= 14 && ms[Math.floor(ms.length * 0.99)]! < 2);
  await wait(1_000);
  assert.deepEqual(left(), []); assert.deepEqual(scopes(run.child.pid!), []);
});

test(`${STARTS} starts and ends, half of them by kill -9, leave nothing`, async () => {
  const before = files().length; const page = slotOf(threads[0]!); const pids: number[] = []; let most = 0;
  for (let i = 0; i < STARTS; i++) {
    // At every moment: before the core speaks, with a page starting, with it open.
    const ms = 150 + ((i * 397) % 5_000), hard = i % 2 === 1;
    const p = new Person().wait(1_500).choose(card(page)).look(NOWHERE).wait(700).choose(PAGE_CARD).wait(hard ? 9_000 : Math.max(0, ms - 3_000));
    const run = new Run(app, "d2-start", p, { watched: false, act: "all" }); pids.push(run.child.pid!);
    if (hard) { await wait(ms); most = Math.max(most, all(run.child.pid!).length); run.kill(); await run.done; } else assert.equal(await run.done, 0, run.output);
  }
  await wait(1_500);
  console.log(`# at most ${most} processes at a kill`);
  assert.deepEqual(left(), [], "processes"); assert.deepEqual(pids.flatMap(scopes), [], "scopes");
  const now = files();
  console.log(`# files ${before} before, ${now.length} after: ${now.filter((f) => !f.startsWith("cache/node")).join(" ")}`);
  assert.ok(existsSync(join(app, "state/core/catalog.json")));
  assert.ok(now.filter((f) => /state\/core\/files|\.[0-9a-f]{8}$/.test(f)).length <= 2, "fetched files or halves of writes stay");
  const last = new Run(app, "d3-last", new Person().wait(4_000), { watched: true, act: "all" });
  assert.equal(await last.done, 0); assert.ok(last.said().some((m) => m.t === "env" && m.item.phase === "online"), "still paired");
});
