/** The mappers against T3's own schemas: wire data is decoded as T3 decodes it, then mapped. Bundled by tools/core.sh. */
import { OrchestrationV2DomainEvent, OrchestrationV2TurnItem, type OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { SupervisorConnectionState } from "@t3tools/client-runtime/connection";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mapAsks, mapWorkflowQuestion } from "../../src/map/ask.ts";
import { mapEnv } from "../../src/map/env.ts";
import { findThreads } from "../../src/map/find.ts";
import { distinct, mapItem } from "../../src/map/item.ts";
import { type Ask, check, type Item } from "../../src/protocol.ts";
import { checkAnswers, sentOf } from "../../src/t3/act.ts";
import { chosen, limits, named, offered, usual } from "../../src/t3/models.ts";
import { shortId } from "../../src/text.ts";
import type { ServerConfig } from "@t3tools/contracts/server";

const fixtures = process.env.FIXTURES!;
const decodeEvent = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2DomainEvent));
const decodeItem = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2TurnItem));
const AT = "2026-12-24T20:00:00.000Z";
const assets = new Map<string, unknown>();
const context = { env: "env-1", asset: (ref: string, resource: unknown) => void assets.set(ref, resource), rootOf: () => "C:\\Demo\\app", titleOf: (id: string) => (id === "thread-2" ? "Release plan" : undefined) };

const base = { threadId: "thread-1", runId: "run-1", nodeId: "node-1", providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null, ordinal: 1, status: "completed", title: null, startedAt: AT, completedAt: AT, updatedAt: AT };
const map = (item: object): Item[] => {
  const decoded = decodeItem({ ...base, id: "x", ...item });
  const items = mapItem({ position: 0, visibility: "local", sourceThreadId: decoded.threadId, sourceItemId: decoded.id, item: decoded }, context);
  for (const i of items) {
    const checked = check("core", { t: "item", env: "e", thread: "t", after: "", item: i }, "strict");
    assert.ok(checked.ok, "error" in checked ? `${i.kind}: ${checked.error}` : "");
  }
  return items;
};

type Projection = Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems" | "plans" | "runs" | "attempts" | "messages">;

/** Applies a recorded situation to an empty thread, as far as requests need it. */
function situation(file: string) {
  const { shell = [], thread = [] } = JSON.parse(readFileSync(join(fixtures, "t3/requests", file), "utf8"));
  const p = { runtimeRequests: [] as unknown[], turnItems: [] as unknown[], plans: [] as unknown[], runs: [] as unknown[], attempts: [] as unknown[], messages: [] as unknown[] };
  for (const { event } of thread) {
    if (!["runtime-request.updated", "turn-item.updated", "plan.updated", "message.updated"].includes(event.type)) {
      // The recorded run leaves out fields that do not matter here.
      if (event.type === "run.created") p.runs.push({ ...event.payload, requestedAt: DateTime.makeUnsafe(event.payload.requestedAt) });
      continue;
    }
    // The fixture puts the app beside `content`. T3 keeps the tool's own result under `result` (packages/shared/src/mcpApp.test.ts).
    if (event.payload.output?.t3McpApp) {
      const { t3McpApp, ...result } = event.payload.output;
      event.payload.output = { t3McpApp, result };
    }
    const { type, payload } = decodeEvent(event);
    p[type === "runtime-request.updated" ? "runtimeRequests" : type === "turn-item.updated" ? "turnItems" : type === "plan.updated" ? "plans" : "messages"].push(payload);
  }
  const row = Object.assign({ pendingBackgroundTasks: [], updatedAt: AT, latestRun: { runId: "run-1", status: "completed" }, runtime: null }, ...shell.map((s: { patch?: object }) => s.patch ?? {})) as EnvironmentThreadShell;
  return { projection: p as unknown as Projection, shell: row };
}

test("every request in fixtures/t3 gives the request in fixtures/protocol", () => {
  const expected = new Map<string, Ask>();
  for (const line of readFileSync(join(fixtures, "protocol/requests.jsonl"), "utf8").trimEnd().split("\n")) {
    const m = JSON.parse(line);
    if (m.t === "asks" && m.items.length > 0) for (const a of m.items) if (!expected.has(m.thread)) expected.set(m.thread, a);
  }
  let compared = 0;
  for (const file of readdirSync(join(fixtures, "t3/requests")).filter((f) => f.endsWith(".json"))) {
    const want = expected.get(`thread-${file.slice(0, -5)}`);
    if (want === undefined || file.startsWith("guest") || /^mcp-(app|sign-in)/.test(file)) continue;
    const { projection, shell } = situation(file);
    const got = mapAsks({ projection, shell, online: true });
    assert.equal(got.length, 1, file);
    const checked = check("core", { t: "ask", env: "e", thread: "t", item: got[0] }, "strict");
    assert.ok(checked.ok, `${file}: ${"error" in checked ? checked.error : ""}`);
    // The recording of a queued message has no timeline entry yet, so there is none to point to; the protocol fixture assumes one.
    if (want.kind === "queued") delete want.item;
    assert.deepEqual({ ...got[0], digest: "" }, { ...want, digest: "" }, file);
    compared++;
  }
  assert.ok(compared >= 17, `${compared} compared`);
});

test("a request says why it cannot be answered, and its digest follows what it shows", () => {
  const { projection, shell } = situation("approval-command.json");
  const [online] = mapAsks({ projection, shell, online: true });
  const [away] = mapAsks({ projection, shell, online: false });
  assert.deepEqual([online!.why, away!.why], ["read_only", "offline"]);
  assert.equal(online!.digest, away!.digest);
  const changed = { ...projection, turnItems: projection.turnItems.map((i) => ({ ...i, prompt: "rm -rf /" })) as Projection["turnItems"] };
  assert.notEqual(mapAsks({ projection: changed, shell, online: true })[0]!.digest, online!.digest);
  const bare = mapAsks({ projection: { ...projection, turnItems: [] }, shell, online: true })[0]!;
  assert.deepEqual([bare.complete, bare.why], [false, "incomplete"], "without its text nobody can approve it");
});

test("with acting on, a request can be answered, or says what stands in the way", () => {
  const at = (file: string, more: object = {}) => {
    const { projection, shell } = situation(file);
    const [ask] = mapAsks({ projection, shell, online: true, reach: "yes", ...more });
    const checked = check("core", { t: "ask", env: "e", thread: "t", item: ask }, "strict");
    assert.ok(checked.ok, `${file}: ${"error" in checked ? checked.error : ""}`);
    return ask!;
  };
  for (const f of ["approval-command", "approval-push-hooks", "question-single", "question-form", "plan-approval"]) assert.deepEqual([at(`${f}.json`).can, at(`${f}.json`).why], [["answer"], undefined], f);
  assert.deepEqual(at("question-async.json").can, ["answer", "dismiss"]);
  assert.deepEqual(["secret-single", "link-environment", "handoff-request", "feedback-report"].map((f) => at(`${f}.json`).why), ["other_device", "other_device", "unsupported", "unsupported"]);
  assert.deepEqual([at("approval-command.json", { online: false }).why, at("approval-command.json", { reach: "scope" }).why, at("approval-command.json", { reach: "not_allowed" }).why], ["offline", "scope", "not_allowed"]);
  assert.match(at("approval-permission.json").options!.find((o) => o.project_wide)!.warning!, /Not possible from this headset/);
  const { projection, shell } = situation("approval-command.json");
  const long = (more: object) => mapAsks({ projection: { ...projection, turnItems: projection.turnItems.map((i) => ({ ...i, ...more })) as Projection["turnItems"] }, shell, online: true, reach: "yes" })[0]!;
  assert.deepEqual([long({ prompt: "x".repeat(70_000) }).why, long({ reason: "x".repeat(2_000) }).why], ["incomplete", "incomplete"], "what is cut cannot be approved");
});

test("an answer is checked as T3 does not", () => {
  const q = (id: string, more: object = {}) => ({ id, header: id, text: id, options: [{ id: "a", label: "A" }, { id: "b", label: "B" }], ...more });
  const one = (questions: object[], given: [string, string[]][], what?: string) => {
    try {
      return checkAnswers({ questions, what } as never, given.map(([question, values]) => ({ question, values })));
    } catch (e) {
      return (e as { reason?: string }).reason;
    }
  };
  assert.deepEqual(one([q("x")], [["x", ["a"]]]), { x: "a" });
  assert.deepEqual(one([q("x", { multi: true })], [["x", ["a", "b"]]]), { x: ["a", "b"] });
  assert.deepEqual(one([q("x", { custom: true })], [["x", ["my own"]]]), { x: "my own" });
  assert.deepEqual(one([q("x"), q("y", { required: true })], [["y", ["b"]]]), { y: "b" });
  const wrong: [object[], [string, string[]][], string?][] = [
    [[q("x")], []], [[q("x")], [["x", ["A"]]]], [[q("x")], [["x", ["a", "b"]]]], [[q("x")], [["x", ["a"]], ["x", ["b"]]]], [[q("x")], [["z", ["a"]]]], [[q("x", { required: true }), q("y")], [["y", ["a"]]]],
    [[q("x", { multi: true, min: 2 })], [["x", ["a"]]]], [[q("x", { multi: true })], [["x", ["a", "a"]]]], [[q("x", { custom: true })], [["x", ["  "]]]], [[q("x"), q("y")], [["x", ["a"]]], "async"],
  ];
  for (const [questions, given, what] of wrong) assert.equal(one(questions, given, what), "bad_request", JSON.stringify(given));
});

test("what T3 says to a command is an end only when it decides something", () => {
  const said = (message: string, _tag = "OrchestrationV2DispatchCommandError") => sentOf({ _tag, message });
  assert.equal(said("Failed to dispatch orchestration V2 command").is, "vague");
  assert.equal(said("The T3 Code server database is busy (SQLITE_BUSY). Wait a moment, then retry.").is, "vague");
  assert.equal(said("The T3 Code server could not complete this database request. Retry once").is, "vague");
  assert.equal(sentOf(new Error("socket closed")).is, "lost");
  assert.equal(sentOf(undefined).is, "lost");
  assert.deepEqual(said("This connection requires orchestration:operate.", "EnvironmentAuthorizationError"), { is: "refused", reason: "scope", text: "This login may only read. Pair again with a link that allows sending" });
  assert.deepEqual(said("Runtime request request:abc-1 is resolved."), { is: "superseded", text: "Runtime request is resolved." });
  assert.deepEqual(said("Command frame-command-0 was previously rejected: Run run:x is not interruptible."), { is: "superseded", text: "Run is not interruptible." });
  assert.deepEqual(said("Thread mcp:1-2 is still running. Stop it before settling."), { is: "refused", reason: "t3", text: "Thread is still running. Stop it before settling." });
});

test("a workflow's question belongs to the machine", () => {
  const { question } = JSON.parse(readFileSync(join(fixtures, "t3/requests/workflow-question.json"), "utf8"));
  const got = mapWorkflowQuestion(question, true);
  assert.deepEqual([got.id, got.title, got.options!.map((o) => [o.id, o.text, o.needs_words])], ["workflow-run-1/ship", "Ship this release?", [["approve", "Publish now.", undefined], ["reject", "Hold it back.", true]]]);
});

test("guests are counted, because T3's row does not hold their words", () => {
  const { projection, shell } = situation("guest-message.json");
  const [guest] = mapAsks({ projection, shell, online: true });
  assert.deepEqual([guest!.kind, guest!.complete, guest!.why], ["guest", false, "incomplete"]);
});

test("messages, their pictures and other files", () => {
  const user = { type: "user_message", createdBy: "user", creationSource: "web", messageId: "m", inputIntent: "turn_start", text: "Look" };
  const items = map({ ...user, attachments: [
    { type: "image", id: "att-1", name: "a.png", mimeType: "image/png", sizeBytes: 5 }, { type: "file", id: "att-2", name: "b.pdf", mimeType: "application/pdf", sizeBytes: 5 },
  ] });
  assert.deepEqual(items.map((i) => [i.kind, i.id, i.parent]), [["user", "x", undefined], ["image", "x#1", "x"], ["other", "x#2", "x"]]);
  assert.deepEqual(assets.get("attachment/att-1"), { _tag: "attachment", attachmentId: "att-1", fileName: "a.png", mimeType: "image/png", disposition: "inline" });
  const [sent] = map({ ...user, senderThreadId: "thread-2", inputIntent: "steer", attachments: [] });
  assert.deepEqual(sent, { kind: "user", id: "x", at_ms: Date.parse(AT), turn: "run-1", state: "done", text: "Look", intent: "steer", from: "thread", from_name: "Release plan" });
});

test("tools: commands, edits, pages, messages to the person, and pictures", () => {
  const [command] = map({ type: "command_execution", status: "failed", input: "npm test", exitCode: 1, outputOmitted: true });
  assert.deepEqual(command, { kind: "tool", id: "x", at_ms: Date.parse(AT), turn: "run-1", state: "failed", tool: "command", title: "npm test", more: true, exited: true, exit_code: 1 });
  const [edit] = map({ type: "file_change", fileName: "a.ts", additions: 1, deletions: 1, oldStr: "a", newStr: "b" });
  assert.deepEqual([(edit as { detail?: string }).detail, (edit as { files?: number }).files], ["-a\n+b", 1]);
  const [page] = map({ type: "dynamic_tool", toolName: "mcp__t3-code__html_render", input: {}, output: { htmlRender: { attachmentId: "page-1", title: "Latency", height: 420, heights: [[320, 610], [728, 420]] } } });
  assert.deepEqual([page!.kind, page!.title, (page as { ref?: string }).ref], ["visual", "Latency", "render/page-1"]);
  const [said] = map({ type: "dynamic_tool", toolName: "mcp__t3-code__send_to_user", input: {}, output: { sentMessage: "Heads up" } });
  assert.deepEqual([said!.kind, said!.text], ["sent", "Heads up"]);
  const pictures = map({ type: "dynamic_tool", toolName: "shot", input: {}, output: { content: [{ type: "image", mimeType: "image/png", data: `iVBORw0KGgo${"A".repeat(4_000)}` }] } });
  assert.deepEqual(pictures.map((i) => i.kind), ["tool", "image"]);
  assert.doesNotMatch(JSON.stringify(pictures), /iVBOR/, "the picture itself does not cross the socket");
});

test("every other kind T3 has gives something to show", () => {
  const kinds = Object.fromEntries(
    [
      { type: "reasoning", text: "Hm", streaming: false }, { type: "todo_list", planId: "p", steps: [{ id: "1", text: "Run", status: "completed" }] },
      { type: "checkpoint", checkpointId: "c", scopeId: "s", files: [{ path: "a", kind: "modified", additions: 2, deletions: 1 }] },
      { type: "error", failure: { class: "unknown", message: "Closed", code: null, retryable: null } }, { type: "compaction", driver: null },
      { type: "thread_created", targetThreadId: "thread-2", targetRunId: null, targetProviderInstanceId: "i", targetModel: "m" },
      { type: "run_interrupt_request", message: "" }, { type: "system_notice", message: "Restarted" }, { type: "web_search", patterns: ["a"] }, { type: "file_search", pattern: "b" },
      { type: "subagent", subagentId: "n", origin: "app_owned", driver: "d", providerInstanceId: "i", childThreadId: "thread-3", prompt: "Check", result: "Fine" },
    ].map((i) => [i.type, map(i)[0]!.kind]),
  );
  assert.deepEqual(kinds, {
    reasoning: "reasoning", todo_list: "todo", checkpoint: "tool", error: "notice", compaction: "notice", thread_created: "link", run_interrupt_request: "notice",
    system_notice: "notice", web_search: "tool", file_search: "tool", subagent: "subagent",
  });
});

test("a kind from a later T3 is shown with its name and content", () => {
  const item = { ...decodeItem({ ...base, id: "x", type: "reasoning", text: "", streaming: false }), type: "hologram", shape: "cube" };
  const [other] = mapItem({ position: 0, visibility: "local", sourceThreadId: item.threadId, sourceItemId: item.id, item } as never, context);
  assert.deepEqual([other!.kind, other!.title], ["other", "hologram"]);
  assert.match(other!.text!, /cube/);
});

test("steps T3 holds back are counted, repeated and overlong ids stay apart", () => {
  const items = map({ type: "reasoning", text: "a", streaming: false, deferredWork: { cursor: "c", itemCount: 7, lastOrdinal: 9 } });
  assert.equal(items[1]!.title, "7 more steps in T3");
  assert.deepEqual(distinct([items[0]!, items[0]!]).map((i) => i.id), ["x", "x~1"]);
  const [a, b] = ["1", "2"].map((end) => shortId(`${"thread:".repeat(60)}${end}`));
  assert.ok(a !== b && Buffer.byteLength(a!) <= 256);
});

const connection = (more: object): SupervisorConnectionState => ({ desired: true, network: "online", phase: "backoff", stage: null, attempt: 1, generation: 0, lastFailure: null, retryAt: null, refusedRouteIds: [], ...more }) as SupervisorConnectionState;

test("why a machine is not there, and what helps", () => {
  const see = (more: object, live = false) => {
    const e = mapEnv({ id: "m", label: "Desk", baseUrl: "https://x", state: connection(more), descriptor: undefined, live, seenMs: undefined, scopes: undefined, hidden: 0, overLimit: 0 });
    const checked = check("core", { t: "env", item: e }, "strict");
    assert.ok(checked.ok, "error" in checked ? checked.error : "");
    return [e.phase, e.reason, e.fix];
  };
  const stopped = (reason: string, more: object = {}) => ({ phase: "blocked", lastFailure: { _tag: "ConnectionBlockedError", reason, detail: "No", ...more } });
  assert.deepEqual(see({ phase: "connected" }, true), ["online", undefined, undefined]);
  assert.deepEqual(see({ phase: "connected" }), ["syncing", undefined, undefined]);
  assert.deepEqual(see({ phase: "offline", network: "offline" }), ["offline", "headset_offline", "wait"]);
  assert.deepEqual(see({ lastFailure: { _tag: "ConnectionTransientError", reason: "network", detail: "" } }), ["reconnecting", "unreachable", "wait"]);
  assert.deepEqual(see(stopped("authentication", { failureCause: "session_expired" })), ["blocked", "expired", "pair"]);
  assert.deepEqual(see(stopped("authentication", { failureCause: "session_revoked" })), ["blocked", "revoked", "pair"]);
  assert.deepEqual(see(stopped("authentication", { hop: "device" })), ["blocked", "not_paired", "pair"]);
  assert.deepEqual(see(stopped("unsupported", { detail: "This client requires a newer server. Update it." })), ["blocked", "server_too_old", "update_server"]);
  assert.deepEqual(see(stopped("unsupported")), ["blocked", "server_too_new", "update_app"]);
});

test("a failure never quotes an address", () => {
  const e = mapEnv({
    id: "m", label: "Desk", baseUrl: "http://x", descriptor: undefined, live: false, seenMs: 1, scopes: undefined, hidden: 0, overLimit: 0,
    state: connection({ lastFailure: { _tag: "ConnectionTransientError", reason: "network", detail: "No answer from https://desk.example/pair#token=ABC now" } }),
  });
  assert.equal(e.detail, "No answer from (address) now");
  assert.equal(e.insecure, true);
});

// --------------------------------------------------------------------------------------------------------------- search

test("a search lists titles first, then threads by their messages, each once and only what the list may show", () => {
  const thread = (env: string, id: string, title: string, more: object = {}) =>
    ({ environmentId: env, id, title, projectId: "p", branch: null, createdAt: AT, updatedAt: AT, latestUserMessageAt: AT, latestUserAuthoredMessageAt: AT, archivedAt: null, lineage: { relationshipToParent: null }, ...more }) as unknown as EnvironmentThreadShell;
  const match = (environmentId: string, threadId: string, snippet: string) => ({ environmentId, threadId, projectId: "p", source: "assistant", snippet, messageCreatedAt: AT, quality: 1 }) as never;
  const got = findThreads({
    query: "redis",
    threads: [thread("a", "1", "Move the cache"), thread("a", "2", "Redis keeps dying"), thread("b", "1", "Queue"), thread("b", "3", "Redis, archived", { archivedAt: AT })],
    matches: [match("b", "1", "the redis\nconnection"), match("b", "1", "redis again"), match("b", "9", "redis nowhere")],
    projectName: () => "Search",
  }, Date.parse(AT));
  assert.deepEqual(got.map((f) => [f.env, f.thread, f.from]), [["a", "2", "title"], ["b", "1", "assistant"]]);
  assert.equal(got[1]!.snippet, "the redis connection");
  assert.equal(got[1]!.project_name, "Search");
});

test("pictures in a message become entries, and code stays code", () => {
  const say = (text: string, more: object = {}) => map({ type: "assistant_message", messageId: "m", streaming: false, text, ...more });
  const [said, poster, short, ...rest] = say("![The poster](C:/Demo/app/docs/poster.png)\n\nDone. ![](<docs/a b (1).png>) `![x](y.png)`\n```\n![x](/tmp/z.png)\n```\n![web](https://example.com/a.png)");
  assert.equal(said!.text, "Done.  `![x](y.png)`\n```\n![x](/tmp/z.png)\n```\n![web](https://example.com/a.png)");
  assert.partialDeepStrictEqual(poster, { kind: "image", title: "The poster", parent: "x" });
  assert.partialDeepStrictEqual(short, { kind: "image", title: "a b (1).png" });
  assert.equal(rest.length, 0);
  assert.partialDeepStrictEqual(assets.get((poster as { ref: string }).ref), { _tag: "media-file", threadId: "thread-1", path: "C:/Demo/app/docs/poster.png" });
  assert.partialDeepStrictEqual(assets.get((short as { ref: string }).ref), { _tag: "media-file", path: "C:\\Demo\\app\\docs\\a b (1).png" });
  assert.equal(say("![a](/tmp/a.png)", { streaming: true }).length, 1, "only when the text is whole");
});

test("links to threads become entries, and read as names", () => {
  const link = (more: object) => map({ type: "assistant_message", messageId: "m", streaming: false, ...more });
  const [said, first, second, ...rest] = link({ text: "See <t3-thread://v1/thread-2>, [the *other* one](t3-thread://v2/env-9/t9) and `t3-thread://v1/code`." });
  assert.equal(said!.text, "See Release plan, [the *other* one](t3-thread://v2/env-9/t9) and `t3-thread://v1/code`.");
  assert.partialDeepStrictEqual(first, { kind: "link", rel: "mentioned", to_env: "env-1", to_thread: "thread-2", title: "Release plan", parent: "x" });
  assert.partialDeepStrictEqual(second, { kind: "link", to_env: "env-9", to_thread: "t9", title: "the other one" });
  assert.equal(rest.length, 0);
  assert.equal(link({ streaming: true, text: "<t3-thread://v1/thread-2>" }).length, 1, "only when the text is whole");
});

const effort = (id: string, ...options: string[]) => ({ id, label: "Effort", type: "select", options: options.map((o, i) => ({ id: o, label: o.toUpperCase(), ...(i === 0 ? { isDefault: true } : {}) })) });
const config = {
  settings: { projectSettingsOverrides: {}, providerInstances: { one: { driver: "claudeAgent" }, two: { driver: "codex" } }, favorites: [{ provider: "one", model: "c" }], providerModelPreferences: { one: { hiddenModels: ["d"] } }, defaultModelSelection: { instanceId: "one", model: "a" } },
  providers: [
    { instanceId: "one", driver: "claudeAgent", displayName: "One", enabled: true, installed: true, auth: { status: "authenticated" }, usageLimits: { checkedAt: AT, windows: [{ id: "five_hour", kind: "session", label: "5 hours", usedPercent: 71.6, resetsAt: "2026-12-24T22:00:00.000Z" }, { id: "seven_day", kind: "weekly", label: "Week", usedPercent: 40 }] },
      models: [{ slug: "a", name: "Model A", isCustom: false, capabilities: { optionDescriptors: [effort("effort", "high", "low"), { id: "fastMode", label: "Fast", type: "boolean" }] } }, { slug: "b", name: "Model B", isCustom: false, isDefault: true, capabilities: null }, { slug: "c", name: "Model C", isCustom: false, capabilities: null }, { slug: "d", name: "Model D", isCustom: false, capabilities: null }] },
    { instanceId: "two", driver: "codex", displayName: "Two", enabled: true, installed: true, auth: { status: "unauthenticated" }, models: [{ slug: "z", name: "Model Z", isCustom: false, isDefault: true, capabilities: null }] },
  ],
} as unknown as ServerConfig;

test("models: the last used first, then favourites and defaults, and never one that is hidden or signed out", () => {
  const project = { id: "p" } as never;
  const s = (model: string, options?: { id: string; value: string }[]) => ({ instanceId: "one", model, ...(options ? { options } : {}) }) as never;
  assert.deepEqual(usual(config, project), { instanceId: "one", model: "a" });
  const all = offered(config, [{ modelSelection: s("b"), at: 5 }, { modelSelection: s("a"), at: 3 }, { modelSelection: s("d"), at: 9 }], [project]);
  assert.deepEqual(all.map((m) => m.model), ["b", "a", "c"]);
  assert.partialDeepStrictEqual(all[1], { provider: "one", provider_name: "One", name: "Model A", effort_id: "effort", effort: "high", efforts: [{ id: "high", label: "HIGH" }, { id: "low", label: "LOW" }] });
  assert.deepEqual(named(config, s("a", [{ id: "effort", value: "low" }])), { model_name: "Model A", effort: "low", effort_name: "LOW" });
  const low = { provider: "one", model: "a", options: [{ id: "effort", value: "low" }] };
  assert.deepEqual(chosen(config, null, s("a", [{ id: "effort", value: "high" }]), low), { instanceId: "one", model: "a", options: [{ id: "effort", value: "low" }, { id: "fastMode", value: false }] });
  assert.equal(typeof chosen(config, null, null, { ...low, options: [{ id: "effort", value: "extreme" }] }), "string");
  assert.equal(typeof chosen(config, null, null, { provider: "two", model: "z" }), "string");
  assert.deepEqual(limits(config, Date.parse(AT)), [{ name: "One", label: "5 hours", percent: 71, resets_ms: Date.parse("2026-12-24T22:00:00.000Z") }]);
  assert.deepEqual(limits(config, Date.parse("2026-12-24T23:00:00.000Z")), []);
});
