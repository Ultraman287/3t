/**
 * What waits for a person in one thread. Every request is shown. If it cannot be answered here, `why` gives the lasting
 * reason first, so that the wearer knows whether another device would help. The table is in docs/PROTOCOL.md, section 6.
 */
import type { OrchestrationV2ThreadProjection, OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { WorkflowQuestion } from "@t3tools/contracts/workflow";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { getUserQueuedThreadRuns } from "@t3tools/client-runtime/state/thread-workflows";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import * as DateTime from "effect/DateTime";
import { createHash } from "node:crypto";
import { type Ask, LIMITS } from "../protocol.ts";
import { byteLength, clean, keepStart, shortId } from "../text.ts";
import { asText, defined, short } from "./item.ts";
import { planWaits } from "./row.ts";

type Request = OrchestrationV2ThreadProjection["runtimeRequests"][number];
type Turn<K extends OrchestrationV2TurnItem["type"]> = Extract<OrchestrationV2TurnItem, { type: K }>;
type Draft = Omit<Ask, "digest" | "can" | "complete" | "why" | "why_text"> & { why?: Ask["why"]; why_text?: string; complete?: boolean };

const WORDS: Partial<Record<NonNullable<Ask["why"]>, string>> = {
  read_only: "The app was started for reading only",
  other_device: "Open this thread in T3 on your phone or computer",
  offline: "This machine is away",
  incomplete: "Not all of this request is here. Open this thread in T3",
  not_allowed: "This headset was started without the right to send to this thread",
  scope: "This login may only read. Pair again with a link that allows sending",
  unsupported: "This cannot be answered from here yet. Open this thread in T3",
};
/** What stands in the way of sending to a thread, whatever is asked. `off` is a core that was started to read only. */
export type Reach = "off" | "not_allowed" | "scope" | "yes";
const ANSWERED_HERE = new Set<Ask["kind"]>(["approval", "question", "plan", "queued"]);
export const APPROVALS: Record<string, string> = {
  command: "Run a command", "file-read": "Read a file", "file-change": "Change a file", permission: "Grant a permission", "mcp-elicitation": "Allow an app",
};
const PENDING = new Set(["pending", "waiting"]);

const at = (t: DateTime.Utc): number => DateTime.toEpochMillis(t);
const body = (s: string): string => keepStart(clean(s), LIMITS.askText);

/** Any change of what is shown changes the digest, so an answer can never meet another question. */
function finish(d: Draft, online: boolean, reach: Reach): Ask {
  const complete = d.complete !== false && byteLength(d.text ?? "") < LIMITS.askText - 3;
  const why = d.why ?? (
    reach !== "off" && !ANSWERED_HERE.has(d.kind) ? "unsupported" : d.state !== "pending" ? "not_pending" : !complete ? "incomplete"
    : reach === "not_allowed" || reach === "scope" ? reach : !online ? "offline" : reach === "off" ? "read_only" : undefined);
  const shown = { ...d, id: shortId(d.id), ...(d.item === undefined ? {} : { item: shortId(d.item) }), complete };
  // T3 wants the right to change settings for these, which this login never has.
  if (reach !== "off" && shown.options) shown.options = shown.options.map((o) => (o.project_wide ? { ...o, warning: short(`${o.warning ?? ""} Not possible from this headset`) } : o));
  const digest = createHash("sha256").update(JSON.stringify(shown)).digest("hex").slice(0, 16);
  if (why === undefined) return defined<Ask>({ ...shown, can: d.kind === "question" && d.what === "async" ? ["answer", "dismiss"] : ["answer"], digest });
  return defined<Ask>({ ...shown, can: [], why, why_text: d.why_text ?? WORDS[why], digest });
}

export interface AskInput {
  projection: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems" | "plans" | "runs" | "attempts" | "messages">;
  /** The thread's row, for what is not part of the timeline. */
  shell: EnvironmentThreadShell | undefined;
  online: boolean;
  /** Absent means off. */
  reach?: Reach;
  /** Threads under this one that wait for a person: subagents and side chats. They have no card, so this is where they show. */
  children?: readonly Child[];
}
export interface Child {
  shell: EnvironmentThreadShell;
  /** The thread's own: it can be on another machine, and --act may name only one of the two. */
  online: boolean;
  reach: Reach;
  /** Its machine, if that is another one than the parent's. */
  env?: string;
  /** Null until it is loaded. */
  projection: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems"> | null;
}

export function mapAsks({ projection, shell, online, reach = "off", children = [] }: AskInput): Ask[] {
  const drafts: Draft[] = [];
  for (const request of projection.runtimeRequests) if (!isAutomatic(request)) drafts.push(runtimeRequest(request, projection.turnItems));
  const origin = new Map<Draft, Child>();
  for (const child of children) for (const draft of childRequests(child)) (drafts.push(draft), origin.set(draft, child));
  // As in T3's timeline: cards of turns that were rolled back or edited away wait for nobody.
  const isVisible = createOrchestrationV2TurnItemVisibility({ runs: projection.runs, attempts: projection.attempts, items: projection.turnItems });
  for (const item of projection.turnItems) {
    const draft = isVisible(item) ? card(item) : null;
    if (draft !== null) drafts.push(draft);
  }
  // T3's row says whether a plan still waits; a plan's own status stays `active` after it was built.
  const plan = shell !== undefined && planWaits(shell) ? projection.plans.findLast((p) => p.kind === "proposed_plan") : undefined;
  if (plan?.kind === "proposed_plan") {
    const item = projection.turnItems.findLast((i) => i.type === "proposed_plan" && i.planId === plan.id);
    drafts.push(defined<Draft>({ id: plan.id, kind: "plan", state: "pending", created_ms: item ? at(item.updatedAt) : 0, title: "A plan is ready", text: body(plan.markdown), item: item?.id, confirm: "hold" }));
  }
  const queued: Draft[] = [];
  for (const run of getUserQueuedThreadRuns(projection).toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal) || a.ordinal - b.ordinal)) {
    const message = projection.messages.find((m) => m.id === run.userMessageId);
    queued.push(
      defined<Draft>({
        id: run.id, kind: "queued", state: "pending", created_ms: at(run.requestedAt), title: "Queued message", complete: message !== undefined,
        text: message === undefined ? undefined : body(message.context?.guest?.text ?? message.text), item: projection.turnItems.find((i) => i.type === "user_message" && i.messageId === run.userMessageId)?.id, confirm: "press",
        // Only one of the first two is possible at a time. A core that cannot send names both.
        options: [{ id: "start", label: "Send now" }, { id: "steer", label: "Join the running turn" }, { id: "cancel", label: "Remove" }]
          .filter((o) => reach === "off" || o.id !== (shell?.runtime?.activeRunId ? "start" : "steer")),
      }),
    );
  }
  for (const task of shell?.pendingBackgroundTasks ?? []) {
    if (!task.needsUserAction) continue;
    drafts.push(
      defined<Draft>({
        id: task.taskId, kind: "outside", what: task.kind, state: "pending", created_ms: Date.parse(task.needsUserActionAt ?? "") || 0,
        title: short(task.description ?? "") || "Something to do outside T3", text: task.command && body(task.command), blocking: task.awaited, why: "nothing_to_answer",
      }),
    );
  }
  // The row only counts guest messages; their text needs a request of its own in T3.
  const guests = shell?.pendingGuestMessageCount ?? 0;
  if (guests > 0) {
    drafts.push({
      id: "guests", kind: "guest", state: "pending", created_ms: Date.parse(shell!.updatedAt) || 0, complete: false, confirm: "hold",
      title: guests === 1 ? "A guest wrote" : `${guests} messages from guests`,
    });
  }
  // The queue goes last and in the order in which T3 will run it, which its owner may have changed.
  return [...drafts.toSorted((a, b) => a.created_ms - b.created_ms), ...queued].map((d) => {
    const from = origin.get(d);
    return from === undefined ? finish(d, online, reach) : finish(d, from.online, from.reach);
  });
}

/** The server renews its own logins; T3 shows these to nobody. */
const isAutomatic = (request: Request): boolean => request.kind === "auth_refresh";

/** `owner` is where an answer would go. While the child loads, or if it cannot be read, its request is at least named. */
function childRequests({ shell, projection, env }: Child): Draft[] {
  const from = short(shell.title) || "Subagent";
  const waiting = (projection?.runtimeRequests ?? []).filter((r) => r.status === "pending" && !isAutomatic(r));
  if (waiting.length > 0) return waiting.map((r) => {
    // Its entry is in the child's timeline, not in the one shown.
    const { item: _item, ...draft } = runtimeRequest(r, projection!.turnItems);
    return { ...draft, owner: shell.id, ...(env === undefined ? {} : { owner_env: env }), from: draft.from === undefined ? from : `${from}, ${draft.from}` };
  });
  const known = shell.source.pendingRuntimeRequest;
  if (known?.kind === "auth_refresh") return [];
  const kind = known === null ? "other" : known.kind === "user_input" ? "question" : APPROVALS[known.kind] === undefined ? "other" : "approval";
  return [{
    id: known?.id ?? `child ${shell.id}`, kind, ...(known === null ? {} : { what: known.kind }), state: "pending", owner: shell.id, ...(env === undefined ? {} : { owner_env: env }), from, blocking: true, complete: false,
    created_ms: known === null ? Date.parse(shell.updatedAt) || 0 : at(known.createdAt), title: (known && APPROVALS[known.kind]) ?? (kind === "question" ? "Question" : "Request"),
  }];
}

function runtimeRequest(request: Request, items: readonly OrchestrationV2TurnItem[]): Draft {
  const state = request.status === "resolved" ? "answered" : request.status;
  const base = { id: request.id, state, created_ms: at(request.createdAt), blocking: request.responseCapability.type === "message" ? false : true } as const;
  const lasting = state === "pending" && request.responseCapability.type === "not_resumable" ? ({ why: "not_resumable", why_text: short(request.responseCapability.reason) } as const) : {};
  if (request.kind === "user_input") {
    const item = items.findLast((i): i is Turn<"user_input_request"> => i.type === "user_input_request" && i.requestId === request.id);
    const async = item?.responseMode === "message" || request.responseCapability.type === "message";
    return defined<Draft>({
      ...base, kind: "question", title: short(item?.questions[0]?.header ?? "") || "Question", item: item?.id, confirm: "press", complete: item !== undefined, blocking: !async,
      what: async ? "async" : undefined, questions: item?.questions.map(question), result: answers(request, item), result_by: item?.answeredBy && short((item.answeredBy as { title?: string }).title ?? "Another thread"), ...lasting,
    });
  }
  const item = items.findLast((i): i is Turn<"approval_request"> => i.type === "approval_request" && i.requestId === request.id);
  const title = APPROVALS[request.kind];
  if (title === undefined) {
    return defined<Draft>({ ...base, kind: "other", what: request.kind, title: short(`Request: ${request.kind}`), text: item?.prompt && body(item.prompt), item: item?.id, why: "unsupported" });
  }
  const hooks = item?.pushHooks;
  const text = [
    item?.prompt ?? "",
    hooks && [`Branch: ${hooks.branch}`, `Files: ${hooks.files.join(", ")}`, "Commands:", ...hooks.commands.map((c) => `${c.name}: ${c.command}`)].join("\n"),
  ].filter(Boolean).join("\n\n");
  return defined<Draft>({
    ...base, kind: "approval", what: hooks ? "push-hooks" : request.kind, title, text: text === "" ? undefined : body(text), item: item?.id,
    // Without its entry nobody can tell what is being approved.
    complete: item !== undefined && text !== "" && ![item.reason, item.appName, item.fullAccessOverride, ...(item.options ?? []).flatMap((o) => [o.label, o.warning])].some((s) => byteLength(s ?? "") > LIMITS.short),
    reason: item?.reason && short(item.reason), from: item?.appName && short(item.appName), confirm: "hold",
    warning: hooks ? "These commands run on this machine" : item?.fullAccessOverride && `Asks although full access is on: ${item.fullAccessOverride}`,
    options: (item?.options ?? DEFAULT_OPTIONS).map((o) =>
      defined<NonNullable<Ask["options"]>[number]>({ id: o.decision, label: short(o.label), warning: o.warning && short(o.warning), project_wide: o.scope === "project" || undefined }),
    ),
    result: request.decision && short(request.decision), ...lasting,
  });
}

/** What T3's own clients offer when the provider names no choices. */
export const DEFAULT_OPTIONS: NonNullable<Turn<"approval_request">["options"]> = [
  { decision: "accept", label: "Allow" },
  { decision: "acceptForSession", label: "Allow for this session" },
  { decision: "decline", label: "Deny" },
];

function question(q: Turn<"user_input_request">["questions"][number]): NonNullable<Ask["questions"]>[number] {
  return defined({
    id: q.id, header: short(q.header), text: clean(q.question),
    options: q.options.length === 0 ? undefined : q.options.map((o) => defined<NonNullable<Ask["options"]>[number]>({ id: o.value ?? o.label, label: o.label, text: short(o.description), preview: o.preview && clean(o.preview) })),
    multi: q.multiSelect || undefined, min: q.minSelections ?? (q.multiSelect ? 1 : undefined), custom: q.allowCustomAnswer ?? true, required: q.required ?? true, initial: q.initialAnswer,
  });
}

function answers(request: Request, item: Turn<"user_input_request"> | undefined): string | undefined {
  if (request.answers === undefined) return undefined;
  const header = new Map(item?.questions.map((q) => [q.id, q.header]));
  return short(Object.entries(request.answers).map(([id, a]) => `${header.get(id) ?? id}: ${Array.isArray(a) ? a.join(", ") : asText(a)}`).join("; "));
}

/** A question from a workflow run. It belongs to the machine; `owner` is the thread it grew out of. */
export function mapWorkflowQuestion(q: WorkflowQuestion, online: boolean, reach: Reach = "off"): Ask {
  const { title, choices, choiceDetails, ...rest } = (typeof q.request === "object" && q.request !== null && !Array.isArray(q.request) ? q.request : { question: q.request }) as Record<string, unknown>;
  type Choice = { value: string; description?: string; requireReason?: boolean };
  const details = new Map((Array.isArray(choiceDetails) ? (choiceDetails as Choice[]) : []).map((c) => [c.value, c]));
  const options = (Array.isArray(choices) ? choices : []).map(String).map((value) =>
    defined<NonNullable<Ask["options"]>[number]>({ id: value, label: short(value), text: details.get(value)?.description && short(details.get(value)!.description!), needs_words: details.get(value)?.requireReason || undefined }),
  );
  return finish(
    defined<Draft>({
      id: `${q.runId}/${q.name}`, kind: "workflow", state: "pending", created_ms: Date.parse(q.askedAt) || 0, title: short(typeof title === "string" ? title : q.name), what: q.kind && short(q.kind),
      owner: q.thread?.threadId, blocking: true, confirm: "hold", options: options.length > 0 ? options : undefined,
      // The request is free form. Whatever is not understood is shown as it came.
      text: Object.keys(rest).length > 0 ? body(asText(rest)) : undefined,
    }),
    online,
    reach,
  );
}

/** Requests that live in a timeline entry of their own. */
function card(item: OrchestrationV2TurnItem): Draft | null {
  const base = { id: item.id, item: item.id, created_ms: at(item.startedAt ?? item.updatedAt) };
  const stateOf = (status: string, done: readonly string[]): Draft["state"] =>
    PENDING.has(status) ? "pending" : done.includes(status) ? "answered" : status === "expired" ? "expired" : status === "cancelled" || status === "declined" ? "cancelled" : "other";
  switch (item.type) {
    case "secret_request":
      return defined<Draft>({
        ...base, kind: "secret", state: stateOf(item.secretStatus, ["saved", "provided", "completed"]), title: short(item.label), reason: short(item.reason), blocking: item.status === "waiting", why: "other_device",
        fields: item.fields?.map((f) => defined({ name: short(f.name), label: short(f.label), secret: f.secret ?? true, optional: f.optional })) ?? [{ name: "value", label: short(item.label), secret: true }],
        result: PENDING.has(item.secretStatus) ? undefined : item.secretStatus,
      });
    case "link_request":
      return defined<Draft>({
        ...base, kind: "link_machine", state: stateOf(item.linkStatus, ["linked", "accepted"]), title: "Link another machine", reason: short(item.reason), blocking: item.status === "waiting", why: "other_device",
        text: body([item.label && `Machine: ${item.label}`, item.hint && `Hint: ${item.hint}`, item.requestedAccess && `Access asked for: ${item.requestedAccess}`].filter(Boolean).join("\n")) || undefined,
        result: PENDING.has(item.linkStatus) ? undefined : short(item.failure ?? item.linkedLabel ?? item.linkStatus),
      });
    case "handoff_request":
      return defined<Draft>({
        ...base, kind: "handoff", state: stateOf(item.handoffStatus, ["accepted"]), title: "Move this thread to another machine", confirm: "hold",
        text: body([item.label && `Suggested: ${item.label}`, item.continuationPrompt].filter(Boolean).join("\n")) || undefined,
        result: PENDING.has(item.handoffStatus) ? undefined : short(item.failure ?? item.acceptedLabel ?? item.handoffStatus),
      });
    case "feedback_request":
      return defined<Draft>({
        ...base, kind: "feedback", state: stateOf(item.feedbackStatus, ["sent"]), title: short(item.preview.subject), confirm: "hold", warning: "This report leaves your machines", text: body(JSON.stringify(item.preview, null, 1)),
        options: [{ id: "send", label: "Send to the T3 team" }, { id: "decline", label: "Don't send" }], result: PENDING.has(item.feedbackStatus) ? undefined : item.feedbackStatus,
      });
    default:
      return null;
  }
}
