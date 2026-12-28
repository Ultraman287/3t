/**
 * Protocol 2, between the core and the Blood interface: every message as a rule, and its type derived from that rule, so
 * the two cannot drift apart. Meaning, ordering and flow control are in docs/PROTOCOL.md. No dependencies.
 *
 * Errors name the place, never the value: a line may hold a pairing link.
 */

export const VERSION = 2;

/** Sizes are UTF-8 bytes unless they count things. */
export const LIMITS = {
  /** One line from the core, newline included. */
  coreLine: 256 * 1024,
  /** One line from the interface, newline included. */
  uiLine: 64 * 1024,
  /** The core writes no new state while this much is still unread. */
  backlog: 128 * 1024,
  id: 256,
  /** Names, titles, reasons. */
  short: 1024,
  /** The body of an item. Longer text keeps its end; see `cut`. */
  text: 48 * 1024,
  /** What the core keeps when a streaming text outgrows `text`, so that it does not resend on every word. */
  textAfterCut: 32 * 1024,
  /** The whole of what a request asks. One that does not fit is marked incomplete. */
  askText: 64 * 1024,
  sendText: 20 * 1024,
  url: 2048,
  envs: 16,
  threads: 200,
  items: 200,
  olderPage: 50,
  asks: 50,
  openThreads: 3,
  options: 64,
  questions: 32,
  projects: 500,
  models: 12,
  /** Agents of one open thread. */
  nodes: 200,
  /** Threads named above an open one. */
  up: 16,
  /** One answer to `diff`: files, the lines of one of them, and those of all together. */
  diffFiles: 200,
  diffText: 32 * 1024,
  diffTotal: 1024 * 1024,
  /** Of one thread, and what is told about one of them. */
  pulls: 4,
  pullChecks: 40,
  pullNotes: 30,
  note: 4 * 1024,
  /** Threads that a search names. */
  found: 50,
  /** Characters T3 searches for. */
  findText: 200,
} as const;

// ---------------------------------------------------------------------------------------------------------------- rules

/** Strict: what a sender must produce. Tolerant: what a receiver must accept from a newer sender. */
export type Mode = "strict" | "tolerant";
/** Returns what is wrong, or null. The unused parameter only carries the type. */
export type Rule<T> = { check(value: unknown, at: string, mode: Mode): string | null; readonly type?: T };
type Optional<T> = { readonly optional: Rule<T> };
type Fields = Record<string, Rule<unknown> | Optional<unknown>>;
type Flat<T> = { [K in keyof T]: T[K] };
type Shape<F extends Fields> = Flat<
  { -readonly [K in keyof F as F[K] extends Optional<unknown> ? never : K]: F[K] extends Rule<infer T> ? T : never } & {
    -readonly [K in keyof F as F[K] extends Optional<unknown> ? K : never]?: F[K] extends Optional<infer T> ? T : never;
  }
>;
export type Of<R> = R extends Rule<infer T> ? T : never;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
/** NUL ends strings in C, and half a surrogate pair is not UTF-8. */
const clean = (s: string): boolean => !/\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

const str = (max: number, min = 0): Rule<string> => ({
  check(v, at) {
    if (typeof v !== "string") return `${at}: not a string`;
    if (!clean(v)) return `${at}: NUL or half a surrogate pair`;
    const n = bytes(v);
    if (n < min) return `${at}: empty`;
    return n > max ? `${at}: ${n} bytes, at most ${max}` : null;
  },
});
const int = (min = 0, max = Number.MAX_SAFE_INTEGER): Rule<number> => ({
  check: (v, at) => (Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max ? null : `${at}: not a whole number from ${min} to ${max}`),
});
const flag: Rule<boolean> = { check: (v, at) => (typeof v === "boolean" ? null : `${at}: not true or false`) };
/** A newer sender may use a word this version lacks. The receiver treats it as the documented fallback. */
const word = <const W extends readonly string[]>(...words: W): Rule<W[number]> => ({
  check(v, at, mode) {
    if (typeof v !== "string") return `${at}: not a string`;
    return mode === "tolerant" || words.includes(v) ? null : `${at}: unknown word`;
  },
});
const list = <T>(rule: Rule<T>, max: number): Rule<T[]> => ({
  check(v, at, mode) {
    if (!Array.isArray(v)) return `${at}: not a list`;
    if (v.length > max) return `${at}: ${v.length} entries, at most ${max}`;
    for (let i = 0; i < v.length; i++) {
      const wrong = rule.check(v[i], `${at}[${i}]`, mode);
      if (wrong !== null) return wrong;
    }
    return null;
  },
});
const opt = <T>(rule: Rule<T>): Optional<T> => ({ optional: rule });
const object = <const F extends Fields>(fields: F): Rule<Shape<F>> => ({
  check(v, at, mode) {
    if (!isObject(v)) return `${at}: not an object`;
    for (const [key, field] of Object.entries(fields)) {
      const optional = "optional" in field;
      if (!Object.hasOwn(v, key)) {
        if (optional) continue;
        return `${at}.${key}: missing`;
      }
      const wrong = (optional ? field.optional : field).check(v[key], `${at}.${key}`, mode);
      if (wrong !== null) return wrong;
    }
    if (mode === "strict") for (const key of Object.keys(v)) if (!Object.hasOwn(fields, key)) return `${at}: unknown key ${key.slice(0, 40)}`;
    return null;
  },
});

const id = str(LIMITS.id, 1);
/** An id the interface names. T3 has none with blanks at an end, and its client throws on them. */
const given: Rule<string> = { check: (v, at, mode) => id.check(v, at, mode) ?? (/^\s|\s$/.test(v as string) ? `${at}: blank at an end` : null) };
const short = str(LIMITS.short);
const text = str(LIMITS.text);
const ms = int();
const count = int();

// ------------------------------------------------------------------------------------------------------------- machines

const envFields = object({
  id,
  name: short,
  icon: opt(word("server", "cloud", "linux", "desktop", "laptop", "mac-mini", "mac-studio")),
  phase: word("connecting", "syncing", "online", "reconnecting", "offline", "blocked"),
  /** Why it is not online. */
  reason: opt(
    word(
      "headset_offline", "unreachable", "timeout", "server_error", "approval_pending", "not_paired", "expired", "revoked",
      "permission", "server_too_old", "server_too_new", "configuration", "other",
    ),
  ),
  detail: opt(short),
  /** What would help. */
  fix: opt(word("wait", "retry", "pair", "update_server", "update_app", "approve_on_server")),
  /** This machine is known to sleep or be switched off, so being away is no fault. */
  away_is_normal: opt(flag),
  attempt: opt(count),
  retry_at_ms: opt(ms),
  /** When it was last online. */
  seen_ms: opt(ms),
  scopes: opt(list(short, 32)),
  server_version: opt(short),
  /** Plain HTTP: the credential crosses the network unencrypted. */
  insecure: opt(flag),
  /** Threads its owner hides by tag, and threads beyond the limit. Said, so that nothing vanishes unexplained. */
  hidden: opt(count),
  over_limit: opt(count),
  /** What this headset may do on the machine itself now: `launch`. Absent while acting is off. */
  can: opt(list(short, 8)),
  /** Why `can` is empty. */
  why: opt(word("not_allowed", "scope", "offline")),
  why_text: opt(short),
  /** Plans of its providers that are more than 70 percent used, the fullest first. */
  limits: opt(list(object({ name: short, label: short, percent: int(0, 100), resets_ms: opt(ms) }), 8)),
});
export type Env = Of<typeof envFields>;

// -------------------------------------------------------------------------------------------------------------- threads

export const THREAD_STATUS = [
  "approval", "input", "action", "request", "connecting", "reconnecting", "offline", "preparing", "working", "waiting",
  "failed", "limited", "ready", "other",
] as const;

/** A pull request as T3 last heard of it. Without `state` it has not looked yet. */
const pullFields = object({
  repo: short,
  number: int(1),
  title: opt(short),
  state: opt(word("open", "closed", "merged")),
  draft: opt(flag),
  checks: opt(word("passing", "failing", "pending")),
  /** What the reviewers say: approved, changes asked for, or a review still wanted. */
  review: opt(word("approved", "changes", "wanted")),
});
export type Pull = Of<typeof pullFields>;

const threadFields = object({
  id,
  /** Rises with every change of this row, within one run of the core. */
  rev: int(1),
  title: short,
  project: id,
  project_name: opt(short),
  group: opt(id),
  group_name: opt(short),
  group_icon: opt(short),
  /** T3's own thirteen, or `other` with T3's word in `reason`. */
  status: word(...THREAD_STATUS),
  reason: opt(short),
  /** `ready` and `unread` together are what T3 shows as Done. */
  unread: opt(flag),
  /** Came back from Snooze and was not looked at since. */
  woke: opt(flag),
  section: word("pinned", "active", "working", "snoozed", "settled"),
  pinned: opt(flag),
  /** Sorts within the section, by bytes. */
  order: opt(short),
  snoozed_until_ms: opt(ms),
  settled: opt(flag),
  error: opt(short),
  limit_reset_ms: opt(ms),
  /** The last visible message, cut. */
  preview: opt(short),
  /** Requests known to wait, those of subagents included. T3's row names only one, so `needs_you_min` says "at least". */
  needs_you: opt(count),
  needs_you_min: opt(flag),
  agents: opt(count),
  tasks: opt(count),
  provider: opt(short),
  model: opt(short),
  /** As the machine calls them, when it knows this model. `effort` is the id of `effort_name`. */
  model_name: opt(short),
  effort: opt(short),
  effort_name: opt(short),
  /** The run now active, and since when. A stop names this run. */
  run: opt(id),
  run_since_ms: opt(ms),
  updated_ms: ms,
  /** The thread that started this one, possibly on another machine. */
  parent_env: opt(id),
  parent_thread: opt(id),
  /** How much the agent may do without asking, in T3's words, and whether it only plans. Both only while acting is on. */
  access: opt(short),
  plan_mode: opt(flag),
  /** The ops that may be sent now. Absent while acting is off. Answers are in the `can` of each request. */
  can: opt(list(short, 16)),
  /** Why `can` is empty. */
  why: opt(word("not_allowed", "scope", "offline")),
  why_text: opt(short),
  /** Set when T3 shows this row's status because of a thread under it: which one waits, and for what. */
  waiter_env: opt(id),
  waiter_thread: opt(id),
  waiter_title: opt(short),
  waiter_status: opt(word("approval", "input", "action", "request")),
  /** Its pull requests, the open ones first. */
  pulls: opt(list(pullFields, LIMITS.pulls)),
});
export type Thread = Of<typeof threadFields>;

// -------------------------------------------------------------------------------------------------------------- lineage

/** How a thread came from the one above it. */
const rel = word("subagent", "side_chat", "delegated", "step", "fork", "moved", "other");
/** Why it cannot be opened, or takes no messages, by its nature. What the login allows is another matter. */
const barred = word("provider", "not_paired", "no_thread", "other");
/** T3 made it and it is a thread of its own, or the provider made it inside its own session. */
const maker = word("t3", "provider");

const ancestorFields = object({
  env: id,
  thread: id,
  title: short,
  /** How it came from the one before it. */
  rel: opt(rel),
  /** The machine's name, when it is not among `envs`. */
  machine: opt(short),
  /** `open` works for it here. */
  opens: flag,
});
export type Ancestor = Of<typeof ancestorFields>;

const nodeFields = object({
  /** Unique within this tree, and the same for as long as T3 has the agent. Not a thread's id. */
  id,
  /** The node above it. Absent: directly under the open thread. */
  under: opt(id),
  /** Sorts those under the same node, by bytes. T3's order: active first, then the latest. */
  order: short,
  kind: word("subagent", "side_chat", "fork", "workflow", "step", "other"),
  by: opt(maker),
  /** Its own thread, if it has one. */
  env: opt(id),
  thread: opt(id),
  /** The machine's name, when it is not among `envs`. */
  machine: opt(short),
  title: short,
  provider: opt(short),
  model: opt(short),
  state: word("idle", "pending", "running", "waiting", "done", "failed", "cancelled", "interrupted"),
  /** What it waits for. The first four are a person. */
  waits: opt(word("approval", "input", "action", "request", "agents", "tasks", "thread", "other")),
  waits_text: opt(short),
  needs_you: opt(count),
  /** The phase of its workflow. */
  phase: opt(short),
  /** One line: progress while it works, the result after. */
  text: opt(short),
  /** Agents at work under it that this tree does not list, as for a thread on another machine. */
  agents: opt(count),
  since_ms: opt(ms),
  ended_ms: opt(ms),
  opens: flag,
  /** It takes messages, as T3 has it. The row's own rights come on top. */
  talks: flag,
  why: opt(barred),
});
export type Node = Of<typeof nodeFields>;
const node: Rule<Node> = {
  check(v, at, mode) {
    const wrong = nodeFields.check(v, at, mode);
    if (wrong !== null || mode === "tolerant") return wrong;
    const n = v as Node;
    if (n.under === n.id) return `${at}.under: itself`;
    if ((n.env === undefined) !== (n.thread === undefined)) return `${at}.thread: a machine without a thread, or the reverse`;
    if (n.opens && n.thread === undefined) return `${at}.opens: no thread`;
    if (n.talks && !n.opens) return `${at}.talks: cannot be opened`;
    return n.talks || n.why !== undefined ? null : `${at}.why: missing`;
  },
};

// ------------------------------------------------------------------------------------------------------------- timeline

const itemBase = {
  id,
  at_ms: ms,
  /** The run it belongs to: completed runs fold to their answer. */
  turn: opt(id),
  /** The item it belongs under, such as the message an image was attached to. */
  parent: opt(id),
  state: opt(word("pending", "running", "waiting", "done", "failed", "cancelled", "interrupted")),
  title: opt(short),
  text: opt(text),
  /** Bytes missing at the start of `text`. */
  cut: opt(count),
  streaming: opt(flag),
};
const size = { width: opt(count), height: opt(count) };

const itemKinds = {
  user: {
    ...itemBase,
    from: opt(word("person", "thread", "schedule", "guest")),
    from_name: opt(short),
    intent: opt(word("start", "queued", "steer")),
  },
  agent: { ...itemBase, phase: opt(word("commentary", "partial", "final")) },
  reasoning: itemBase,
  tool: {
    ...itemBase,
    tool: word("command", "edit", "read", "search", "web", "mcp", "changes", "other"),
    /** Output or diff, when short. `more` says that `detail` fetches the rest. */
    detail: opt(text),
    more: opt(flag),
    exited: opt(flag),
    exit_code: opt(int(Number.MIN_SAFE_INTEGER)),
    files: opt(count),
    added: opt(count),
    removed: opt(count),
  },
  plan: { ...itemBase, plan: id, plan_state: word("draft", "active", "completed", "superseded") },
  todo: { ...itemBase, steps: list(object({ text: short, state: word("pending", "running", "done") }), 200) },
  subagent: { ...itemBase, child_env: opt(id), child_thread: opt(id), model: opt(short), result: opt(text) },
  image: { ...itemBase, ref: id, mime: opt(short), ...size },
  visual: {
    ...itemBase,
    ref: id,
    height: opt(count),
    /** Height measured at each width, so that space is reserved before the page is drawn. */
    heights: opt(list(object({ width: count, height: count }), 16)),
  },
  browser: { ...itemBase, tab: id, url: opt(str(LIMITS.url)), ref: opt(id), live: opt(flag) },
  link: { ...itemBase, rel: word("created", "forked", "moved", "mentioned"), to_env: opt(id), to_thread: id },
  notice: { ...itemBase, level: word("info", "warning", "error"), what: opt(short) },
  sent: itemBase,
  ask: { ...itemBase, ask: id },
  other: { ...itemBase, type: short },
} as const;
export type ItemKind = keyof typeof itemKinds;
type ItemOf<K extends ItemKind> = Flat<{ kind: K } & Shape<(typeof itemKinds)[K]>>;
export type Item = { [K in ItemKind]: ItemOf<K> }[ItemKind];

const itemRules = new Map<string, Rule<unknown>>(
  Object.entries(itemKinds).map(([kind, fields]) => [kind, object({ kind: word(kind), ...fields } as Fields)]),
);
const unknownItem = object({ kind: str(LIMITS.short, 1), ...itemBase });
const item: Rule<Item> = {
  check(v, at, mode) {
    if (!isObject(v)) return `${at}: not an object`;
    const rule = itemRules.get(String(v.kind));
    if (rule !== undefined) {
      const wrong = rule.check(v, at, mode);
      if (wrong !== null) return wrong;
      const mustSay = v.kind === "other" || v.kind === "notice";
      return mustSay && !v.title && !v.text ? `${at}: nothing to show` : null;
    }
    return mode === "strict" ? `${at}.kind: unknown word` : unknownItem.check(v, at, mode);
  },
};

// ------------------------------------------------------------------------------------------------------------- requests

const option = object({
  id: short,
  label: short,
  text: opt(short),
  preview: opt(str(8 * 1024)),
  warning: opt(short),
  project_wide: opt(flag),
  /** Choosing it also needs words, sent as `feedback`. */
  needs_words: opt(flag),
});
const question = object({
  id,
  header: opt(short),
  text: str(8 * 1024),
  options: opt(list(option, LIMITS.options)),
  multi: opt(flag),
  min: opt(count),
  /** Words of one's own are allowed. */
  custom: opt(flag),
  required: opt(flag),
  initial: opt(str(8 * 1024)),
});

const askFields = object({
  id,
  /** The thread an answer goes to: a subagent's own, while the request shows under its parent. */
  owner: opt(id),
  /** That thread's machine, when it is another one. */
  owner_env: opt(id),
  /** Its place in the timeline, if it has one. */
  item: opt(id),
  kind: word(
    "approval", "question", "secret", "link_machine", "handoff", "feedback", "sign_in", "outside", "app", "plan", "queued",
    "guest", "workflow", "other",
  ),
  /** The finer kind in T3's words, such as `file-change`. */
  what: opt(short),
  state: word("pending", "answered", "expired", "cancelled", "other"),
  /** The agent waits for it. */
  blocking: opt(flag),
  created_ms: ms,
  title: short,
  /** The whole of what is asked. Never cut in silence: see `complete`. */
  text: opt(str(LIMITS.askText)),
  reason: opt(short),
  warning: opt(short),
  /** The app, server or person behind it, if not the agent. */
  from: opt(short),
  options: opt(list(option, LIMITS.options)),
  questions: opt(list(question, LIMITS.questions)),
  /** Labels of the values a secret card wants. */
  fields: opt(list(object({ name: short, label: short, secret: opt(flag), optional: opt(flag) }), 16)),
  complete: flag,
  /** Changes with anything shown above. An answer returns it. */
  digest: id,
  /** What this headset may do about it now. Empty while acting is off. */
  can: list(word("answer", "decline", "dismiss"), 3),
  /** Why `answer` is not among them. */
  why: opt(
    word("read_only", "not_allowed", "other_device", "nothing_to_answer", "scope", "offline", "not_pending", "not_resumable", "incomplete", "unsupported"),
  ),
  why_text: opt(short),
  /** How to confirm: a separate press, or a selection and then a held press. */
  confirm: opt(word("press", "hold")),
  /** What T3 recorded, and who answered if that is known. */
  result: opt(short),
  result_by: opt(short),
});
const ask: Rule<Of<typeof askFields>> = {
  check(v, at, mode) {
    const wrong = askFields.check(v, at, mode);
    if (wrong !== null || mode === "tolerant") return wrong;
    const a = v as Ask;
    if (a.can.includes("answer")) {
      if (!a.complete || a.state !== "pending") return `${at}.can: answerable, yet incomplete or not pending`;
      return a.confirm === undefined ? `${at}.confirm: missing` : null;
    }
    return a.why === undefined ? `${at}.why: missing` : null;
  },
};
export type Ask = Of<typeof askFields>;

// -------------------------------------------------------------------------------------------------------------- actions

const answers = list(object({ question: id, values: list(str(LIMITS.sendText), LIMITS.options) }), LIMITS.questions);
const nothing = object({});
/** The core takes only those it names in `can`, and refuses the others with a reason. */
export const OPS = {
  /** `picture` is a file that the interface made, to go with the words. `run` is the turn the wearer saw at work: if it is no longer that one, nothing is sent. `steer` always means one turn. */
  send: object({ text: str(LIMITS.sendText, 1), mode: word("auto", "queue", "steer", "restart"), run: opt(id), plan: opt(id), guest: opt(id), picture: opt(str(4096, 1)) }),
  answer: object({ ask: id, digest: id, option: opt(short), answers: opt(answers), feedback: opt(str(LIMITS.sendText)) }),
  dismiss: object({ ask: id, digest: id }),
  stop: object({ run: id }),
  force_stop: object({ run: id }),
  queue: object({ run: id, act: word("start", "steer", "cancel") }),
  visit: nothing,
  pin: object({ on: flag }),
  settle: object({ on: flag }),
  /** 0 wakes it. */
  snooze: object({ until_ms: ms }),
  /** An empty id leaves the group. `from` is the group the wearer saw. */
  group: object({ from: str(LIMITS.id), id: str(LIMITS.id), name: opt(short) }),
  model: object({ provider: id, model: id, options: opt(list(object({ id, value: short }), 16)) }),
  access: object({ mode: id }),
  plan_mode: object({ on: flag }),
  /** The only op for the machine and not a thread, whose `thread` is empty. */
  /** Without `provider` and `model` it gets what T3 would give it. */
  launch: object({
    project: id, text: str(LIMITS.sendText, 1), group: opt(id), group_name: opt(short), title: opt(short),
    provider: opt(id), model: opt(id), options: opt(list(object({ id, value: short }), 16)),
  }),
  /** A side chat of this thread, which starts with these words. */
  aside: object({ text: str(LIMITS.sendText, 1) }),
} as const;
export type Op = keyof typeof OPS;

const doBase = { t: word("do"), u: id, env: id, thread: str(LIMITS.id) };
type DoOf<K extends Op> = Flat<Shape<typeof doBase> & { op: K; args: Of<(typeof OPS)[K]> }>;
export type Do = { [K in Op]: DoOf<K> }[Op];
const isOp = (v: unknown): v is Op => typeof v === "string" && Object.hasOwn(OPS, v);
/** Always strict: a key the core does not know may be a condition it would then ignore. */
const act: Rule<Do> = {
  check(v, at) {
    if (!isObject(v)) return `${at}: not an object`;
    const { op, args, ...rest } = v;
    if (!isOp(op)) return `${at}.op: unknown word`;
    if ((op === "launch") !== (v.thread === "")) return `${at}.thread: ${op === "launch" ? "not empty" : "empty"}`;
    return object(doBase).check(rest, at, "strict") ?? OPS[op].check(args, `${at}.args`, "strict");
  },
};

// ------------------------------------------------------------------------------------------------------------- changes

const diffFile = object({
  path: short,
  /** Its name before. */
  from: opt(short),
  what: word("changed", "added", "deleted", "renamed"),
  binary: opt(flag),
  added: count,
  removed: count,
  /** "@OLD NEW" begins a stretch and gives its first line in both files; then each line after " ", "+" or "-". */
  lines: opt(str(LIMITS.diffText)),
  /** Lines missing at the end; 0 when nobody knows how many. */
  cut: opt(count),
});
export type DiffFile = Of<typeof diffFile>;

const pullCheck = object({ name: short, state: word("failed", "waiting"), text: opt(short) });
export type PullCheck = Of<typeof pullCheck>;
const pullNote = object({
  who: short,
  at_ms: ms,
  /** Where in the code, of a review thread nobody has resolved. `old`: the code has changed since. */
  path: opt(short),
  line: opt(count),
  old: opt(flag),
  /** Of a review, in the host's words. */
  verdict: opt(short),
  text: str(LIMITS.note),
});
export type Note = Of<typeof pullNote>;
// --------------------------------------------------------------------------------------------------------------- search

const found = object({
  env: id, thread: id, title: short, project_name: opt(short),
  /** Where it was found. With `user` and `assistant`, `snippet` holds words of that message. */
  from: word("title", "user", "assistant"),
  snippet: opt(short),
  /** When the thread last changed. */
  at_ms: opt(ms),
});
export type Found = Of<typeof found>;

// ------------------------------------------------------------------------------------------------------------- messages

const at = { env: id, thread: id };
const asked = { env: given, thread: given };
/** A list in several lines: `first` starts anew, `last` completes it. */
const part = { first: flag, last: flag };

const modelFields = object({
  provider: id,
  provider_name: opt(short),
  model: id,
  name: short,
  /** The option of `model` and `launch` that says how hard it thinks, and its choices. */
  effort_id: opt(short),
  effort: opt(short),
  efforts: opt(list(object({ id: short, label: short }), 12)),
});
export type Model = Of<typeof modelFields>;

const UI = {
  hello: object({ t: word("hello"), v: int(1), run: id, app: opt(short) }),
  pair: object({ t: word("pair"), u: id, url: str(LIMITS.url, 1) }),
  pair_cancel: object({ t: word("pair_cancel"), u: id }),
  forget: object({ t: word("forget"), u: id, env: given }),
  /** Without `env`, every machine. */
  retry: object({ t: word("retry"), env: opt(given) }),
  open: object({ t: word("open"), ...asked }),
  close: object({ t: word("close"), ...asked }),
  older: object({ t: word("older"), ...asked }),
  detail: object({ t: word("detail"), ...asked, item: id }),
  /** Whether the agents of an open thread are looked at. Finished ones cost T3 a question, so nothing is asked before. */
  agents: object({ t: word("agents"), ...asked, on: flag }),
  /** What changed: in the turn that ended with this item, or without one in the whole thread. */
  diff: object({ t: word("diff"), ...asked, item: opt(id) }),
  /** The checks and remarks of one of the thread's pull requests. */
  pull: object({ t: word("pull"), ...asked, repo: short, number: int(1) }),
  fetch: object({ t: word("fetch"), env: given, ref: id }),
  /** Whether a browser tab is looked at live, by the `ref` of its item. One at a time: another one replaces it. */
  watch: object({ t: word("watch"), env: given, ref: id, on: flag }),
  do: act,
  query: object({ t: word("query"), u: id }),
  /** Looks for threads on every machine. It only reads, and a newer one replaces it. */
  find: object({ t: word("find"), u: id, text: str(LIMITS.short, 1) }),
  /** Tailscale inside this app, on or off. Kept for the next start. */
  tailnet_set: object({ t: word("tailnet_set"), on: flag }),
  wake: object({ t: word("wake"), why: word("worn", "resumed", "network") }),
  ping: object({ t: word("ping"), n: count }),
};

const CORE = {
  welcome: object({ t: word("welcome"), v: int(1), core: id, version: opt(short), t3_commit: opt(short), writes: flag, features: list(short, 64) }),
  bye: object({ t: word("bye"), reason: word("version", "bad_hello", "stopping", "crash"), v: opt(int(1)), text: opt(short) }),
  envs: object({ t: word("envs"), items: list(envFields, LIMITS.envs) }),
  env: object({ t: word("env"), item: envFields }),
  env_gone: object({ t: word("env_gone"), id }),
  pairing: object({
    t: word("pairing"),
    u: id,
    step: word("checking", "reaching", "redeeming", "awaiting_approval", "saving", "done", "failed"),
    /** To compare with the one T3 shows its owner. Not a secret. */
    code: opt(short),
    env: opt(id),
    name: opt(short),
    insecure: opt(flag),
    reason: opt(
      word(
        "bad_link", "used", "expired", "denied", "unreachable", "timeout", "server_too_old", "server_too_new", "no_read_scope",
        "already_paired", "cannot_store", "busy", "cancelled", "needs_tailnet", "other",
      ),
    ),
    text: opt(short),
  }),
  tailnet: object({
    t: word("tailnet"),
    state: word("missing", "off", "starting", "sign_in", "approve", "on", "failed"),
    /** Where its owner signs the headset in: to be opened on another device. */
    url: opt(short),
    /** `url` as a QR code, one row of 0 and 1 a line. */
    qr: opt(list(short, 80)),
    name: opt(short),
    text: opt(short),
  }),
  threads: object({ t: word("threads"), env: id, sync: word("loading", "live", "cached"), ...part, items: list(threadFields, LIMITS.threads) }),
  /** Where a thread can be started, and with which model if nobody chooses. */
  projects: object({ t: word("projects"), env: id, ...part, items: list(object({ id, title: short, provider: opt(id), model: opt(id) }), LIMITS.projects) }),
  /** What a thread can work with there: the last used first. `effort` is the choice of `efforts` it has unless told otherwise. */
  models: object({ t: word("models"), env: id, items: list(modelFields, LIMITS.models) }),
  thread: object({ t: word("thread"), env: id, item: threadFields }),
  thread_gone: object({ t: word("thread_gone"), env: id, id }),
  view: object({
    t: word("view"),
    ...at,
    state: word("loading", "live", "cached", "failed", "gone", "closed"),
    has_older: opt(flag),
    text: opt(short),
    /** What T3 thinks the wearer may say next. */
    next: opt(short),
  }),
  /** Where an open thread comes from, and how its agents stand. Sent after `view`, and again when it changes. */
  lineage: object({
    t: word("lineage"),
    ...at,
    /** The threads it lives inside, the outermost first and its parent last. */
    up: opt(list(ancestorFields, LIMITS.up)),
    /** Threads are missing in `up`, before the first. */
    up_cut: opt(flag),
    /** How it came from the last of `up`. */
    rel: opt(rel),
    /** For a thread of its own: what it was forked or moved from. */
    from: opt(ancestorFields),
    by: opt(maker),
    /** As in a node. */
    talks: flag,
    why: opt(barred),
    /** Its row, when its machine's list does not have it. `rev` counts within this message. */
    row: opt(threadFields),
    /** Agents under it at any depth: at work, of those waiting for a person, and over. */
    live: count,
    needs_you: opt(count),
    over: opt(count),
    /** `over` is the whole number. Until the agents were asked for, it is what the thread itself tells. */
    complete: opt(flag),
  }),
  /** Its agents, once `agents` asked for them. Parents may follow their children. */
  tree: object({
    t: word("tree"),
    ...at,
    state: word("loading", "live", "cached", "failed"),
    ...part,
    items: list(node, LIMITS.nodes),
    /** Finished ones left out. */
    over_limit: opt(count),
    text: opt(short),
  }),
  node: object({ t: word("node"), ...at, item: node }),
  node_gone: object({ t: word("node_gone"), ...at, id }),
  items: object({ t: word("items"), ...at, ...part, items: list(item, LIMITS.items) }),
  items_before: object({ t: word("items_before"), ...at, before: id, items: list(item, LIMITS.olderPage), has_older: flag }),
  /** `after` is the item it follows, empty for the top. */
  item: object({ t: word("item"), ...at, after: str(LIMITS.id), item }),
  item_gone: object({ t: word("item_gone"), ...at, id }),
  append: object({ t: word("append"), ...at, id, at: count, text, streaming: flag }),
  detail_is: object({ t: word("detail_is"), ...at, item: id, ok: flag, text: opt(text), cut: opt(count), reason: opt(short) }),
  diff_is: object({ t: word("diff_is"), ...at, item: opt(id), ok: flag, ...part, files: list(diffFile, LIMITS.diffFiles), more: opt(count), cut: opt(flag), text: opt(short) }),
  pull_is: object({
    t: word("pull_is"), ...at, repo: short, number: int(1), ok: flag,
    /** Those that failed or still run. */
    checks: list(pullCheck, LIMITS.pullChecks),
    passed: opt(count),
    notes: list(pullNote, LIMITS.pullNotes),
    more: opt(count),
    /** Why there is nothing, or what is missing. */
    text: opt(short),
  }),
  /** An empty `thread` holds what belongs to the machine and not to a thread. */
  asks: object({ t: word("asks"), env: id, thread: str(LIMITS.id), ...part, items: list(ask, LIMITS.asks) }),
  ask: object({ t: word("ask"), env: id, thread: str(LIMITS.id), item: ask }),
  asset: object({
    t: word("asset"),
    env: id,
    ref: id,
    state: word("loading", "ready", "failed"),
    path: opt(str(4096)),
    mime: opt(short),
    bytes: opt(count),
    ...size,
    reason: opt(word("offline", "scope", "too_large", "gone", "no_space", "other")),
    text: opt(short),
  }),
  /** The tab that `watch` asked for, as it looks now. Only the newest file is sure to be there. */
  frame: object({ t: word("frame"), env: id, ref: id, state: word("loading", "ready", "failed"), path: opt(str(4096)), text: opt(short) }),
  ack: object({
    t: word("ack"),
    u: id,
    state: word("sent", "recorded", "delivered", "refused", "unknown", "superseded"),
    reason: opt(
      word(
        "read_only", "bad_request", "unknown_op", "never_seen", "scope", "offline", "not_allowed", "t3", "failed_delivery",
        "changed", "already_sent", "unsupported", "cannot_store", "not_applied", "other",
      ),
    ),
    text: opt(short),
    /** The thread that `launch` or `aside` made. */
    thread: opt(id),
  }),
  /** All that was found so far, the best first. Sent again as machines answer: the last one holds. */
  found: object({
    t: word("found"),
    u: id,
    items: list(found, LIMITS.found),
    /** Machines still asked. */
    waiting: count,
    /** Names of machines whose messages were not searched. */
    missed: opt(list(short, LIMITS.envs)),
  }),
  notice: object({ t: word("notice"), level: word("info", "warning", "error"), env: opt(id), what: opt(short), text: str(LIMITS.short, 1), count: opt(count) }),
  pong: object({ t: word("pong"), n: count }),
};

export type FromUi = { [K in keyof typeof UI]: Of<(typeof UI)[K]> & { t: K } }[keyof typeof UI];
export type FromCore = { [K in keyof typeof CORE]: Of<(typeof CORE)[K]> & { t: K } }[keyof typeof CORE];
export type Sender = "ui" | "core";
type Sent = { ui: FromUi; core: FromCore };

const rules = { ui: UI, core: CORE } as const;
/** No name is used in both directions, so a recorded line tells who said it. */
export const senderOf = (t: string): Sender | null => (Object.hasOwn(UI, t) ? "ui" : Object.hasOwn(CORE, t) ? "core" : null);

export type Parsed<S extends Sender> =
  | { ok: true; msg: Sent[S] }
  /** `unknown` holds the name of a message this version lacks. Report it and carry on. */
  | { ok: false; unknown: string }
  | { ok: false; error: string };

export function check<S extends Sender>(from: S, value: unknown, mode: Mode): Parsed<S> {
  if (!isObject(value) || typeof value.t !== "string") return { ok: false, error: "line: no t" };
  const table: Record<string, Rule<unknown>> = rules[from];
  if (!Object.hasOwn(table, value.t)) return { ok: false, unknown: value.t.slice(0, 80) };
  const error = table[value.t]!.check(value, value.t, mode) ?? (mode === "strict" ? contradiction(value) : null);
  return error === null ? { ok: true, msg: value as Sent[S] } : { ok: false, error };
}

/** What the field rules cannot say: a failure without its reason, or a success without its result. */
function contradiction(m: Record<string, unknown>): string | null {
  const need = (key: string): string | null => (m[key] === undefined || m[key] === "" ? `${String(m.t)}.${key}: missing` : null);
  if (m.t === "tailnet" && m.state === "sign_in") return need("url");
  if (m.t === "pairing") return m.step === "failed" ? need("reason") : m.step === "done" ? need("env") : null;
  if (m.t === "asset") return m.state === "failed" ? need("reason") : m.state === "ready" ? need("path") : null;
  if (m.t === "frame") return m.state === "failed" ? need("text") : m.state === "ready" ? need("path") : null;
  if (m.t === "ack") return m.state === "refused" ? need("reason") : null;
  if (m.t === "detail_is") return m.ok === true ? null : need("reason");
  if (m.t === "diff_is" || m.t === "pull_is") return m.ok === true ? null : need("text");
  if (m.t === "tree") return m.state === "failed" ? need("text") : null;
  if (m.t === "lineage") {
    if (m.talks !== true && m.why === undefined) return "lineage.why: missing";
    const within = Array.isArray(m.up) && m.up.length > 0;
    return within !== (m.rel !== undefined) ? "lineage.rel: with `up` and only then" : null;
  }
  if (m.t === "env" || m.t === "envs") {
    const all = m.t === "env" ? [m.item as Env] : (m.items as Env[]);
    const silent = all.findIndex((e) => (e.phase === "blocked" || e.phase === "offline") && e.reason === undefined);
    return silent < 0 ? null : `${m.t}[${silent}].reason: missing`;
  }
  return null;
}

const lineLimit = { ui: LIMITS.uiLine, core: LIMITS.coreLine } as const;

/** One line without its newline, as received. */
export function parseLine<S extends Sender>(from: S, line: string, mode: Mode = "tolerant"): Parsed<S> {
  if (bytes(line) + 1 > lineLimit[from]) return { ok: false, error: "line: too long" };
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { ok: false, error: "line: not JSON" };
  }
  return check(from, value, mode);
}

/** One line with its newline. Throws on anything this protocol does not allow: that is a mistake of the sender. */
export function encodeLine<S extends Sender>(from: S, msg: Sent[S]): string {
  const checked = check(from, msg, "strict");
  if (!checked.ok) throw new Error("error" in checked ? checked.error : `unknown message ${checked.unknown}`);
  const line = `${JSON.stringify(msg)}\n`;
  if (bytes(line) > lineLimit[from]) throw new Error(`${msg.t}: line too long`);
  return line;
}
