/** The real program, built with the simulator in place of the headset, and what one run of it did. */
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FromCore, FromUi } from "../../core/src/protocol.ts";
import { until } from "../../core/test/ui.ts";
import type { Person } from "./aim.ts";

const need = (name: string): string => process.env[name] ?? (() => { throw new Error(`${name} is not set, see tests/whole/run.sh`); })();
const APP = need("APP");
const PICTURES = need("PICTURES");
export const CORE_RUN = join(APP, "../core/run");

/** The children of a process, by their parent as the kernel knows it. */
export function childrenOf(pid: number): number[] {
  return readdirSync("/proc").filter((n) => /^\d+$/.test(n)).map(Number).filter((n) => {
    try {
      return Number(readFileSync(`/proc/${n}/stat`, "utf8").replace(/^.*\) /, "").split(" ")[1]) === pid;
    } catch {
      return false;
    }
  });
}
export function isAlive(pid: number): boolean {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}
/** Private and shared memory of a process, in MiB. */
export const memoryOf = (pid: number): number => Math.round(Number(/^Pss: +(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))![1]) / 1024);

export class Run {
  readonly child: ChildProcess;
  readonly began = Date.now();
  readonly #timing: string;
  readonly done: Promise<number | null>;
  output = "";
  #log: string;

  /** `dir` is the app's own folder and outlives a run. `core`: the installed one, watched or left alone, or a recording. `more`: environment.
   *  `hears`: the microphone and the engine of the machine, see voice.test.ts. */
  constructor(dir: string, name: string, person: Person, core: { watched?: boolean; replay?: string; act?: string; words?: string; hears?: boolean } = { watched: true }, more: Record<string, string> = {}) {
    mkdirSync(dir, { recursive: true });
    const trace = join(dir, `${name}.trace`);
    this.#log = join(dir, `${name}.lines`);
    this.#timing = join(PICTURES, name, "timing.csv");
    writeFileSync(trace, person.trace(), { mode: 0o600 });
    let program = CORE_RUN;
    if (core.watched || core.replay !== undefined) {
      program = join(dir, `${name}.core`);
      const script = core.replay === undefined ? `watched-core.mjs" "${CORE_RUN}" "${this.#log}` : `replay-core.mjs" "${core.replay}`;
      writeFileSync(program, `#!/bin/sh\nexec "${process.execPath}" "${import.meta.dirname}/${script}" "$@"\n`);
      chmodSync(program, 0o755);
    }
    this.child = spawn(APP, ["--live", ...(core.act ? ["--act", core.act] : []), ...(core.hears ? [] : ["--no-mic", core.words ?? "words that must not be sent"])], {
      env: {
        PATH: "/usr/bin:/bin", HOME: dir, LANG: "C.UTF-8", XDG_RUNTIME_DIR: dir, THREET_DIR: dir, THREET_CORE: program,
        T3_SIM_TRACE: trace, T3_SIM_OUT: join(PICTURES, name), T3_SIM_SIZE: "1600x1100", T3_SIM_PANELS: "0", T3_SIM_GRID: "0",
        // The browser for pages is too large to fetch for a test.
        ...(process.env.T3_WEB_DIR === undefined ? {} : { T3_WEB_DIR: process.env.T3_WEB_DIR }),
        ...more,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const s of [this.child.stdout!, this.child.stderr!]) s.on("data", (d) => (this.output += d));
    this.done = new Promise((r) => this.child.once("exit", (code) => r(code)));
  }

  /** What passed between the app and the core so far. Only for a watched core. */
  lines(): { at: number; from: "app" | "core"; m: FromCore | FromUi }[] {
    if (!existsSync(this.#log)) return [];
    return readFileSync(this.#log, "utf8").split("\n").slice(0, -1).map((l) => {
      const [, at, mark, json] = /^(\d+) ([<>]) (.*)$/.exec(l)!;
      return { at: Number(at), from: mark === "<" ? "app" : "core", m: JSON.parse(json!) };
    });
  }
  said(): FromCore[] {
    return this.lines().filter((l) => l.from === "core").map((l) => l.m as FromCore);
  }
  asked(): FromUi[] {
    return this.lines().filter((l) => l.from === "app").map((l) => l.m as FromUi);
  }
  heard<T>(what: string, find: (lines: FromCore[]) => T | undefined | false, limit = 20_000): Promise<T> {
    return until(what, () => find(this.said()), limit);
  }
  /** Resolves when the trace reaches this note. */
  reached(note: string, limit = 60_000): Promise<unknown> {
    return until(`the note ${note}`, () => existsSync(this.#timing) && new RegExp(`,${note}(?: |$)`, "m").test(readFileSync(this.#timing, "utf8")), limit);
  }
  /** "frames N, missed M, app cpu ms p50 A p99 B ...": the app's last words about itself. */
  report(): string {
    return /^frames .*$/m.exec(this.output)?.[0] ?? "no report";
  }
  kill(): void {
    this.child.kill("SIGKILL");
  }
}
