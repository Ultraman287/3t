/** The fake agent, but it does not begin to listen while the file $HOME/hold is there: an agent that is slow to start. */
import { existsSync } from "node:fs";
import { join } from "node:path";
while (existsSync(join(process.env.HOME, "hold"))) await new Promise((r) => setTimeout(r, 100));
await import("../../core/test/live/fake-agent.mjs");
