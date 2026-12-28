/**
 * An action as T3's commands, the sending of them, and what T3 holds afterwards. Everything that T3 does not check itself is
 * checked here, against what the wearer was shown: T3 takes a choice that was never offered and hands the agent a cancel.
 * The facts about T3 behind this are in docs/T3_REQUESTS.md, section 6.
 */
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { deriveLatestThreadRun, deriveThreadStructureRuntime } from "@t3tools/client-runtime/state/thread-execution";
import { getUserQueuedThreadRuns } from "@t3tools/client-runtime/state/thread-workflows";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  OrchestrationV2Command, type OrchestrationV2GetThreadProjectionInput, OrchestrationV2ThreadLaunchInput, type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig } from "@t3tools/contracts/server";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { createHash } from "node:crypto";
import { type Act, type Look, type Mark, type Prepared, Refusal, type Sent, type Step } from "../acts.ts";
import { APPROVALS, DEFAULT_OPTIONS } from "../map/ask.ts";
import { short } from "../map/item.ts";
import { withoutAddresses } from "../map/env.ts";
import type { Ask, Do, Op } from "../protocol.ts";
import { shortId } from "../text.ts";
import { chosen, usual } from "./models.ts";

/** What acting needs to know of a thread's row. */
export type Shell = Pick<EnvironmentThreadShell, "runtimeMode" | "interactionMode" | "pinnedAt" | "settledOverride" | "snoozedUntil" | "modelSelection"> & {
  /** Only a listed thread says it. */
  projectId?: OrchestrationProjectShell["id"];
  runtime: { activeRunId: string | null } | null;
  latestRun: { runId: string } | null;
};

/** The same of an open thread that T3 keeps no row of, because it is an agent that rests. */
export function restingShell(projection: OrchestrationV2ThreadProjection): Shell {
  const { thread } = projection;
  const iso = (at: DateTime.Utc | null | undefined): string | null => (at ? DateTime.formatIso(at) : null);
  return {
    modelSelection: thread.modelSelection, projectId: thread.projectId, runtimeMode: thread.runtimeMode, interactionMode: thread.interactionMode, settledOverride: thread.settledOverride, pinnedAt: iso(thread.pinnedAt), snoozedUntil: iso(thread.snoozedUntil),
    runtime: deriveThreadStructureRuntime(projection), latestRun: deriveLatestThreadRun(projection),
  };
}

/** What may be done to a thread now. `steer` is `send` in that mode. Requests, queued messages among them, say it themselves. */
export const threadOps = (shell: Pick<Shell, "runtime">): string[] => [
  "send", ...(shell.runtime?.activeRunId ? ["steer", "stop"] : ["settle"]), "visit", "pin", "snooze", "access", "plan_mode", "model", "aside",
];
const MISSING: Partial<Record<Op, string>> = {
  force_stop: "Force stop is not possible from here yet. Use T3 on another device",
  group: "Groups cannot be changed from here yet",
};

/** For how long after the press the same bytes may be sent again. A stop or a setting that comes late does harm. */
const WINDOW_MS = 120_000;
const SOON_MS = 30_000;
/** By how much the headset's clock may be ahead of a server's. */
const CLOCKS_MS = 5 * 60_000;
const IMPLEMENT = "Implement the plan.";

type Projection = OrchestrationV2ThreadProjection;
type Run = Projection["runs"][number];
const OVER = new Set<Run["status"]>(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);

/** What the core shows at this moment. */
export interface Sight {
  shell: Shell | undefined;
  /** Of an open thread or one under it, by T3's id; `env` for one on another machine. */
  projection(thread: string, env?: string): Projection | null;
  /** As sent to the interface. */
  asks: readonly Ask[];
  projects: readonly OrchestrationProjectShell[];
  config: ServerConfig | null;
}

const refuse = (reason: Refusal["reason"], text: string): never => {
  throw new Refusal(reason, text);
};
const gone = (text: string): never => refuse("changed", text);
const digest = (...parts: string[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
/** An id made from the action itself: even if the record were lost, the same action could not arrive twice. */
const madeId = (d: Do, what: string): string => `frame-${what}-${digest(what, d.u, d.env, d.thread, d.op, JSON.stringify(d.args)).slice(0, 32)}`;
const madeUuid = (d: Do): string => {
  const h = digest("thread", d.u, d.env, JSON.stringify(d.args));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const readCommand = Schema.decodeUnknownSync(OrchestrationV2Command);
const readLaunch = Schema.decodeUnknownSync(OrchestrationV2ThreadLaunchInput);

type Raw = { type: string } & Record<string, unknown>;

export function prepare(d: Do, see: Sight): Prepared {
  const missing = MISSING[d.op];
  if (missing !== undefined) refuse("unsupported", missing);
  if (d.op === "launch") return launch(d, see);
  if (see.shell === undefined) gone("This thread is not there any more");
  const command = (body: Raw, n = 0): Step => {
    const whole = { ...body, commandId: madeId(d, `command-${n}`), threadId: body.threadId ?? d.thread };
    try {
      readCommand(whole);
    } catch {
      refuse("bad_request", "T3 would not understand this");
    }
    return { call: "dispatch", body: JSON.stringify(whole) };
  };
  const make = (key: string, mark: Omit<Mark, "thread"> & { thread?: string }, steps: Step[], watch: boolean, windowMs = SOON_MS): Prepared => ({
    key: key === "" ? "" : `${key} ${mark.thread ?? d.thread} ${mark.id}`, mark: { thread: d.thread, ...mark }, steps, watch, windowMs,
  });
  const value = (name: string, was: string, want: string, body: Raw): Prepared => make("value", { is: "value", id: name, was, want }, [command(body)], false);
  const { shell } = see as { shell: Shell };

  switch (d.op) {
    case "send":
      return message(d, see, command, make);
    case "answer":
      return answer(d, see, command, make);
    case "dismiss": {
      const { request, owner, there } = requestOf(shown(d, d.args, see, "dismiss"), d, see);
      return { ...make("ask", { is: "dismiss", thread: owner, id: request.id }, [command({ type: "thread.user-input.dismiss", threadId: owner, requestId: request.id })], false, WINDOW_MS), ...there };
    }
    case "stop": {
      const run = workingRun(d.args.run, shell);
      // Without `holdQueue` the next queued message would start at once.
      return make("stop", { is: "stop", id: run }, [command({ type: "run.interrupt", runId: run, holdQueue: true })], true);
    }
    case "queue":
      return queue(d, d.args.run, d.args.act, see, command, make);
    case "visit": {
      const at = new Date().toISOString();
      return make("", { is: "value", id: "visit", want: at }, [command({ type: "thread.visit", visitedAt: at, opened: true })], false);
    }
    case "pin":
      return value("pin", onOff(shell.pinnedAt !== null), onOff(d.args.on), { type: d.args.on ? "thread.pin" : "thread.unpin" });
    case "settle":
      return value("settle", onOff(shell.settledOverride === "settled"), onOff(d.args.on),
        // Something may have started since the wearer looked. T3 then refuses.
        d.args.on ? { type: "thread.settle", ...(shell.latestRun ? { expectedLatestRunId: shell.latestRun.runId } : {}) } : { type: "thread.unsettle", reason: "user" });
    case "snooze": {
      const until = d.args.until_ms;
      if (until !== 0 && (until <= Date.now() || until > 8.64e15)) refuse("bad_request", "That time is over");
      const iso = until === 0 ? "" : new Date(until).toISOString();
      return value("snooze", shell.snoozedUntil ?? "", iso, until === 0 ? { type: "thread.unsnooze", reason: "user" } : { type: "thread.snooze", snoozedUntil: iso });
    }
    case "access":
      return value("access", shell.runtimeMode, d.args.mode, { type: "thread.runtime-mode.set", runtimeMode: d.args.mode });
    case "plan_mode": {
      const mode = d.args.on ? "plan" : "default";
      return value("plan_mode", shell.interactionMode, mode, { type: "thread.interaction-mode.set", interactionMode: mode });
    }
    case "model": {
      if (see.config === null) return refuse("offline", "This machine has not said yet what it can run");
      const want = chosen(see.config, shell.projectId ?? null, shell.modelSelection, d.args);
      if (typeof want === "string") return refuse("bad_request", want);
      return value("model", sameModel(shell.modelSelection), sameModel(want), { type: modelSelectionCommandType(shell.modelSelection.instanceId, want), modelSelection: want });
    }
    case "aside": {
      if (d.args.text.trim() === "") refuse("bad_request", "There is nothing to send");
      const thread = madeUuid(d);
      return {
        ...make("", { is: "launch", thread, id: madeId(d, "message") }, [
          command({ type: "thread.fork", createdBy: "user", creationSource: "web", sourceThreadId: d.thread, targetThreadId: thread, sourcePoint: { type: "latest_stable" }, title: "Side chat", sideChat: true }),
          command({ ...said(d, d.args.text), threadId: thread, deliveryIntent: "auto", dispatchMode: { type: "start_immediately" } }, 1),
        ], true, WINDOW_MS),
        makes: thread,
      };
    }
    default:
      return refuse("unsupported", "This is not possible from here yet");
  }
}

type Commander = (body: Raw, n?: number) => Step;
type Maker = (key: string, mark: Omit<Mark, "thread"> & { thread?: string }, steps: Step[], watch: boolean, windowMs?: number) => Prepared;
/** A model and its options, in one order. */
const sameModel = (s: ModelSelection): string => JSON.stringify([s.instanceId, s.model, ...(s.options ?? []).map((o) => `${o.id}=${o.value}`).sort()]);
const onOff = (on: boolean): string => (on ? "on" : "off");

// ---------------------------------------------------------------------------------------------------------------- messages

/** T3's id of the turn that the wearer saw at work. */
function workingRun(seen: string, shell: Shell): string {
  const now = shell.runtime?.activeRunId ?? null;
  if (now === null) gone("This turn is over already");
  return shortId(now!) === seen ? now! : gone("Another turn is running now");
}

function message(d: Extract<Do, { op: "send" }>, see: Sight, command: Commander, make: Maker): Prepared {
  const { text, mode, run, plan, guest } = d.args;
  if (d.args.picture !== undefined) {
    const { picture, ...args } = d.args;
    const prepared = message({ ...d, args }, see, command, make);
    return { ...prepared, steps: [{ call: "picture", body: JSON.stringify({ path: picture }) }, ...prepared.steps] };
  }
  if (text.trim() === "") refuse("bad_request", "There is nothing to send");
  if (guest !== undefined) refuse("unsupported", "Messages of guests cannot be passed on from here yet");
  if (mode === "restart") refuse("unsupported", "Stop the turn first, then send");
  if (plan !== undefined) {
    if (mode === "steer") refuse("bad_request", "A plan starts a turn of its own");
    if (run !== undefined) workingRun(run, see.shell!);
    return implement(d, plan, text, see, command, make);
  }
  const active = see.shell!.runtime?.activeRunId ?? null;
  const target = run !== undefined ? workingRun(run, see.shell!) : active;
  if (mode === "steer" && target === null) gone("No turn is running that this could join");
  return make("", { is: "message", id: madeId(d, "message") }, [
    command({
      ...said(d, text),
      ...(mode === "steer" ? { dispatchMode: { type: "steer_active", targetRunId: target } }
        : mode === "queue" ? { dispatchMode: { type: "queue_after_active" } }
        : { deliveryIntent: "auto", dispatchMode: { type: "start_immediately" } }),
    }),
  ], true, WINDOW_MS);
}

const said = (d: Do, text: string): Raw => ({ type: "message.dispatch", createdBy: "user", creationSource: "web", messageId: madeId(d, "message"), text, attachments: [] });

/** T3 has no answer to a plan. Its clients leave plan mode and send a message; naming the plan makes a second try fail. */
function implement(d: Do, seen: string, text: string, see: Sight, command: Commander, make: Maker): Prepared {
  const ask = see.asks.find((a) => a.kind === "plan" && a.id === seen);
  if (ask === undefined || !ask.can.includes("answer")) gone("This plan does not wait any more");
  const plan = see.projection(d.thread)?.plans.find((p) => shortId(p.id) === seen);
  if (plan === undefined) return gone("This plan is not there any more");
  const prepared = make("plan", { is: "message", id: madeId(d, "message") }, [
    command({ type: "thread.interaction-mode.set", interactionMode: "default" }),
    command({ ...said(d, text), deliveryIntent: "auto", dispatchMode: { type: "start_immediately" }, sourcePlanRef: { threadId: d.thread, planId: plan.id } }, 1),
  ], true, WINDOW_MS);
  return { ...prepared, key: `plan ${d.thread} ${plan.id}` };
}

function queue(d: Do, seen: string, act: string, see: Sight, command: Commander, make: Maker): Prepared {
  const projection = see.projection(d.thread);
  const run = projection === null ? undefined : getUserQueuedThreadRuns(projection).find((r) => shortId(r.id) === seen);
  if (run === undefined) return gone("This message does not wait in the queue any more");
  const active = see.shell!.runtime?.activeRunId ?? null;
  if (act === "start" && active !== null) gone("A turn is running. The message can join it, or wait");
  if (act === "steer" && active === null) gone("No turn is running that this could join");
  const body: Raw =
    act === "cancel" ? { type: "queued-run.cancel", runId: run.id }
    : act === "start" ? { type: "queued-run.start", runId: run.id }
    : { type: "queued-message.promote-to-steer", queuedRunId: run.id, targetRunId: active };
  return make("queue", { is: "queue", id: run.id, want: act }, [command(body)], false, WINDOW_MS);
}

// ----------------------------------------------------------------------------------------------------------------- answers

/** The request as the wearer saw it, or nothing is sent. */
function shown(d: Do, args: { ask: string; digest: string }, see: Sight, what: "answer" | "dismiss"): Ask {
  const ask = see.asks.find((a) => a.id === args.ask);
  if (ask === undefined) return gone("This request is not there any more");
  if (ask.state !== "pending") return gone(ask.result ? `Already answered: ${ask.result}` : "This request does not wait any more");
  if (ask.digest !== args.digest) return gone("This request has changed. Read it again");
  if (!ask.can.includes(what)) refuse(ask.why === "scope" || ask.why === "offline" || ask.why === "not_allowed" ? ask.why : "unsupported", ask.why_text ?? "This cannot be done from here");
  return ask;
}

function requestOf(ask: Ask, d: Do, see: Sight) {
  const owner = ask.owner ?? d.thread;
  const projection = see.projection(owner, ask.owner_env);
  const request = projection?.runtimeRequests.find((r) => shortId(r.id) === ask.id);
  if (request === undefined || request.status !== "pending") return gone("This request does not wait any more");
  return { request, owner, there: ask.owner_env === undefined ? {} : { env: ask.owner_env }, items: projection!.turnItems };
}

function answer(d: Extract<Do, { op: "answer" }>, see: Sight, command: Commander, make: Maker): Prepared {
  const ask = shown(d, d.args, see, "answer");
  const { option, answers, feedback } = d.args;
  const only = (wrong: unknown): unknown => wrong !== undefined && refuse("bad_request", "This answer does not fit the request");
  if (ask.kind === "plan") {
    only(answers);
    if (option !== undefined && option !== "") only(option);
    return implement(d, ask.id, feedback || IMPLEMENT, see, command, make);
  }
  if (ask.kind === "queued") {
    only(answers ?? feedback);
    if (!ask.options?.some((o) => o.id === option)) refuse("bad_request", "This was not offered");
    return queue(d, ask.id, option!, see, command, make);
  }
  const { request, owner, there, items } = requestOf(ask, d, see);
  const respond = (more: object, want: string): Prepared => ({
    ...make("ask", { is: "answer", thread: owner, id: request.id, want }, [command({ type: "runtime-request.respond", threadId: owner, requestId: request.id, ...more })], true, WINDOW_MS), ...there,
  });
  if (request.kind === "user_input") {
    only(option ?? feedback);
    const given = checkAnswers(ask, answers ?? []);
    return respond({ answers: given }, canonical(given));
  }
  if (APPROVALS[request.kind] === undefined) refuse("unsupported", "Open this thread in T3");
  only(answers);
  const item = items.findLast((i) => i.type === "approval_request" && i.requestId === request.id);
  const offered = ((item?.type === "approval_request" ? item.options : undefined) ?? DEFAULT_OPTIONS).find((o) => o.decision === option);
  if (offered === undefined) return refuse("bad_request", "This was not offered");
  if (offered.scope === "project") refuse("scope", "Remembering this for the project needs the right to change settings. Choose another answer, or answer in T3");
  if (feedback !== undefined && feedback !== "" && (offered.decision !== "decline" || request.responseCapability.type !== "live" || request.responseCapability.supportsFeedback !== true)) {
    refuse("bad_request", "Words cannot go with this answer");
  }
  return respond({ decision: offered.decision, ...(feedback ? { feedback } : {}) }, offered.decision);
}

/** T3 does not compare an answer with the question, so all of its rules are applied here. */
export function checkAnswers(ask: Pick<Ask, "questions" | "what">, given: readonly { question: string; values: readonly string[] }[]): Record<string, string | string[]> {
  const wrong = (text: string): never => refuse("bad_request", text);
  const out: Record<string, string | string[]> = {};
  const questions = ask.questions ?? [];
  if (new Set(given.map((a) => a.question)).size !== given.length || given.some((a) => !questions.some((q) => q.id === a.question))) wrong("This answer does not fit the questions");
  for (const q of questions) {
    const name = q.header || q.text;
    const values = (given.find((a) => a.question === q.id)?.values ?? []).filter((v) => v.trim() !== "");
    if (values.length === 0) {
      if (q.required === true || ask.what === "async") wrong(`Not answered: ${short(name)}`);
      continue;
    }
    if (new Set(values).size !== values.length) wrong(`Chosen twice: ${short(name)}`);
    if (q.multi !== true && values.length > 1) wrong(`Only one answer is possible: ${short(name)}`);
    if (values.length < (q.min ?? 0)) wrong(`At least ${q.min} are needed: ${short(name)}`);
    if (q.custom !== true && values.some((v) => !(q.options ?? []).some((o) => o.id === v))) wrong(`This was not offered: ${short(name)}`);
    // `__proto__` as a key would vanish.
    Object.defineProperty(out, q.id, { value: q.multi === true ? values : values[0]!, enumerable: true, configurable: true });
  }
  if (Object.keys(out).length === 0) wrong("Nothing is answered");
  return out;
}

const canonical = (answers: object): string => JSON.stringify(Object.entries(answers).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, [v].flat()]));

// ------------------------------------------------------------------------------------------------------------- new threads

function launch(d: Extract<Do, { op: "launch" }>, { projects, config }: Sight): Prepared {
  const { text, title, group, group_name } = d.args;
  if (text.trim() === "") refuse("bad_request", "There is nothing to send");
  const project = projects.find((p) => p.id === d.args.project);
  if (project === undefined || project.archivedAt) return gone("This project is not there any more");
  if (config === null) return refuse("offline", "This machine has not said yet what it can run");
  const { settings } = resolveProjectSettings(config.settings, project.id, project);
  // Without a choice of the wearer's, as T3's own clients choose for a new thread.
  const { provider, model: wanted, options } = d.args;
  if ((provider === undefined) !== (wanted === undefined) || (options !== undefined && wanted === undefined)) refuse("bad_request", "A model needs its provider");
  const model = provider !== undefined && wanted !== undefined ? chosen(config, project.id, usual(config, project), { provider, model: wanted, ...(options ? { options } : {}) }) : usual(config, project);
  if (typeof model === "string") return refuse("bad_request", model);
  if (!model) return refuse("t3", "No agent is set up on this machine");
  const thread = madeUuid(d);
  const body = {
    commandId: madeId(d, "command-0"), creationSource: "web", threadId: thread, projectId: project.id,
    title: title?.trim() || deriveThreadTitleSeed({ text, attachments: [] }) || "New thread", generateTitle: !title?.trim(),
    modelSelection: model, runtimeMode: settings.defaultRuntimeMode, interactionMode: "default",
    workspaceStrategy: settings.defaultThreadEnvMode === "worktree" ? { type: "worktree", ...(settings.newWorktreesStartFromOrigin ? { startFromOrigin: true } : {}) } : { type: "root" },
    ...(group ? { group: { id: group, name: group_name || group } } : {}),
    initialMessage: { messageId: madeId(d, "message"), text, attachments: [] },
  };
  try {
    readLaunch(body);
  } catch {
    refuse("bad_request", "T3 would not understand this");
  }
  return { key: "", steps: [{ call: "launch", body: JSON.stringify(body) }], mark: { is: "launch", thread, id: madeId(d, "message") }, watch: true, windowMs: WINDOW_MS, makes: thread };
}

// ----------------------------------------------------------------------------------------------------------- what T3 answers

export const commandOf = (step: Step): OrchestrationV2Command => readCommand(JSON.parse(step.body));
export const launchOf = (step: Step): OrchestrationV2ThreadLaunchInput => readLaunch(JSON.parse(step.body));

/** T3 may have stored the command and then failed to say so. Its words for that are these; all others are decisions. */
const VAGUE = /^Failed to |SQLITE_|T3 Code server (?:database|could not)|^Provider adapter failed while/;
/** Somebody or something else came first. */
const LATE = /\bis (?:resolved|expired|cancelled|not queued|not active|not interruptible|not pending)\b|already (?:been )?answered/i;

/** `error` is what the call failed with, or undefined when the connection was lost. */
export function sentOf(error: unknown): Sent {
  const { _tag, message = "", detail } = (typeof error === "object" && error !== null ? error : {}) as { _tag?: string; message?: string; detail?: string };
  if (_tag === "EnvironmentAuthorizationError") return { is: "refused", reason: "scope", text: "This login may only read. Pair again with a link that allows sending" };
  if (_tag !== "OrchestrationV2DispatchCommandError" && _tag !== "OrchestrationV2ThreadLaunchError") return { is: "lost" };
  const text = plain(detail ?? message);
  if (text === "" || VAGUE.test(text)) return { is: "vague", text: text || "T3 could not do this" };
  return LATE.test(text) ? { is: "superseded", text } : { is: "refused", reason: "t3", text };
}

/** For people: without the wrapper of a repeated refusal, and without T3's ids. */
const plain = (s: string): string =>
  short(withoutAddresses(s.replace(/^Command \S+ was previously rejected: /, "")).replace(/\b(Runtime request|Queued run|Proposed plan|Thread|Run) \S*[-:]\S* /g, "$1 "));

type Read = (thread: string, fields: NonNullable<OrchestrationV2GetThreadProjectionInput["fields"]>) => Promise<Projection>;
const ms = (t: DateTime.Utc | null | undefined): number => (t ? DateTime.toEpochMillis(t) : 0);

/** `read` asks T3, not the core's memory. It rejects when T3 cannot say. */
export async function look(act: Act, read: Read, exists: (thread: string) => Promise<boolean>): Promise<Look> {
  const { mark } = act;
  if (mark.is === "launch" && !(await exists(mark.thread))) return { is: "absent" };
  if (mark.is === "message" || mark.is === "launch") return lookForMessage(mark.thread, mark.id, act, read);
  if (mark.is === "value") return lookAtValue(mark, (await read(mark.thread, [])).thread);

  const now = await read(mark.thread, ["runs", "runtimeRequests"]);
  if (mark.is === "stop" || mark.is === "queue") {
    const run = now.runs.find((r) => r.id === mark.id);
    if (run === undefined) return { is: "other", text: "This turn is not there any more" };
    if (mark.is === "stop") {
      if (run.status === "interrupted" || run.status === "cancelled") return { is: "delivered" };
      return OVER.has(run.status) ? { is: "other", text: "The turn had ended by itself" } : act.done > 0 ? { is: "here" } : { is: "absent" };
    }
    if (run.status === "queued") return act.done > 0 ? { is: "here" } : { is: "absent" };
    const joined = run.status === "cancelled";
    return joined === (mark.want !== "start") ? { is: "here" } : { is: "other", text: joined ? "This message was removed from the queue" : "This message was sent to the agent already" };
  }
  const request = now.runtimeRequests.find((r) => r.id === mark.id);
  if (request === undefined) return { is: "unclear" };
  if (request.status === "pending") return act.done > 0 ? { is: "here" } : { is: "absent" };
  if (mark.is === "dismiss") return request.status === "cancelled" ? { is: "here" } : { is: "other", text: recorded(request) };
  const same = request.kind === "user_input" ? request.answers !== undefined && canonical(request.answers) === mark.want : request.decision === mark.want;
  if (request.status !== "resolved" || !same) return { is: "other", text: recorded(request) };
  if (request.responseCapability.type === "message") {
    const sent = await lookForMessage(mark.thread, `async-answer:${mark.id}`, act, read);
    return sent.is === "absent" ? { is: "here" } : sent;
  }
  return wasHeard(mark, ms(request.resolvedAt), await read(mark.thread, ["runs", "runtimeRequests", "turnItems"]));
}

const recorded = (r: Projection["runtimeRequests"][number]): string =>
  r.status === "resolved" ? short(`Already answered${r.decision ? `: ${r.decision}` : ""}`) : r.status === "expired" ? "This request has expired" : "This request was cancelled";

/** T3 does not say that an agent took an answer. What it began afterwards does; what was at work beside the question goes on anyway. */
function wasHeard(mark: Mark, resolved: number, { runs, turnItems }: Projection): Look {
  if (turnItems.some((i) => i.id === `turn-item:runtime-request-delivery-failure:${mark.id}`)) return { is: "failed", text: "T3 has the answer but could not confirm that the agent got it" };
  const asked = turnItems.find((i) => (i.type === "approval_request" || i.type === "user_input_request") && i.requestId === mark.id);
  const run = runs.find((r) => r.id === asked?.runId);
  const went = turnItems.some((i) => i !== asked && i.runId === asked?.runId && i.type !== "user_message" && ms(i.startedAt) > resolved);
  return went || (run?.status === "completed" && ms(run.completedAt) > resolved) ? { is: "delivered" } : { is: "here" };
}

async function lookForMessage(thread: string, id: string, act: Act, read: Read): Promise<Look> {
  const { runs, providerTurns, attempts } = await read(thread, ["runs", "providerTurns", "attempts"]);
  const run = runs.find((r) => r.userMessageId === id);
  if (run !== undefined && run.status !== "cancelled") {
    // A turn that was stopped and started again with this message keeps its run and gets a new attempt.
    const turn = providerTurns.findLast((t) => t.runAttemptId !== null && t.runAttemptId === run.activeAttemptId);
    if (run.status === "queued") return { is: "here", text: "Waiting in the queue" };
    if (turn !== undefined && turn.promptDropped !== true && (turn.startedAt !== null || turn.status !== "pending")) return { is: "delivered" };
    if (run.status === "failed" || (OVER.has(run.status) && turn?.promptDropped === true)) return { is: "failed", text: "T3 has the message, but the agent did not start" };
    // An attempt before this one may have had it.
    const before = (attempts ?? []).some((a) => a.runId === run.id && providerTurns.some((t) => t.runAttemptId === a.id && t.promptDropped !== true && t.startedAt !== null));
    if (run.status === "interrupted" && !before) return { is: "failed", text: "T3 has the message, but the turn was stopped before the agent got it" };
    return OVER.has(run.status) ? { is: "delivered" } : { is: "here" };
  }
  // It joined a running turn, and has no turn of its own.
  const { turnItems } = await read(thread, ["turnItems"]);
  const item = turnItems.find((i) => i.type === "user_message" && i.messageId === id);
  if (item !== undefined) {
    if (item.status === "pending") return { is: "here", text: "The agent has not read it yet" };
    if (item.status === "failed" || item.status === "cancelled") return { is: "failed", text: "T3 has the message, but the agent did not read it" };
    // Joined, but an agent that cannot be steered is stopped and started again with it. Its next sign of life tells.
    const since = ms(item.startedAt ?? item.updatedAt);
    const heard = turnItems.some((i) => i.runId === item.runId && i.type !== "user_message" && i.type !== "run_interrupt_request" && ms(i.startedAt ?? i.updatedAt) > since);
    const status = runs.find((r) => r.id === item.runId)?.status ?? "running";
    if (run === undefined && (heard || status === "completed")) return { is: "delivered" };
    if (run === undefined) return OVER.has(status) ? { is: "failed", text: "T3 has the message, but the turn ended before the agent showed that it read it" } : { is: "here" };
  }
  if (run !== undefined) return { is: "other", text: "It was removed from the queue" };
  // T3 gives the newest entries only. If they begin after the press, the message may stand before them. The two clocks may differ.
  const oldest = Math.min(...turnItems.map((i) => ms(i.startedAt ?? i.updatedAt)));
  return turnItems.length > 0 && oldest > act.at_ms - CLOCKS_MS && runs.length > 0 && Math.min(...runs.map((r) => ms(r.requestedAt))) < oldest ? { is: "unclear" } : { is: "absent" };
}

/** T3 may add options of its own to what was chosen. */
const modelNow = (s: ModelSelection, want: string): string => {
  const now = JSON.parse(sameModel(s)) as string[];
  return (JSON.parse(want) as string[]).every((x) => now.includes(x)) ? want : sameModel(s);
};

function lookAtValue({ id, want, was }: Mark, t: Projection["thread"]): Look {
  if (id === "visit") return ms(t.lastVisitedAt) >= Date.parse(want!) ? { is: "here" } : { is: "absent" };
  const now =
    id === "pin" ? onOff(t.pinnedAt != null)
    : id === "settle" ? onOff(t.settledOverride === "settled")
    : id === "snooze" ? (t.snoozedUntil ? new Date(ms(t.snoozedUntil)).toISOString() : "")
    : id === "model" ? modelNow(t.modelSelection, want!)
    : id === "access" ? t.runtimeMode : t.interactionMode;
  return now === want ? { is: "here" } : now === was ? { is: "absent" } : { is: "other", text: "It was changed again since" };
}
