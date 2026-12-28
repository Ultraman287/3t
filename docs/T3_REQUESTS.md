# Every way T3 asks for something

Notes for whoever works on requests, answers or actions. They describe T3 as of December 2026 (0.1.18 nightly); T3 changes often, so check
before relying on a detail. Not everything here is built: `docs/PROTOCOL.md` says what is. Fixtures: `fixtures/t3/requests/`, one file per type.

Marks: **[R]** run against an isolated T3 server of the same version (0.1.18-nightly.20261224.6746) with a fake agent. **[S]** read in T3's source. **[P]** a proposal. Unmarked wire facts are [S].

Paths are relative to the T3 repo. Short names:
`V2` = `packages/contracts/src/orchestrationV2.ts`, `Orch` = `apps/server/src/orchestration-v2/Orchestrator.ts`, `Store` = `apps/server/src/orchestration-v2/ProjectionStore.ts`, `Policy` = `packages/contracts/src/providerPolicy.ts`, `Claude` = `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts`.

## 1. What to build from this

1. **T3 has three kinds of ask, answered three ways.**
   - *Runtime requests* (approvals, questions): `runtimeRequests[]` plus a turn item; answered by the `runtime-request.respond` command.
   - *Cards* (secret, link, handoff, feedback): a turn item only; each has its own RPC, which takes a `turnItemId` and has no command id.
   - *State that invites action* (plan, queue, guest message, running turn): answered by ordinary thread commands.
2. **The shell row is a hint, not a list.** It has one pending slot (section 3). Feedback, handoff and sign-in never appear in it, so they are visible only in an open thread.
3. **An OK does not mean your answer won, or that the agent got it.** Wait for the recorded result and show that.
4. **Never send a decision or value that was not offered.** The server accepts several of them and the agent receives something else (section 6).
5. **Ask for `orchestration:read` and `orchestration:operate` only.** That covers everything the headset should answer. Leave `access:write`, `providers:manage` and `settings:write` off its token. The cost: link cards cannot even be declined there.
6. **Secrets, pairing codes, sign-ins and outside actions go to another device** (section 5). The card is already on every other client of that server, so nothing needs to be transferred.

## 2. Index

"Two-step" means select, then a separate confirm (section 4). "Other" means another device.

| Type | Fixture | Where pending shows: row / thread | Answer | Scope | Headset |
|---|---|---|---|---|---|
| Approval: command | `approval-command` | yes / request + `approval_request` | `runtime-request.respond` | operate | two-step |
| Approval: file read | `approval-file-read` | same | same | operate | two-step |
| Approval: file change | `approval-file-change` | same | same | operate | two-step |
| Approval: permission | `approval-permission` | same | same | operate; `acceptAlways` with `scope:"project"` also needs settings permission | two-step |
| Approval: MCP elicitation | `approval-mcp-elicitation` | same | same | operate | two-step |
| Approval: push hooks | `approval-push-hooks` | same, item has `pushHooks` | same | operate | two-step |
| Question: single, previews | `question-single` | yes / request + `user_input_request` | `respond` with `answers` | operate | select, then Send |
| Question: multi-select | `question-multi` | same | same | operate | toggle, then Send |
| Question: free text | `question-text` | same | same | operate | talk, then Send |
| Question: form | `question-form` | same | same | operate | one page per question, then Send |
| Question: async | `question-async` | yes, `blocking:false` / capability `message` | `respond`, or `thread.user-input.dismiss` | operate | select, then Send |
| Secret, one or several | `secret-single`, `secret-fields` | yes, `userOnly:true` / `secret_request` | `secrets.answerRequest` | operate; `reference` answer also `providers:manage` | Decline only; rest Other |
| Link another machine | `link-environment` | yes, `userOnly:true` / `link_request` | `peerLinks.answerRequest` | `access:write`, even to decline | Other |
| Feedback report | `feedback-report` | **no** / `feedback_request` | `agentFeedback.answerRequest` | operate | two-step |
| Handoff | `handoff-request` | **no** / `handoff_request` | `threadHandoff.start` or `.cancel` | operate (options: read) | two-step |
| MCP sign-in | `mcp-sign-in` | **no** / `system_notice.mcpSignIn` | `mcpGateway.signIn.*`, `provider.mcpSignIn.start` | `providers:manage` | Other |
| Outside action | `outside-action` | background task, `needsUserAction` | none: the agent notices | none | Other |
| MCP app frame | `mcp-app` | **no** / tool item with an app | `mcpApps.callTool` etc. | operate; reads need read | show; actions two-step |
| Plan | `plan-approval` | `hasActionableProposedPlan` / plan `active` | mode change + `message.dispatch` | operate | two-step |
| Queued message | `queued-message` | run `queued` | `queued-run.*`, `queue.resume`, promote | operate | delete two-step |
| Send: auto, queue, steer, restart | `message-send` | n/a | `message.dispatch` | operate | Send; restart two-step |
| Attachment | `attachment` | n/a | `attachments.createUploadUrl`, POST, dispatch | operate | see 7.10 |
| Slash command | `slash-command` | n/a | `message.dispatch`, text starts with `/` | operate; `/logout` also `providers:manage` | pick from list; `/logout` Other |
| Mention | `mention` | n/a | `message.dispatch` with `context.records` | operate | pick by gaze |
| Model, effort, access, plan mode | `model-switch` | n/a | `thread.*.set` | operate | raising access two-step |
| Stop, force stop | `stop` | row status / `run_interrupt_request` | `run.interrupt`, `orchestration.forceStopThread` | operate | stop two-step |
| Workflow question | `workflow-question` | **no**; only on `workflows.subscribe` | `workflows.answer` | operate | two-step |
| Guest message | `guest-message` | `pendingGuestMessageCount` | `message.dispatch` + `guestMessageId`, or `thread.guest-message.dismiss` | operate | two-step |

Scope map: `apps/server/src/auth/RpcAuthorization.ts:51` onward. [R]: a read-only token was refused stop and feedback; an operate token was refused link decline and MCP sign-in.

## 3. Finding a pending ask

**Shell row**, on `orchestration.subscribeShell` (V2:2790, V2:2811):

```
pendingRuntimeRequest?: { id, kind, createdAt, blocking?, userOnly? }
hasActionableProposedPlan, pendingGuestMessageCount?, status
```

- One slot. Non-question requests win, then the newest (Store:2503-2530, 2591-2644). A second pending ask is invisible until the thread is open. Do not show a count from the row.
- Secret and link cards arrive as `kind:"user_input"`, `userOnly:true`, and **`id` is the turn item id**. Never pass that id to `runtime-request.respond`.
- `blocking:false` is an async question. Absent (older server): treat as blocking.
- A secret card is signalled only while its run is live. A link card stops once the user writes or a later run completes.
- Requests from a subagent belong to its own thread; the official client raises them to the parent (`packages/client-runtime/src/state/threadStatus.ts`). Do the same, and answer with the **child's** `threadId`.

**Open thread**, on `orchestration.subscribeThread`: a snapshot, then events.

- Runtime request = `runtime-request.updated` (state, V2:1635) joined on `requestId` with `turn-item.updated` (content). [R] The request event can arrive **before** its item. Hold it and offer no buttons until both are present.
- Read the capability from the request, not the item. [R] After a restart a question became `message` on the request while its item had no `responseMode`.
- Cards = the turn item's own status field.
- After a reconnect take the new snapshot before enabling any button.

```
RuntimeRequest {
  id, nodeId, providerTurnId|null, nativeRequestRef|null, createdAt, resolvedAt|null
  kind    command | file-read | file-change | mcp-elicitation | permission
          | user_input | dynamic_tool_call | auth_refresh
  status  pending | resolved | expired | cancelled
  responseCapability  {type:"live", providerSessionId, supportsFeedback?}
                    | {type:"message"} | {type:"not_resumable", reason}
  decision?, feedback?, answers? }
```

The official client skips `dynamic_tool_call` and `auth_refresh` (`threadRequests.ts:578`): show no buttons for them. For any unknown kind show "Answer in T3".

## 4. Classes of answer

The rules for the wearer's side are in `SPEC.md`. Below, a class says how much a press has to be.

| Class | Steps | Used for |
|---|---|---|
| A. Local | One press; reversible, sends nothing | open, choose an option, toggle, change page |
| B. Send | A choice, then a press on a separate Send target | questions, messages, steer, queue |
| C. Two-step | A choice, then a held press on a bar that restates it | approvals, plans, stops, handoff, feedback, more access, deleting |
| D. Other device | No answer here except Decline where allowed | section 5 |

## 5. Handing to another device [P]

| Must go elsewhere | Why |
|---|---|
| Secret values | Speech goes through a recogniser; on-screen text could be captured or cast; no private typing exists |
| Link pairing code, link access level | Grants another machine access; needs `access:write` |
| MCP and provider sign-in, `/logout` | Browser and password manager; needs `providers:manage` |
| Outside actions | Happen outside T3 by definition |
| `acceptAlways` for a project | Permanent; needs settings permission |

What the headset shows: the thread, **the machine**, the label and reason, and "Open this thread in T3 on your phone or computer". Decline is offered for secrets.

- A QR code or link may carry `<server web address>/<environmentId>/<threadId>`. That route exists (`apps/web/src/routes/_chat.$environmentId.$threadId.tsx`). **Assumed:** that the address the headset uses also opens on the phone. For T3 Connect find the right address first.
- Never put a token, pairing code, sign-in URL or the secret's label in the QR.
- The headset needs no callback. It watches the item: `secretStatus` leaves `pending`, or `linkStatus` does, and the card closes.
- Do not implement secret `save` in the headset at all. Then no bug can send one.

## 6. No wrong or doubled answers

### What T3 does

| Case | Result |
|---|---|
| Same command, same `commandId`, twice at once or later | [R] OK, same sequence, agent answered once |
| **Different decision, same `commandId`** | [R] **OK, but the first decision stands** |
| Two ids racing, accept and decline | [R] first wins; the other fails "... is resolved." |
| **Same `messageId`, new `commandId`** | [R] **second queued run: a duplicate** |
| Replaying a rejected id | [R] "was previously rejected: ..."; a real retry needs a new id |
| **`acceptAlways` when not offered** | [R] **recorded as acceptAlways; the ACP agent got its reject option** |
| **Respond with neither decision nor answers** | [R] **OK, resolved; the agent had received nothing 1.2 s later** |
| **A value outside a closed choice** | [R] **OK, resolved; the agent got `cancel`** |
| Unknown question id, live question | [R] refused, still pending |
| `thread.stop` meant for an older run | [R] **stops the newer run** |
| `run.interrupt` for a finished run | [R] refused, newer run untouched |
| Server restart, approval pending | [R] `expired`, not_resumable; answer refused |
| Server restart, question pending | [R] still `pending`, now `message`; answer accepted |
| Stop, question pending | [R] `cancelled`; answer refused |

Receipts cover replay at Orch:19776 and rejections at about Orch:19992. The pruning I found touches only imported legacy receipts (`ProjectionMaintenance.ts:395-470`).

### The rule for commands [P]

Keep one durable **intent record** per answer, on the headset, written before the first send:

```
key       = environmentId / threadId / (requestId | runId | planId | local message id)
payload   = the exact JSON to send
commandId = "xr-" + hash(key, payload, attempt)
state     = armed | sent | acked | confirmed | lost | refused
```

1. One open intent per key. A second press finds it and does nothing.
2. Socket lost before the ack: reconnect, take the snapshot, and if still pending resend the **identical** bytes. Never rebuild the payload.
3. After OK, wait for `status != pending` and compare the recorded `decision` or `answers` with the intent. Equal: show it done. Different: "Already answered: declined", with `answeredBy` if present.
4. "... is resolved/expired/cancelled": mark lost and show the recorded result. Never retry.
5. Raise `attempt` only after a definite refusal **and** a new press. Never after a timeout.
6. For messages, make `messageId` once, when the draft is made, and keep it with `commandId`. Clear the draft only once the message appears in the thread.
7. The payload is in the hash, so accept and decline can never share an id.
8. After OK, still watch for an "Answer delivery not confirmed" error item: the server can resolve a request and then fail to reach the agent.

### The rule for calls without a command id

`secrets.answerRequest`, `peerLinks.answerRequest`, `agentFeedback.answerRequest`, `threadHandoff.start`, `workflows.answer`, `forceStopThread`, `mcpApps.callTool`.

Never resend automatically. On a lost reply, reread the item; only if it is still `pending` offer the button again.

| Call | Server guard |
|---|---|
| secret, link, feedback | one answer under a lock; the second gets `already_answered` |
| handoff | with `turnItemId`, the second gets "already answered" (`ThreadHandoff.ts:1333`). **Always send `turnItemId`.** |
| workflow | the signal is named by this asking's token, so doubles collapse; a wait that has gone can return OK having done nothing (`WorkflowEngine.ts:1370-1384`). Trust the workflow state. |
| force stop | takes the `runId`; [R] an older one was refused |
| MCP app call | **no key in the schema.** An unknown outcome stays unknown: say so. |

## 7. Each type

### 7.1 Approvals

Item (V2:2384): `requestId, requestKind, prompt?, reason?, appName?, fullAccessOverride?, pushHooks?, options?[{decision,label,warning?,scope?:"project"}]`.

```
{ type:"runtime-request.respond", commandId, threadId, requestId,
  decision: accept|acceptForSession|acceptAlways|decline|cancel,  feedback? }
```

- Options: use `options` when sent. When absent the web client shows cancel, decline, acceptForSession, accept (`apps/web/src/components/chat/ComposerPendingApprovalActions.tsx:31`). [R] The ACP approvals carried none. Never add `acceptAlways`.
- `decline` lets the agent carry on; `cancel` is a separate choice. Use the labels T3 supplies.
- `feedback` is allowed only with `decline`, a live capability and `supportsFeedback`. Words may be dictated; the decline is still pressed.
- Show `warning`, `fullAccessOverride` and `reason` in full, beside the machine and project.

| Kind | Show especially |
|---|---|
| command | the whole command, scrolled to the end |
| file-read, file-change | full path; the diff when the thread has it |
| permission | what is granted and for how long |
| mcp-elicitation | server name; this is consent only, with no fields |
| push hooks (`pushHooks`) | that the commands run on this machine |

MCP elicitations: Codex and Claude reduce them to this consent card. Claude cancels URL-mode and unanswerable forms with no card at all (`apps/server/src/provider/CodexMcpElicitation.ts`; Claude:5561-5628, 15776). ACP agents' forms become questions (`packages/provider-acp/src/server/elicitationForm.ts`).

States: pending; accepted or declined (`resolved` + `decision`); answered elsewhere (the same, without our intent); `expired` (restart); `cancelled` (stopped); refused.

### 7.2 Questions

Question (V2:1838): `id, header, question, options[{label,description,value?,preview?}], multiSelect?, minSelections?, allowCustomAnswer?, initialAnswer?, required?`.

```
respond { answers: { [questionId]: string | string[] }, attachmentsByQuestionId?, modelSelection? }
```

Send `value` when the option has one, else `label`. Validate locally, since the server does not check values: required answered, `minSelections` met, no text unless custom answers are allowed, at least one answer.

- **Single:** options in a list; the looked-at option's `preview` is drawn beside it, not over it. Trigger chooses, Send sends. No send on choice, even with one question.
- **Multi:** trigger toggles; Send shows the count.
- **Text:** hold grip, read the transcript, Send. Talking again replaces; the stick scrolls.
- **Form:** stick left and right between questions; `initialAnswer` is prefilled and marked as such; a last page lists every answer.
- **Async** (`blocking:false`, capability `message`): the agent keeps working, so mark it quietly. The answer becomes a user message `async-answer:<requestId>`. All questions must be answered. It can be dismissed; [R] a blocking one cannot.

An ordinary message does not answer a live question (V2:1662). With one open, talking into the thread must say which it will do; default to answering the question.

States: as approvals, plus answered by an agent (`answeredBy`).

### 7.3 Secrets

Item (V2:2144): `label, reason, url?, placeholder?, delivery?:"file", fields?[{name,label,placeholder?,secret?,optional?}], secretStatus: pending|saved|declined|cancelled`.

Call: `{threadId, turnItemId, answer: {type:"save",secret} | {type:"save",values} | {type:"reference",reference} | {type:"decline"}}`. Errors include `already_answered`, `agent_stopped`, `fields_mismatch`, `not_found` (`packages/contracts/src/secretRequest.ts`).

Headset: show the label, reason and field labels; offer Decline (class C) and Other device. An open grip-to-talk must not target this card.

### 7.4 Link another machine

Item (V2:2179): `url?, reason, environmentId?, label?, hint?, requestedAccess?, linkStatus: pending|linked|declined|cancelled|failed, failure?`. Beside a `url`, `label` and `environmentId` are unauthenticated: do not display them as fact.

Headset: show and point elsewhere. "Not now" hides the card locally and must not say "declined".

### 7.5 Handoff

Item (V2:2216): `environmentId?, label?, projectId?, continuationPrompt?, handoffStatus: pending|accepted|declined|cancelled, acceptedLabel?, failure?`.

`threadHandoff.options {threadId}` lists machines; `start {threadId, environmentId, projectId, turnItemId}`; `cancel {threadId, turnItemId}`. The agent's machine is only a suggestion: show it as one and require a choice. `accepted` is not "moved": follow the thread's `handoff`, and `failure`. A fork's inherited card cannot be answered.

### 7.6 Feedback report

Item (V2:2247): `preview, conversationTrace?, feedbackStatus`. Call: `{threadId, turnItemId, answer:"send"|"decline", includeConversation?}`. It leaves the user's machines, so show the whole preview, keep "include conversation" off, and use class C.

### 7.7 MCP sign-in and outside actions

Sign-in is a `system_notice` with `mcpSignIn`. Outside actions are background tasks with `needsUserAction` (V2:1393), with nothing to send. Both: Other device. Show the task until it ends.

### 7.8 MCP app frames

`mcpApps.toolInfo {threadId,itemId,name}` gives `callable, readOnly, title`. `callTool` adds `arguments`; `readResource` takes `uri`; `updateModelContext` changes what the model sees. The frame is third-party HTML: never let it call without a class C confirm unless `readOnly`, and never let it draw T3 or headset controls. A first version should show it as a picture with "Open on another device".

### 7.9 Plans

There is **no plan approval request**. Claude's ExitPlanMode is always denied and captured as a `proposed_plan` (Claude:15635). The plan is `draft|active|completed|superseded` (V2:1868).

- Implement: `thread.interaction-mode.set default`, then `message.dispatch` with `sourcePlanRef {threadId, planId}`. The reference makes a second try fail with "Proposed plan X is not active." (Orch:9554-9600), so **always send it**. I found no use of it in the web or mobile apps, so a plan implemented there may remain `active`.
- These are two commands. Give each its own intent, and send the second only after the first is OK. If the second fails, the thread is left out of plan mode: say so.
- Revise: talk, Send, stay in plan mode.
- Unlock Implement after the plan has been scrolled to its end.

### 7.10 Messages, queue, steering, attachments, mentions

`message.dispatch {commandId, threadId, messageId, text, attachments[], context?, deliveryIntent?, dispatchMode, sourcePlanRef?, guestMessageId?}` (V2:3975).

| Want | Send |
|---|---|
| Default | `deliveryIntent:"auto"`: starts if idle, queues while starting, steers if the provider can, else queues, else restarts (`CommandPolicy.ts`) |
| Queue | `dispatchMode:{type:"queue_after_active"}` |
| Steer | `deliveryIntent:"steer"` |
| Stop and redirect | `deliveryIntent:"restart"` (class C) |

"Auto" can end in a restart. Label Send with what is likely, then show what happened. Safest default while a run is active: explicit queue, with Steer beside it.

Queued runs (V2:973: `queuePosition, queueHeld, explicitQueue`): `queued-message.promote-to-steer {queuedRunId,targetRunId}`, `queued-run.edit {runId,text}`, `.cancel`, `.reorder {beforeRunId|null}`, `.start`, `queue.resume`. [R] Deleting twice with one id is OK; a new id fails "is not queued". An edit re-dictates the text. An edit can lose the race with the run starting: keep the text as a draft.

Attachments: `attachments.createUploadUrl` returns an id and `relativeUrl`; POST the bytes there (`apps/server/src/http.ts:946`), then list the attachment in the message. The upload URL is a credential: do not log it. The one useful headset source is a capture of a panel, always shown before sending.

Mentions: `context.records[]` of kind `mention` (path) or thread. Point at a card and press "Mention" instead of typing `@`.

Slash commands are plain message text, and never steer: they queue. Offer the provider's list; never build one from dictation, so a transcript starting with "/" is not sent as is.

Guest messages: show the guest's name and text. Send passes `guestMessageId` and the server uses the guest's own text.

### 7.11 Model, effort, access

`thread.model-selection.set {modelSelection:{instanceId,model,options[]}}`, where effort is an option such as `{id:"effort",value}`; `thread.runtime-mode.set`; `thread.interaction-mode.set`. Choose from the server's own model list. More access is class C, less is class B. These replace a value, so a repeat is harmless, but a late resend could undo someone's newer change: drop it if the row has changed since.

### 7.12 Stop

Use `run.interrupt {threadId, runId, holdQueue:true}` with the run the wearer saw. Do not use `thread.stop`. Without `holdQueue` the next queued message may start at once. If `run_interrupt_request.unresponsiveAt` appears, offer `orchestration.forceStopThread {threadId, runId}`; its reply can name `sharedWithThreadIds`, other threads affected.

Stop is the one exception to the separate confirm, because it must be quick: hold trigger for 0.6 s on Stop itself. Force stop keeps the full two steps.

### 7.13 Workflow questions

Seen only through `workflows.subscribe` (`packages/contracts/src/workflow.ts:105,369`). `workflows.answer {runId, name, choice, reason?}`. Choices are plain strings, with details in `choiceDetails`.

## 8. Checking the fixtures

    node --no-warnings fixtures/t3/requests/check.mjs <T3>/packages/contracts/src

`effect` must resolve from that directory. The check decodes every payload, reply, error and stream item with T3's own RPC schemas and rejects
unknown fields. It proves shape, not behaviour; all fixture data is invented. Secret, link success, feedback, handoff, MCP app, plan, steering,
attachment, workflow and guest flows were only read in T3's source, not run.
