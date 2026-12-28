/**
 * A core that plays a recorded session of fixtures/protocol to the app.
 *   node replay-core.mjs SESSION.jsonl      with the app's socket as descriptor 3
 * The start is sent as recorded. What followed an `open` is sent when the app opens that thread, up to the next thing the
 * recorded app did there: so a request stays pending, as a person meets it.
 */
import { readFileSync } from "node:fs";
import { Socket } from "node:net";

const FROM_APP = new Set(["hello", "pair", "pair_cancel", "forget", "retry", "open", "close", "older", "detail", "fetch", "do", "query", "wake", "tailnet_set", "ping"]);
const lines = readFileSync(process.argv[2], "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const start = lines.slice(0, lines.findIndex((m, i) => i > 0 && FROM_APP.has(m.t))).filter((m) => !FROM_APP.has(m.t));
// What waits at a machine belongs to no thread, so nothing would ask for it.
start.push(...lines.filter((m) => m.t === "asks" && m.thread === ""));
const threads = new Map();
lines.forEach((m, i) => {
  if (m.t !== "open") return;
  const rest = lines.slice(i + 1);
  const end = rest.findIndex((n) => FROM_APP.has(n.t));
  const id = JSON.stringify([m.env, m.thread]);
  if (!threads.has(id)) threads.set(id, end < 0 ? rest : rest.slice(0, end));
});

const app = new Socket({ fd: 3, readable: true, writable: true });
const send = (m) => app.write(`${JSON.stringify(m)}\n`);
let held = "";
app.on("data", (bytes) => {
  const parts = (held + bytes).split("\n");
  held = parts.pop();
  for (const m of parts.map((l) => JSON.parse(l))) {
    if (m.t === "hello") start.forEach(send);
    else if (m.t === "ping") send({ t: "pong", n: m.n });
    else if (m.t === "open") {
      const answer = threads.get(JSON.stringify([m.env, m.thread]));
      if (answer) answer.forEach(send);
      else send({ t: "view", env: m.env, thread: m.thread, state: "failed", text: "Not in this recording" });
    }
  }
});
app.on("error", () => process.exit(0));
app.on("close", () => process.exit(0));
