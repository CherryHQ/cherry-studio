# Agent Note: Answering agent requests after a disconnect

Status: proposed

English | [中文](2026-12-18-resumable-agent-interactions.zh.md)

## Problem

An agent asks which files to index. I leave halfway through the form, close my laptop and return on another device. I want to find the question and know whether my answer will resume the waiting tool or arrive as another message. If I already clicked Send before losing the connection, I need to see what happened before deciding to retry. For an approval, I also need to know that the command, directory and permission scope are still the ones I reviewed.

The [tool timeline and composer](../feature/2026-12-18-tool-timeline-and-composer.md) defines where to answer. [#28665](https://github.com/CherryHQ/cherry-studio/pull/28665) and [#28667](https://github.com/CherryHQ/cherry-studio/pull/28667) put decisions and MCP requests above the native composer. This independent proposal defines who can still receive an answer after that UI disappears. It leaves the visual design and tool execution policies intact.

### Where recovery breaks today

At `0ee03a569945`, [desktop](../../../../src/renderer/pages/agents/useAgentChatRuntimeState.ts) can send an undelivered question answer as a new message and hand it back as a draft on failure. The [remote handler](../../../../src/main/services/remoteAccess/agentHandlers.ts) retires the question and rejects that answer. For other decisions it can return `applied` even on `undelivered`. A stored card, a recorded choice and a runtime that received the choice are three different facts. The [abandoned card fix](../../implemented/bug-fix/2026-11-06-retire-abandoned-approval-cards.md) explains why replaying a pending row is unsafe.

The [Codex protocol](../../../../packages/agent-runtime-codex/src/protocol.ts) already carries `delivery` and `questions` on `agentMessage`. The [session adapter](../../../../packages/agent-runtime-codex/src/session.ts) emits text events without those fields. A question the agent can leave open while working is lost before the composer sees it. A native `item/tool/requestUserInput` has a different lifetime.

### Evidence and limits

- In T3 Code source at `db5a48f4` the [Codex adapter](https://github.com/pingdotgg/t3code/blob/db5a48f48345a1413af2556e25113045f9250943/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts#L6923-L6952) projects asynchronous questions. [Recovery eligibility](https://github.com/pingdotgg/t3code/blob/db5a48f48345a1413af2556e25113045f9250943/apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts#L291-L323) checks the original node, thread and question data. [Recovery](https://github.com/pingdotgg/t3code/blob/db5a48f48345a1413af2556e25113045f9250943/apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts#L668-L694) can convert eligible questions to messages and expire other requests. [Delivery](https://github.com/pingdotgg/t3code/blob/db5a48f48345a1413af2556e25113045f9250943/apps/server/src/orchestration-v2/Orchestrator.ts#L13518-L13566) gives the answer a stable ID, queues it or steers a matching run. This was a source review.
- Static inspection of ChatGPT for macOS `26.1212.42035 (42895)` found a client path that filters answered request IDs from history, binds answers to question IDs and waits for acknowledgement. Some paths check expiration or request fingerprints. Stream offsets and resume tokens restore a separate stream. These observations establish no server retention or execution guarantees. The [public Agents SDK](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/) illustrates serialization of a paused run independently.
- On Cherry `8979ab01548` the [native close/reopen test](../../../../src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts) passed with the same `toolCallId`, a fresh `approvalId` and no write. A separate scripted-model probe with Pi Durable `1.7.0` and isolated SQLite killed the worker while waiting, reopened it, signalled a decision, rejected an opposite duplicate and killed it again before execution. Reopening finished the original input with one test write. This establishes feasibility at those two boundaries only. Neither a real provider nor a crash during the write was tested.

## Proposal

### What the user can do on return

Model three independent properties per request. Does it block progress? Which fields, actions and scopes are legal? Where can a reply go now? A disconnect changes connectivity. Only the owner can confirm a surviving wait, completion, cancellation or expiry.

| Evidence after reconciliation | Composer action | Effect |
| --- | --- | --- |
| Original callback still waiting | Answer or decide | Resolve that callback once, even after a window reload |
| Original task proves a durable wait | Resume original task | Signal only that task and request revision |
| Explicit asynchronous question | Answer later or send | Continue working and deliver a correlated user message |
| Callback lost for an ordinary question, complete context and writable original thread | Confirm “Send as follow-up” | Create a message in that thread, leaving the old tool closed |
| Approval, plan authorization or external challenge lost | Review history or request a fresh decision | No grant or answer carried forward |
| No acknowledgement or owner unreachable | Show “Checking delivery” and retain the submission ID | Reconcile before offering another send |
| Stopped, revoked, expired, superseded or wrong branch | Show the reason and disable submission here | Never wake a cancelled task or redirect a reply |

Keep the [decision dock](../../../../src/renderer/components/composer/variants/shared/DecisionDock.tsx) above the native editor. Show source, destination, pending count and any real deadline. Prioritize blocking requests and let users switch among pending items. Collapse and “Later” preserve the request and its original deadline. Decline sends a decision. Stop cancels through the owner. Switching branches hides actions until the original branch is active and revalidated.

An asynchronous question leaves ordinary composition and tools available until the user enters answer mode. In that mode disable unsupported controls, preserve the ordinary draft and respect option-only requests. Keep automatic plan transitions, agent communication, subagent controls, background progress and MCP events on the timeline. Only an explicit user request opens the dock.

### One decision path in Main

Extract the shared behavior behind `agent.interactions.list/get/respond` from Remote Access. Preserve [versioned forms](../../implemented/feature/2026-12-01-remote-interaction-forms.md), detail reads and existing remote grants. Desktop calls the same Main service through IPC with Remote Access disabled. The runtime, message store or task service remains authoritative for its own work. Main owns correlation, receipts and delivery attempts. Rebuild the pending view from those records on startup and reconnect, then apply events after the snapshot cursor. Refetch on gaps. Replaying history alone cannot reopen a settled interaction.

1. **Identify.** Persist or reference a stable `interactionId` before announcing a request. Bind owner, workspace, session, branch, source, execution, native turn and item or task, stable field IDs, revision, input digest, allowed actions, deadline and delivery capability. Keep transient callback IDs separate. Rebind only on proof from the owner. A changed plan, command, working directory, server, schema or scope invalidates the old decision. Legacy rows without proof remain historical.
2. **Submit.** Recheck caller access. Look up `commandId` within the authenticated caller and grant before checking pending status. Return the saved receipt for an identical retry, reject reuse with another payload. For a new command validate `expectedExecutionId`, `expectedRevision`, `inputDigest`, target, action, fields, scope and expiry against current owner data. In one write transaction conditionally claim the pending revision, record the receipt and enqueue any replayable delivery. Only one client wins. Others refresh the winning status.
3. **Deliver.** Acknowledge `recorded` only after commit. Report `delivered` on recipient acknowledgement and `continued` only on observed resumption. A queued answer can stay queued. Check cancellation and authority again before dispatch. If Main dies after sending, query the receiver by the same key. Retry only with proven idempotency or proof of non-delivery. Otherwise show `unknown`, keep reconciliation available and require explicit recovery. Never turn an ambiguous approval into a retry or a message.
4. **Protect drafts.** Extend the [draft cache](../../../../src/renderer/components/composer/variants/askUserQuestionDraftCache.ts) with device-local storage for explicitly safe fields keyed by user, session, branch, interaction and revision. Restore on the same device only. Clear on settlement, expiry, deletion or sign-out. Keep passwords, one-time codes, external authorization material and unclassified sensitive fields out of drafts, replay queues, receipts and logs. Ask again when volatile input is lost. Offline clients can edit safe drafts and must reconnect before submitting.

### Retain command identity without retaining secrets

After the interaction retry window, discard unneeded delivery details. Keep a terminal marker while the source can replay the interaction. Delete session content with the session. Both cleanup paths preserve [Remote Access command identity](../../../../docs/dev/references/ai/remote-agent-access.md#command-admission-and-response-loss) for the lifetime of the device and grant. After checking caller access, consult the receipt by `deviceId`, `grantId` and `commandId` before requiring a live session. Keep the disposition and an internal comparison tag. Strip answers from results and errors.

The [current handler](../../../../src/main/services/remoteAccess/agentHandlers.ts) hashes the [canonical command](../../../../packages/remote-protocol/src/agent/commands.ts) with SHA-256. A copy of that digest lets a reader check guesses for a short code. For every `agent.interactions.respond`, Main must instead store a versioned HMAC-SHA-256 tag over the canonically encoded receipt key and that digest. Include the complete method, preconditions and submitted values in the digest so changing one field still conflicts. Keep the intermediate digest in memory only. Never return the tag to clients.

Keep the dedicated key in the OS credential store, separate from the receipt database and its backups. Before enabling the new path, replace existing interaction digests with tags using the stored digests as input. Retain each key version while its receipts are valid. If a key is unavailable, allow authorized disposition lookup but block any submission that needs it. Never fall back to an unkeyed digest or admit an unverifiable retry as new work.

For sensitive or unclassified fields, override the usual client retry policy. Persist only the command ID and safe routing metadata. Send values only to a live receiver that can consume them without persistence. After a disconnect, query `agent.commands.get` before asking for input again. Require proof of non-delivery and a valid pending request before re-entry. An uncertain outcome stays `unknown`.

For example, a phone submits command `c7` for revision `3` and disconnects before the receipt arrives. Desktop shows the recorded choice and disables duplicate actions. The phone reconnects and reads the receipt through `agent.commands.get` or retries the same command. Even if the card has left the pending list, the original receipt still answers the retry. If the receiver cannot confirm delivery, both clients show the same uncertainty. Neither creates a second user message.

### Implementation order and ownership

1. **Main and clients.** Share request validation, snapshots, delivery outcomes and the dock. Keep old clients on compatible actions only. Exercise lost acknowledgements and competing devices before enabling new delivery modes.
2. **Codex and ordinary questions.** Project one nonblocking request from a completed `agentMessage` with `delivery: 'async'` and valid questions. Preserve text, derive stable question keys from native identity and field order when needed, and merge duplicate completion and replay. Use [session delivery](../../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts) with one stable message ID per answer, original question references and structured answers. Steer only a matching active execution that supports it. Otherwise queue in the same writable thread. Never silently change a live answer into a follow-up when dispatch fails.
3. **Runtime gates.** Keep Claude Code `canUseTool`, Codex and ACP decisions bound to their live requests unless the adapter proves recovery. Advertise free text only when supported, including `acceptsDenialReason` for denial feedback. An agent hook can expose a new wait if the runtime supports it. A hook alone cannot recreate a dead callback. Reissue lost approvals with fresh confirmation.
4. **Pi Durable.** Preserve [native turn authority](../../implemented/architecture/2026-11-18-pi-durable-turn-authority.md). At the [behavior gate](../../../../packages/agent-runtime-pi-durable/src/behavior/harness.ts) and [host](../../../../src/main/ai/runtime/piDurable/piBehaviorHost.ts), persist a wait keyed by native task and request revision before tool execution. Read a durable decision signal, recheck permissions and input, then let the gate authorize execution or the question tool return its answer. Exercise cancellation and restart on both sides of signal commit. Leave scheduling to the native harness.
5. **MCP and chat.** [Immediate elicitation](../../../../src/main/ai/mcp/McpRuntimeService.ts) needs its live callback. For [MCP Tasks](../feature/2026-12-16-mcp-tasks-agent-native.md), let [the task service](../../../../src/main/ai/mcp/tasks/McpTaskService.ts) refresh server identity, remote task, status, deadline and `questionDigest` before replying. Keep Job monitoring independent. For AI SDK chat, [AiService](../../../../src/main/ai/AiService.ts) already records decisions. Make continuation recoverable after the last decision in the batch, including a crash before scheduling or a missing caller window. Keep chat and agent histories separate.

## Alternatives considered

- Persisting only the composer or reconnecting the stream restores presentation while leaving the receiver unknown.
- Converting every lost callback to a message can move private fields into history and cannot authorize the original tool.
- A second scheduler for every runtime would compete with native queues, task monitors and cancellation.

## Acceptance criteria

- AC1 — Reload the window and reconnect a remote client while a callback survives. Both show the same pending request and legal actions. A missed event or replay never resurrects a settled card. (verification: Electron and remote integration)
- AC2 — Replay a Codex asynchronous question during ongoing work. One question remains, ordinary input still works, and one correlated reply reaches the matching run or its queue even after the turn ends. (verification: adapter and delivery integration)
- AC3 — Lose a live callback. Both clients require explicit follow-up consent for a recoverable ordinary question. Neither can reuse an expired tool, plan or external authorization. Option-only requests accept no text. (verification: renderer and Main integration)
- AC4 — Race two devices, drop the winning acknowledgement and retry. One decision wins, identical retries return its receipt and changed payloads conflict. A crash after unconfirmed dispatch produces no blind resend or false success. After the retry window and session deletion, reconnect with the same device and grant. Both `agent.commands.get` and an identical retry return the saved disposition. Reusing the ID for another interaction or method returns `IDEMPOTENCY_CONFLICT` without dispatch. Changing just one form value must also conflict after key rotation. With the original key unavailable, lookup still works and the retry cannot dispatch. (verification: SQLite integration and fault injection)
- AC5 — Stop, revoke access, change branch or mutate the reviewed input before dispatch. The old action cannot execute or wake a cancelled task. Legacy history grants no new authority. (verification: Main integration)
- AC6 — Restart Pi Durable while waiting and again after the signal commits before execution. The same task consumes one valid decision, rejects a conflicting duplicate and performs one test effect. A denial produces none. (verification: native SQLite process test)
- AC7 — Reconnect to a waiting MCP Task and answer the matching question. Changed server, expired task, changed digest and lost immediate callbacks cannot accept the old response. Progress alone opens no form. (verification: MCP integration)
- AC8 — Resume a partially completed safe form on the same device, switch requests and return to the intact ordinary draft. Sensitive fields leave no persisted value. Deferral preserves the original deadline. Submit a one-time code, lose the acknowledgement and restart. Inspect client retry storage, receipts, queues, logs and a database backup before and after cleanup. Neither the code nor an unkeyed digest of the answer or command may persist. Verify migration with a legacy receipt and reconcile by ID without replaying the code. (verification: Electron and storage inspection)
- AC9 — Close the AI SDK chat window during a multi-decision batch and restart after the final commit. Continuation starts once the batch is complete and recovery does not schedule a duplicate. (verification: Main integration and Electron)

## Risks

A local transaction cannot guarantee exactly-once external effects when a tool crashes mid-write. Keep uncertain results visible. Before rollout, each adapter must document its evidence for recovery, expiry, safe fields and deduplication. Enable each route only after its fault tests pass. This Spec changes no runtime, storage or protocol today.
