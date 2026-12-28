/**
 * T3's timeline entries as protocol items. Nothing is dropped: whatever this file does not know becomes an `other` item.
 * Texts stay whole here; the session cuts them.
 */
import { resolveMediaSource } from "@t3tools/client-runtime/media-source";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ProjectedTurnItem, OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { replaceThreadLinks, type ThreadLink, threadLinkCandidates, threadLinkLabelText } from "@t3tools/shared/threadLinks";
import { htmlRenderFromToolItem, sentMessageFromToolItem, toolOutputImages } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { type Item, LIMITS } from "../protocol.ts";
import { oneLine, shortId } from "../text.ts";

export interface Context {
  /** Names a file the interface may fetch. The name says nothing about where it is. */
  asset(ref: string, resource: AssetResource): void;
  /** The title of a thread on this machine or on `env`, if the list has it. */
  titleOf(thread: string, env?: string): string | undefined;
  /** The folder a thread works in, for pictures named by a short path. */
  rootOf(thread: string): string | undefined;
  /** This machine. */
  env: string;
}

type State = NonNullable<Item["state"]>;
const STATES: Record<OrchestrationV2TurnItem["status"], State | undefined> = {
  idle: undefined, pending: "pending", running: "running", waiting: "waiting", completed: "done", failed: "failed",
  cancelled: "cancelled", interrupted: "interrupted",
};
const INTENTS = { turn_start: "start", queued_turn: "queued", steer: "steer", promoted_queued_to_steer: "steer" } as const;
const PHASES: Record<string, "commentary" | "partial" | "final"> = { commentary: "commentary", partial_answer: "partial", final_answer: "final" };

export const short = (s: string): string => oneLine(s, LIMITS.short);
const ms = (t: DateTime.Utc | null | undefined): number | undefined => (t ? DateTime.toEpochMillis(t) : undefined);

/** For values T3 types as unknown: shown as they are, bounded, because even a preview of them may be huge. */
export function asText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  const blocks = Array.isArray(value) ? value : (value as { content?: unknown }).content;
  if (Array.isArray(blocks) && blocks.length > 0) {
    const texts = blocks.flatMap((b) => (b?.type === "text" && typeof b.text === "string" ? [b.text as string] : []));
    if (texts.length === blocks.length) return texts.join("\n");
  }
  try {
    return JSON.stringify(value, (key, v) => (typeof v === "string" && v.length > 2_000 && /^(data|blob)$/.test(key) ? "(left out)" : v), 1) ?? "";
  } catch {
    return String(value);
  }
}

/** Leaves absent keys absent: `null` and `undefined` are never sent. */
export function defined<T extends object>(o: { [K in keyof T]: T[K] | undefined | null }): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T;
}

type Base = Pick<Item, "id" | "at_ms"> & { turn?: string; parent?: string; state?: State };

export function mapItem(row: OrchestrationV2ProjectedTurnItem, ctx: Context): Item[] {
  const items = mapBody(row.item, ctx);
  // T3 may hold back the steps of a finished turn behind one entry. They are counted, so that nobody thinks they never were.
  const held = row.item.deferredWork?.itemCount ?? 0;
  if (held > 0) items.push(defined<Item>({ kind: "notice", id: shortId(`${items[0]!.id}#held`), parent: items[0]!.id, at_ms: items[0]!.at_ms, turn: items[0]!.turn, level: "info", what: "steps_held_back", title: `${held} more ${held === 1 ? "step" : "steps"} in T3` }));
  return items;
}

/** The thread a link means. A link of the first kind names no machine and means this one. */
const meant = (link: ThreadLink, ctx: Context): { env: string; thread: string; title: string | undefined } => {
  const all = threadLinkCandidates(link, EnvironmentId.make(ctx.env)).map((r) => ({ env: r.environmentId as string, thread: r.threadId as string, title: ctx.titleOf(r.threadId, r.environmentId) }));
  return all.find((r) => r.title !== undefined) ?? all[0]!;
};

/** A link without words of its own shows the thread's name, not its address. */
const named = (text: string, ctx: Context): string =>
  replaceThreadLinks(text, (link, label) => (label ? undefined : (meant(link, ctx).title ?? "another thread")));

/** The threads that a message links to, each as an entry that can be opened. */
function mentions(text: string, base: Base, ctx: Context): Item[] {
  const out = new Map<string, Item>();
  replaceThreadLinks(text, (link, label) => {
    const { env, thread, title } = meant(link, ctx);
    if (out.size < 8 && shortId(thread) === thread && shortId(env) === env) {
      const { state: _state, ...rest } = base;
      out.set(JSON.stringify([env, thread]), defined<Item>({
        ...rest, kind: "link", id: shortId(`${base.id}#link ${env} ${thread}`), parent: base.id, rel: "mentioned", to_env: env, to_thread: thread,
        title: short(title ?? (label ? threadLinkLabelText(label) : "")) || "Another thread",
      }));
    }
    return undefined;
  });
  return [...out.values()];
}

/** `![what](where)`; where may stand in <> and be followed by a title. Paths with spaces are taken as they are. */
const PICTURE = /!\[([^\]\n]*)\]\(\s*(<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+?)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
const CODE = /(^|\n)[ \t]*(```|~~~)[^]*?(?:\n[ \t]*\2|$)|(`+)[^`\n](?:[^\n]*?[^`\n])?\3(?!`)/g;

/** Takes the pictures out of a message that lie as files on the machine: each becomes an entry of its own, below the words. */
function pictures(text: string, thread: ThreadId, base: Base, ctx: Context): { text: string; items: Item[] } {
  if (!text.includes("![")) return { text, items: [] };
  const code = [...text.matchAll(CODE)].map((m) => [m.index, m.index + m[0].length] as const);
  const items: Item[] = [];
  const left = text.replace(PICTURE, (whole: string, label: string, where: string, at: number) => {
    if (items.length >= 8 || code.some(([from, to]) => at >= from && at < to)) return whole;
    const found = resolveMediaSource(where.replace(/^<|>$/g, ""), { threadId: thread, workspaceRoot: ctx.rootOf(thread), imageEmbed: true });
    if (found?.access !== "environment" || found.kind !== "image") return whole;
    const { state: _state, ...rest } = base;
    const ref = shortId(`shown/${base.id}/${items.length}`);
    ctx.asset(ref, found.resource);
    items.push(defined<Item>({ ...rest, kind: "image", id: shortId(`${base.id}#picture ${items.length}`), parent: base.id, title: short(label) || short(found.name), ref }));
    return "";
  });
  return items.length === 0 ? { text, items } : { text: left.replace(/\n{3,}/g, "\n\n").trim(), items };
}

function mapBody(item: OrchestrationV2TurnItem, ctx: Context): Item[] {
  const base = defined<Base>({
    id: shortId(item.id), at_ms: ms(item.startedAt ?? item.completedAt ?? item.updatedAt) ?? 0,
    turn: item.runId && shortId(item.runId), parent: item.parentItemId && shortId(item.parentItemId), state: STATES[item.status],
  });
  const attached = (files: readonly ChatAttachment[] | undefined): Item[] => (files ?? []).map((a, i) => attachment(a, i, base, ctx));

  switch (item.type) {
    case "user_message": {
      const from = item.linkedSender ?? (item.senderThreadId === undefined ? undefined : { title: ctx.titleOf(item.senderThreadId) ?? "" });
      const main = defined<Item>({
        ...base, kind: "user", text: named(item.text, ctx), intent: INTENTS[item.inputIntent],
        from: item.scheduledTaskId !== undefined ? "schedule" : from !== undefined ? "thread" : "person", from_name: from?.title ? short(from.title) : undefined,
      });
      return [main, ...mentions(item.text, base, ctx), ...attached(item.attachments)];
    }
    case "assistant_message": {
      const shown = item.streaming ? { text: item.text, items: [] } : pictures(item.text, item.threadId, base, ctx);
      return [
        defined<Item>({ ...base, kind: "agent", text: named(shown.text, ctx), phase: item.phase === undefined ? undefined : PHASES[item.phase], streaming: item.streaming || undefined }),
        ...shown.items, ...(item.streaming ? [] : mentions(item.text, base, ctx)), ...attached(item.attachments),
      ];
    }
    case "reasoning":
      return [defined<Item>({ ...base, kind: "reasoning", text: item.text, streaming: item.streaming || undefined })];
    case "proposed_plan":
      return [defined<Item>({ ...base, kind: "plan", plan: shortId(item.planId), plan_state: item.streaming ? "draft" : "active", text: item.markdown, streaming: item.streaming || undefined })];
    case "todo_list":
      return [
        defined<Item>({
          ...base, kind: "todo", title: "To do", text: item.explanation,
          steps: item.steps.slice(0, 200).map((s) => ({ text: short(s.text), state: s.status === "completed" ? ("done" as const) : s.status })),
        }),
      ];
    case "command_execution":
      return [
        defined<Item>({
          ...base, kind: "tool", tool: "command", title: short(item.input) || "Command", text: item.description, detail: item.output,
          more: item.outputOmitted || item.savedOutputPath !== undefined || undefined,
          exited: item.exitCode === undefined ? undefined : true, exit_code: item.exitCode,
        }),
      ];
    case "file_change": {
      const files = item.changes?.length ?? 1;
      return [
        defined<Item>({
          ...base, kind: "tool", tool: "edit", title: short(item.fileName), text: item.changes?.map((c) => `${c.operation} ${c.oldPath ? `${c.oldPath} -> ` : ""}${c.path}`).join("\n"),
          files, added: item.additions, removed: item.deletions, detail: item.diffStr ?? replacement(item.oldStr, item.newStr),
        }),
      ];
    }
    case "file_search":
      return [defined<Item>({ ...base, kind: "tool", tool: "search", title: short(item.pattern ?? "") || "File search", files: item.results?.length, detail: item.results && asText(item.results) })];
    case "web_search":
      return [defined<Item>({ ...base, kind: "tool", tool: "web", title: short(item.patterns?.join(", ") ?? "") || "Web search", detail: item.results && asText(item.results) })];
    case "checkpoint": {
      const total = item.filesTotal ?? {
        count: item.files.length, additions: item.files.reduce((n, f) => n + f.additions, 0), deletions: item.files.reduce((n, f) => n + f.deletions, 0),
      };
      return [
        defined<Item>({
          ...base, kind: "tool", tool: "changes", title: `${total.count} ${total.count === 1 ? "file" : "files"} changed`, files: total.count,
          added: total.additions, removed: total.deletions, more: item.filesOmitted ? true : undefined,
          detail: item.files.map((f) => `${f.path} +${f.additions} -${f.deletions}`).join("\n") || undefined,
        }),
      ];
    }
    case "subagent":
      return [
        defined<Item>({
          ...base, kind: "subagent", title: short(item.title ?? item.prompt) || "Subagent", text: item.progress ?? undefined, result: item.result,
          child_env: item.remoteChild?.environmentId, child_thread: item.remoteChild?.threadId ?? item.childThreadId,
        }),
      ];
    case "dynamic_tool":
      return tool(item, base, ctx);
    case "approval_request":
      return [ask(base, item.requestId, item.reason ?? item.prompt ?? "Approval")];
    case "user_input_request":
      return [ask(base, item.requestId, item.questions[0]?.header ?? "Question")];
    case "secret_request":
      return [ask(base, item.id, item.label)];
    case "link_request":
      return [ask(base, item.id, "Link another machine")];
    case "handoff_request":
      return [ask(base, item.id, "Move this thread to another machine")];
    case "feedback_request":
      return [ask(base, item.id, item.preview.subject)];
    case "system_notice":
      // T3 never says that the sign-in was done, so it stands where it was asked and is not listed as waiting.
      return item.mcpSignIn
        ? [{ ...base, kind: "notice", level: "warning", what: "sign_in", title: short(`Sign in to ${item.mcpSignIn.server}`), text: item.message }]
        : [defined<Item>({ ...base, kind: "notice", level: item.level === "error" || item.level === "warning" ? item.level : "info", what: "system_notice", title: item.title ? short(item.title) : undefined, text: item.message || "System notice" })];
    case "notification":
      return [defined<Item>({ ...base, kind: "notice", level: item.outcome === "failed" ? "error" : "info", what: "notification", title: short(item.summary), text: item.detail })];
    case "error":
      return [
        defined<Item>({
          ...base, kind: "notice", level: "error", what: "error", title: short(item.failure.message) || "Error",
          text: item.retry && `Retry ${item.retry.attempt}${item.retry.maxAttempts === null ? "" : ` of ${item.retry.maxAttempts}`}`,
        }),
      ];
    case "run_interrupt_request":
    case "run_interrupt_result":
      return [defined<Item>({ ...base, kind: "notice", level: "info", what: item.type, text: item.message || (item.type === "run_interrupt_request" ? "Stopping" : "Stopped") })];
    case "compaction":
      return [defined<Item>({ ...base, kind: "notice", level: "info", what: "compaction", title: "Context compacted", text: item.summary })];
    case "handoff":
      return [defined<Item>({ ...base, kind: "notice", level: "info", what: "handoff", title: short(`Continued with ${item.toModel ?? item.toProviderInstanceId}`), text: item.summary })];
    case "fork":
      return [defined<Item>({ ...base, kind: "link", rel: "forked", to_thread: item.targetThreadId, title: short(ctx.titleOf(item.targetThreadId) ?? "Fork") })];
    case "thread_created":
      return [defined<Item>({ ...base, kind: "link", rel: "created", to_thread: item.targetThreadId, title: short(ctx.titleOf(item.targetThreadId) ?? "New thread") })];
    default: {
      // A kind that a later T3 adds. The types say this cannot happen; the network says it can.
      const { type, title, id: _id, ...rest } = item as { type: string; title?: string | null; id: string };
      return [{ ...base, kind: "other", type: short(type), title: short(title ?? "") || short(type), text: asText(rest) }];
    }
  }
}

const ask = (base: Base, id: string, title: string): Item => ({ ...base, kind: "ask", ask: shortId(id), title: short(title) || "Request" });

const replacement = (before: string | undefined, after: string | undefined): string | undefined =>
  before === undefined && after === undefined
    ? undefined
    : [...(before ? before.split("\n").map((l) => `-${l}`) : []), ...(after ? after.split("\n").map((l) => `+${l}`) : [])].join("\n");

/** Items made from one entry share its place; only the first may keep its id. */
const under = (base: Base, n: number): Base => ({ ...base, id: shortId(`${base.id}#${n}`), parent: base.id });

function attachment(a: ChatAttachment, i: number, base: Base, ctx: Context): Item {
  const own = under(base, i + 1);
  if (a.type !== "image") return { ...own, kind: "other", type: "file", title: short(a.name), text: `${a.mimeType}, ${a.sizeBytes} bytes` };
  const ref = shortId(`attachment/${a.id}`);
  ctx.asset(ref, { _tag: "attachment", attachmentId: a.id, fileName: a.name, mimeType: a.mimeType, disposition: "inline" });
  return { ...own, kind: "image", title: short(a.name), ref, mime: a.mimeType };
}

function tool(item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>, base: Base, ctx: Context): Item[] {
  const page = htmlRenderFromToolItem(item);
  if (page !== undefined) {
    const ref = shortId(`render/${page.attachmentId}`);
    ctx.asset(ref, { _tag: "attachment", attachmentId: page.attachmentId, fileName: "page.html", mimeType: "text/html", disposition: "inline" });
    const sizes = page.heights?.slice(0, 16).map(([width, height]) => ({ width: Math.round(width), height: Math.round(height) }));
    return [defined<Item>({ ...base, kind: "visual", title: short(page.title ?? "") || "Page", ref, height: page.height === undefined ? undefined : Math.round(page.height), heights: sizes })];
  }
  const said = sentMessageFromToolItem(item);
  if (said !== undefined) return [{ ...base, kind: "sent", text: said }];

  const input = asText(item.input);
  const main = defined<Item>({
    ...base, kind: "tool", tool: /^mcp__|\./.test(item.toolName ?? "") ? "mcp" : /^read$/i.test(item.toolName ?? "") ? "read" : "other",
    title: short(item.title ?? "") || toolTitle(item.toolName), text: input === "" || input === "{}" ? undefined : input,
    detail: item.outputExpired ? "The result was deleted from history" : item.output === undefined ? undefined : asText(item.output), more: item.outputOmitted,
  });
  const images = toolOutputImages(item.output).map((image, index): Item => {
    const ref = shortId(`tool/${item.id}/${index}`);
    ctx.asset(ref, { _tag: "tool-output-image", threadId: item.threadId, itemId: item.id, index });
    const mime = (image as { mimeType?: string }).mimeType;
    return defined<Item>({ ...under(base, index + 1), kind: "image", title: "Picture", ref, mime });
  });
  // Reading a file by path needs a right this login does not have; the fetch then says so.
  if (item.viewedImagePath !== undefined && images.length === 0) {
    const ref = shortId(`viewed/${item.id}`);
    ctx.asset(ref, { _tag: "media-file", threadId: item.threadId, path: item.viewedImagePath });
    images.push(defined<Item>({ ...under(base, 1), kind: "image", title: short(item.viewedImagePath), ref, width: item.viewedImageDimensions?.width, height: item.viewedImageDimensions?.height }));
  }
  return [main, ...images];
}

/** `mcp__charts__show_chart` and `charts.show_chart` read as `charts: show_chart`. */
export function toolTitle(name: string | null | undefined): string {
  if (!name) return "Tool";
  const [server, ...rest] = name.startsWith("mcp__") ? name.slice(5).split("__") : name.split(".");
  return short(rest.length > 0 ? `${server}: ${rest.join(" ")}` : name);
}

/** What `detail` answers for a body the timeline shows only in part. */
export function bodyOf(item: OrchestrationV2TurnItem): string {
  switch (item.type) {
    case "command_execution":
      return item.output ?? "";
    case "file_change":
      return item.diffStr ?? replacement(item.oldStr, item.newStr) ?? "";
    case "checkpoint":
      return item.files.map((f) => `${f.path} +${f.additions} -${f.deletions}`).join("\n");
    case "dynamic_tool":
      return asText(item.output);
    case "file_search":
    case "web_search":
      return asText(item.results);
    case "subagent":
      return item.result ?? item.prompt;
    case "proposed_plan":
      return item.markdown;
    default:
      return "text" in item ? item.text : asText(item);
  }
}

/** Ids T3 repeats, as in inherited history, are made different, because the interface keeps items by id. */
export function distinct(items: readonly Item[]): Item[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const n = seen.get(item.id) ?? 0;
    seen.set(item.id, n + 1);
    return n === 0 ? item : { ...item, id: shortId(`${item.id}~${n}`) };
  });
}
