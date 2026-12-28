/**
 * Attacks on what the core says became of an action, and on when it still sends. No T3 server: the record is a real file, T3 is
 * invented. tests/acting/run.sh bundles this with T3's packages. Each test says what must hold; a failing one is a defect.
 */
import type { OrchestrationV2ThreadProjection as Projection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { type Act, type Ack, Acts, type Hands, type Look, type Step } from "../../src/acts.ts";
import type { Do } from "../../src/protocol.ts";
import { look } from "../../src/t3/act.ts";

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const realNow = Date.now;
let shift = 0;
const ends: (() => void)[] = [];
afterEach(() => { for (const f of ends.splice(0).reverse()) f(); shift = 0; Date.now = realNow; });

const send = (u: string): Do => ({ t: "do", u, env: "m", thread: "t", op: "send", args: { text: "Hello", mode: "auto" } });
const at = (ms: number) => DateTime.makeUnsafe(ms);

// ------------------------------------------------------------------------------------------------ what counts as delivered

/** `held` is what T3 has, by field. */
const asks = (act: Partial<Act>, held: object): Promise<Look> =>
  look({ done: 1, steps: [{ call: "dispatch", body: "" }], at_ms: 1_000, ...act } as Act, async () => held as unknown as Projection, async () => true);
const RUN = { id: "run", userMessageId: "said", activeAttemptId: "attempt", requestedAt: at(1_100), completedAt: at(3_000) };
const message = { mark: { is: "message", thread: "t", id: "said" } } as Partial<Act>;

// t3/act.ts, `lookForMessage`: a run that is over counts as delivered, also when no turn of the agent ever began.
test("a message whose turn was interrupted before the agent started is not \"delivered\"", async () => {
  const got = await asks(message, { runs: [{ ...RUN, status: "interrupted" }], providerTurns: [], turnItems: [] });
  assert.notEqual(got.is, "delivered");
});
test("the same with a turn that did begin is delivered", async () => {
  const got = await asks(message, { runs: [{ ...RUN, status: "interrupted" }], providerTurns: [{ runAttemptId: "attempt", startedAt: at(1_500), status: "interrupted" }], turnItems: [] });
  assert.equal(got.is, "delivered");
});

// t3/act.ts, `wasHeard`: any other entry of the turn that moved after the answer is taken as proof. A tool that was already at
// work beside the question proves nothing, and `delivered` is an end: a failure that T3 writes afterwards is never shown.
test("output of a tool that was at work before the question does not prove that the answer was heard", async () => {
  const request = { id: "q", kind: "command", status: "resolved", decision: "accept", resolvedAt: at(5_000), responseCapability: { type: "live" } };
  const held = {
    runs: [{ ...RUN, status: "running", completedAt: null }], runtimeRequests: [request],
    turnItems: [
      { id: "tool", type: "command_execution", runId: "run", status: "running", startedAt: at(1_500), updatedAt: at(5_200) },
      { id: "asked", type: "approval_request", requestId: "q", runId: "run", status: "completed", startedAt: at(2_000), updatedAt: at(5_000) },
    ],
  };
  const answered = { mark: { is: "answer", thread: "t", id: "q", want: "accept" } } as Partial<Act>;
  const failed = { ...held, turnItems: [...held.turnItems, { id: "turn-item:runtime-request-delivery-failure:q", type: "error", runId: "run", updatedAt: at(5_400) }] };
  assert.equal((await asks(answered, failed)).is, "failed", "what T3 says a moment later");
  assert.notEqual((await asks(answered, held)).is, "delivered");
});

// t3/act.ts, the last lines of `lookForMessage`: the server's times are compared with the headset's clock.
test("with the headset's clock ahead of the server, a message that is out of the window is still unclear, not absent", async () => {
  // Pressed at 100 s of the server's clock. T3 gives the newest entries only; they begin after that.
  const held = { runs: [{ id: "old", userMessageId: "x", status: "completed", requestedAt: at(50_000) }], providerTurns: [], turnItems: [{ id: "i", type: "assistant_message", runId: "old", startedAt: at(160_000), updatedAt: at(160_000) }] };
  assert.equal((await asks({ ...message, at_ms: 100_000 }, held)).is, "unclear", "clocks agree");
  assert.equal((await asks({ ...message, at_ms: 220_000 }, held)).is, "unclear", "headset two minutes ahead");
});

// ------------------------------------------------------------------------------------------------------- when it still sends

class Away implements Hands {
  up = false;
  sent = 0;
  online() { return this.up; }
  may() { return true; }
  prepare(d: Do) { return { key: "", steps: [{ call: "dispatch", body: d.u } as Step], mark: { is: "message" as const, thread: d.thread, id: d.u }, watch: false, windowMs: 120_000 }; }
  async send() { this.sent++; return { is: "ok" as const }; }
  async look(): Promise<Look> { return { is: "absent" }; }
}
function rig(t3: Away, dir = mkdtempSync(join(tmpdir(), "acting-"))) {
  const acks: Ack[] = [];
  Date.now = () => realNow() + shift;
  const acts = new Acts(dir, t3, (a) => acks.push(a), () => {}, { late: 60, near: 5, far: 20, sure: 60_000 });
  ends.push(() => (acts.close(), rmSync(dir, { recursive: true, force: true })));
  return { acks, acts, dir };
}

// acts.ts, `#drive`: the age is taken from the clock on the wall each time, so "too late" is forgotten when that is set back.
test("words that were too old to be sent stay unsent when the clock is set back", async () => {
  const t3 = new Away();
  const first = rig(t3);
  first.acts.take(send("r.1"));
  await wait(40);
  shift = 10 * 60_000; // ten minutes without a connection
  t3.up = true;
  await wait(80);
  assert.equal(t3.sent, 0, "too old");
  first.acts.close();
  shift = 30_000; // the headset starts anew with a clock that is slow
  rig(t3, first.dir);
  await wait(120);
  assert.equal(t3.sent, 0, readFileSync(join(first.dir, "acts.jsonl"), "utf8"));
});
