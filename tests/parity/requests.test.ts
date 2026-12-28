/** Requests of one thread: what T3's clients put before a person, and what the core sends. */
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { getUserQueuedThreadRuns } from "@t3tools/client-runtime/state/thread-workflows";
import { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { test } from "node:test";
import { v2MessageRow, v2Projection } from "t3-test-data";
import type { Backend, Changes, ThreadView } from "../core/src/backend.ts";
import { type AskInput, type Child, mapAsks } from "../core/src/map/ask.ts";
import { mapItem } from "../core/src/map/item.ts";
import { Unknowns } from "../core/src/t3/wire.ts";
import type { Ask } from "../core/src/protocol.ts";
import { Session } from "../core/src/session.ts";
import { Duplex } from "node:stream";
import { A, ago, finished, running, thread, world } from "./harness.ts";

const at = ago(3);
const item = (id: string, more: object) => ({
  id, threadId: "1", runId: "run-1", nodeId: "node-1", providerThreadId: "p", providerTurnId: null, nativeItemRef: null, parentItemId: null, ordinal: 1, status: "completed", title: null,
  startedAt: at, completedAt: null, updatedAt: at, ...more,
});
const run = (id: string, status: string, more: object = {}) => ({ id, status, ordinal: 1, userMessageId: `m-${id}`, requestedAt: at, startedAt: status === "queued" ? null : at, ...more });
const approval = (id: string, status: string, minutes: number) => ({ id, kind: "command", status, createdAt: ago(minutes), responseCapability: { type: "live" } });
function projection(more: object): AskInput["projection"] & { attempts: never[] } {
  return { runtimeRequests: [], turnItems: [], plans: [], runs: [], messages: [], attempts: [], ...more } as never;
}
const shellOf = (more: object = running) => world({ a: [thread("1", more)] }).listed()[0]!;
const asks = (p: AskInput["projection"], more?: object) => mapAsks({ projection: p, shell: shellOf(more), online: true });
/** T3 draws cards from the timeline, which leaves out turns that were rolled back or edited away. */
const visible = (p: ReturnType<typeof projection>) => p.turnItems.filter(createOrchestrationV2TurnItemVisibility({ runs: p.runs, attempts: p.attempts, items: p.turnItems } as never) as never);
const waiting = (all: readonly Ask[]) => all.filter((a) => a.state === "pending").map((a) => a.id);

const secret = item("secret", { type: "secret_request", status: "waiting", label: "Token", reason: "To sign in", secretStatus: "pending" });

/** What reaches the interface through the real session, limits included. */
async function sent(list: readonly Ask[]): Promise<Ask[]> {
  let out = "";
  const socket = new Duplex({ read() {}, write(d, _e, done) { out += d; done(); } });
  const view: ThreadView = { state: "live", hasOlder: false, items: [], asks: list };
  let changes: Changes | null = null;
  const backend = { listen: (c: Changes | null) => void (changes = c), news: () => [], envs: () => [], rows: () => ({ sync: "live", items: [] }), asks: () => [], projects: () => [], tailnet: () => ({ state: "missing" }), acts: false, view: () => view, lineage: () => ({ talks: true, live: 0 }), open() {}, close() {} } as unknown as Backend;
  const session = new Session(socket, backend, { core: "c", version: "0", t3Commit: "0", log() {}, ended() {} });
  socket.push(`${JSON.stringify({ t: "hello", v: 2, run: "r", app: "test" })}\n${JSON.stringify({ t: "open", env: "e", thread: "1" })}\n`);
  await new Promise((r) => setTimeout(r, 200));
  session.end("done");
  assert.ok(changes !== undefined);
  return out.trim().split("\n").map((l) => JSON.parse(l)).filter((m) => m.t === "asks").flatMap((m) => m.items);
}

test("every approval and question T3 shows is there", () => {
  const p = projection({
    runtimeRequests: [approval("a", "pending", 3), approval("b", "resolved", 4), { ...approval("q", "pending", 2), kind: "user_input" }, { ...approval("n", "pending", 1), responseCapability: { type: "not_resumable", reason: "Gone" } }],
    turnItems: [item("ia", { type: "approval_request", requestId: "a", prompt: "npm test" }), item("iq", { type: "user_input_request", requestId: "q", questions: [{ id: "1", header: "Which", question: "Which?", options: [] }] })],
  });
  const t3 = derivePendingThreadRequests(p as never);
  assert.deepEqual(waiting(asks(p)).sort(), [...t3.approvals, ...t3.userInputs].map((r) => String(r.requestId)).sort());
  assert.equal(asks(p).find((a) => a.id === "n")!.why, "not_resumable");
  assert.ok(asks(p).every((a) => a.can.length === 0), "nothing can be answered in this version");
});

test("a card of a turn that was rolled back is gone", () => {
  const p = projection({ runs: [run("run-1", "rolled_back")], turnItems: [secret] });
  assert.deepEqual(visible(p), [], "T3 shows nothing");
  assert.deepEqual(waiting(asks(p)), []);
});

test("a card of the present turn is shown", () => {
  assert.deepEqual(waiting(asks(projection({ runs: [run("run-1", "running")], turnItems: [secret] }))), ["secret"]);
});

test("an app shown long ago is not a request that still waits, and is an entry as any other", () => {
  const app = item("app", { type: "dynamic_tool", toolName: "charts.show", input: {}, output: { t3McpApp: { attachmentId: "page", server: "charts", tool: "show", resourceUri: "ui://charts/show" }, result: { content: [{ type: "text", text: "12" }] } } });
  assert.deepEqual(asks(projection({ runs: [run("run-1", "completed")], turnItems: [app] }), finished), []);
  const [shown] = mapItem({ position: 0, visibility: "local", sourceThreadId: "1", sourceItemId: "app", item: app } as never, { asset() {}, titleOf: () => undefined });
  assert.deepEqual([shown!.kind, shown!.title, (shown as { detail?: string }).detail?.includes("12")], ["tool", "charts: show", true]);
});

test("the automatic report of a finished subagent is not a message of the person", () => {
  const p = projection({ runs: [run("mine", "queued"), run("auto", "queued")], messages: [{ id: "m-mine", text: "And then the docs" }, { id: "m-auto", text: "Subagent done", notification: { kind: "x" } }] });
  assert.deepEqual(waiting(asks(p)), getUserQueuedThreadRuns(p as never).map((r) => String(r.id)));
});

test("queued messages stand in the order in which T3 will run them", () => {
  // The second was moved to the front of the queue.
  const p = projection({ runs: [run("first", "queued", { queuePosition: 2, requestedAt: ago(9) }), run("second", "queued", { queuePosition: 1, requestedAt: ago(2) })], messages: [{ id: "m-first", text: "1" }, { id: "m-second", text: "2" }] });
  assert.deepEqual(waiting(asks(p)), ["second", "first"]);
});

test("an old request that still waits survives fifty newer ones that are over", async () => {
  const p = projection({
    runtimeRequests: [approval("old", "pending", 500), ...Array.from({ length: 50 }, (_, i) => approval(`r${i}`, "resolved", 400 - i))],
    turnItems: [item("i", { type: "approval_request", requestId: "old", prompt: "rm -rf build" })],
  });
  assert.deepEqual(waiting(asks(p)), ["old"], "the mapper has it");
  assert.deepEqual(waiting(await sent(asks(p))), ["old"], "the interface gets it");
});

test("a plan whose entry lies on an older page survives fifty requests", async () => {
  const p = projection({ plans: [{ id: "plan", kind: "proposed_plan", status: "active", markdown: "Do it" }], runtimeRequests: Array.from({ length: 50 }, (_, i) => approval(`r${i}`, "resolved", 400 - i)) });
  assert.deepEqual(waiting(await sent(asks(p, { ...finished, interactionMode: "plan", hasActionableProposedPlan: true }))), ["plan"]);
});

test("opening a thread that waits for its subagent says which one and what it asks", () => {
  // T3 puts the child's approval, with its command, above the parent's composer. Subagents have no card here, so the parent is the only way to it.
  const w = world({ a: [thread("1", running), { ...thread("child", { ...running, pendingRuntimeRequest: { id: "r", kind: "command", createdAt: at, blocking: true } }), lineage: { rootThreadId: "1", parentThreadId: "1", relationshipToParent: "subagent" } } as never] });
  assert.equal([...w.rows().values()].flat()[0]!.status, "approval");
  const [child] = w.registry.get(w.atoms.childThreadInputsAtom({ environmentId: A, threadId: "1" as never }));
  const open = (p: Child["projection"]) => mapAsks({ projection: projection({ runs: [run("run-1", "running")] }), shell: w.listed()[0]!, online: true, children: [{ shell: child!, projection: p }] }).map((a) => [a.id, a.kind, a.owner, a.from, a.text, a.complete]);
  assert.deepEqual(open(null), [["r", "approval", "child", "Thread child", undefined, false]], "named while it loads");
  assert.deepEqual(open(projection({ runtimeRequests: [approval("r", "pending", 3), approval("done", "resolved", 4)], turnItems: [item("i", { type: "approval_request", requestId: "r", prompt: "rm -rf build" })] })), [["r", "approval", "child", "Thread child", "rm -rf build", true]]);
});

test("an entry of a kind that only a later T3 knows leaves a trace", () => {
  // The core's `other` item is for this, but T3's decoder takes the entry away before the core sees the thread.
  const codec = Schema.toCodecJson(OrchestrationV2ThreadProjection);
  const rows = ["one", "two"].map((text, i) => v2MessageRow(text, i + 1));
  const wire = structuredClone(Schema.encodeSync(codec)({ ...v2Projection, turnItems: rows.map((r) => r.item), visibleTurnItems: rows })) as { visibleTurnItems: { item: { type: string } }[]; turnItems: { type: string }[] };
  wire.visibleTurnItems[1]!.item.type = wire.turnItems[1]!.type = "hologram";
  assert.equal(Schema.decodeUnknownSync(codec)(structuredClone(wire)).visibleTurnItems.length, 1, "T3 drops it");
  const { id } = wire.visibleTurnItems[1]!.item as unknown as { id: string };
  let told = 0;
  const found = new Unknowns(() => told++);
  found.read("host", JSON.stringify({ projection: wire }), "thread");
  assert.deepEqual(found.of("host", "thread").map((i) => [i.kind, i.id, i.title]), [["other", id, "hologram"]]);
  assert.deepEqual(found.of("other-host", "thread"), [], "servers stay apart");
  // As the socket sends one, with ids as places in a table, and once more as an update.
  const event = (type: string) => JSON.stringify([{ _tag: "Chunk", values: [{ kind: "event", ids: ["x", "thread-9"], event: { type: "turn-item.updated", payload: { type, id: 0, threadId: 1, shape: "cube" } } }] }]);
  found.read("host", event("hologram"));
  found.read("host", event("hologram"));
  found.read("host", event("reasoning"));
  assert.deepEqual(found.of("host", "thread-9").map((i) => [i.id, i.text!.includes("cube")]), [["x", true]]);
  assert.equal(told, 3);
});
