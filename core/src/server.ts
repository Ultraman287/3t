/** Joins one stream to one session. The backend outlives sessions only behind the development socket. */
import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import type { Backend } from "./backend.ts";
import type { Log } from "./log.ts";
import { Session } from "./session.ts";

/** Filled in by the bundler, see tools/core.sh. */
declare const T3_COMMIT: string;
declare const CORE_VERSION: string;
const t3Commit = typeof T3_COMMIT === "string" ? T3_COMMIT : "source";
const version = typeof CORE_VERSION === "string" ? CORE_VERSION : "source";

export class Server {
  readonly core: string = randomUUID();
  #backend: Backend;
  #log: Log;
  #session: Session | null = null;

  constructor(backend: Backend, log: Log) {
    this.#backend = backend;
    this.#log = log;
  }

  /** The newest interface wins: the old one is a crashed app whose socket has not closed yet. */
  serve(stream: Duplex, ended: (why: string) => void = () => {}): void {
    this.#session?.end("replaced");
    const session: Session = new Session(stream, this.#backend, {
      core: this.core, version, t3Commit, log: this.#log,
      ended: (why) => {
        if (this.#session === session) this.#session = null;
        this.#log(`interface: gone (${why})`);
        ended(why);
      },
    });
    this.#session = session;
  }

  stop(reason: "stopping" | "crash"): void {
    this.#session?.stop(reason);
  }
}
