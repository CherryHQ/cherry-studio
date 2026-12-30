---
description: Desktop AI commands and shared root/child message projection subscriptions over IpcApi
sources:
  - src/renderer/hooks/useStreamCommands.ts
  - src/renderer/services/aiTransport/StreamDispatchService.ts
  - src/renderer/services/aiTransport/MessageProjectionService.ts
  - src/renderer/services/aiTransport/ToolResultService.ts
  - src/renderer/hooks/useToolResult.ts
  - src/main/ai/messages/toolResultRead.ts
  - src/shared/ai/transport/stream.ts
  - src/shared/ipc/schemas/ai.ts
  - src/main/ipc/handlers/ai.ts
  - src/renderer/pages/personalAssistant
  - src/renderer/routes/app/personal-assistant.tsx
  - src/main/services/file/personalAssistantUploads.ts
---

# IPC Transport

## DeepSeek import commands

`ai.agent.import.prepare` opens the native ZIP picker and returns validated preview counts without requiring an existing Agent. `status` restores the source importer's latest operation; `start` creates a DeepSeek Agent with ordinary Pi Durable defaults and imports its sessions, while `cancel` stops unfinished work. Retries reuse the operation and Agent. `ai.agent.import.progress` broadcasts revisioned snapshots. `AgentImportService` owns execution independently of the dialog lifetime. Imported conversations use normal Agent session reads and navigation after publication.

## Commands and observation

Desktop consumers send commands through `useStreamCommands` or the existing conversation turn controller. They observe assistant output through the shared message projection store. Input admission and observation have separate lifetimes.

| Operation | Route | Owner |
|---|---|---|
| Submit or regenerate | `ai.stream.open` | `AiStreamManager.dispatchCommand` and the selected context provider |
| Stop and await teardown | `ai.stream.abort` | `AiStreamManager.abortAndDrain` |
| Attach a topic or child view | `ai.projection.attach` | Topic manager or child runtime owner |
| Release one observation lease | `ai.projection.detach` | Window-scoped projection subscriptions |
| Deliver a message update | `ai.projection.changed` | Directed IpcApi event to the subscribed window |
| Read deferred tool details | `ai.tool.get_result` | Latest accepted live result or persisted message output |
| Resolve approval | `ai.tool.respond_approval` | Existing tool approval owner |
| Send input to a child | `ai.agent.child.message` | Native child owner, if available |

The attach/detach requests carry a discriminated target (`topicId`, or parent `sessionId` plus child lookup `toolCallId`) and an ephemeral subscription ID. Snapshots and patches use `CherryUIMessage`; owner state carries activity/availability or per-execution terminal facts. See [Execution Overlay](./execution-overlay.md) for revision recovery and baseline scope.

Detach only removes a delivery lease. It never aborts a model or releases a native child. Stop is an explicit command whose promise resolves after Main drains the execution and terminal persistence, including the Agent runtime teardown needed before retry.

## Input and dispatch results

`submit-message` carries `userMessageParts` and the selected parent/model/request controls. `regenerate-message` carries the existing parent anchor instead of creating another user message. Approval-driven continuation is a Main command triggered by `ai.tool.respond_approval`, not inferred from renderer message content.

`streamDispatchService` returns and broadcasts the admission result, including reserved messages, active executions and branch-preservation facts. Existing optimistic-message consumers keep this result path. Blocked admission uses the existing localized toast; request failures reach the command caller. The service does not serialize submissions: Main arbitrates concurrent input, chat steering and Agent follow-ups.

Quick Assistant keeps submitted inputs in its temporary conversation. Home and Agent Chat read inputs from their history queries. `useStreamCommands` sends commands and fences late failures after a topic switch without attaching a projection. Views that need replies use `useProjectedStream`, which also reports runtime errors to the supplied handler.

## Personal Assistant

The global route `/app/personal-assistant` calls `POST /pa/scopes/ensure` and
reads `GET /pa/conversation`. The main window and detached windows resolve the
same binding. The unified right sidebar lists tasks, opens read-only work
details, and reads `GET /pa/schedules` lazily only when `schedulingEnabled: true`
and the user switches to the Plans tab.

The desktop `workRef` is the same stable ID the coordinator sees as `work_id`.
It opens a read-only inspector for the current assignment. The inspector
reads [work activity](./agent-session-runtime.md#public-responses-and-work-cards)
through `GET /pa/works/:id/process`. Large results and image previews use
the same readers as ordinary sessions. A `pa-work:` topic identifies the
work, revision, worker and optional child path. Main resolves that scope
against the current assignment on each read. This reference conveys no
permission to open a worker session.
An eligible private worker exposes its next model through the
[work model endpoint](./agent-session-runtime.md#project-configuration).
The card's continuation identifies the
conversation that can accept the next input. Main rechecks the reference,
project and revision at submission. A stale or mismatched link shows that the
work is unavailable. An ordinary session used for work still opens normally. Managed session
links go through `GET /pa/entry/:sessionId` before any chat surface mounts.
An authorized work link opens its global or project card. Previewing a
second card while composing a revision preserves the draft and selected
work. A late submission acknowledgement cannot navigate another view.

A trusted desktop window uses `ai.personal_assistant.projects.create` for a
named project with no selected folder. It sends the display name and a UUID
operation key. Reuse that key only to retry the same intent. Main allocates a
persistent directory and commits the workspace and project together. The command
accepts neither a path nor an agent or session identity. To [enable an existing
workspace](./agent-session-runtime.md#project-configuration), use its DataApi ID.

The composer calls `ai.personal_assistant.submit` with text and current
[upload IDs](../file/file-manager-architecture.md#personal-assistant-uploads).
**Send** and the send shortcut allow the runtime to steer an eligible active turn.
**Send next turn** sets `followUp: true` on that same command. A busy coordinator
queues the full input, including attachments and any selected work reference.
An idle coordinator can start it immediately. Both actions keep the draft until
Main accepts the input.

To refresh the command catalog or context usage, the composer supplies the
coordinator scope on the session query. Main checks the window and matches
the session ID to the active binding. The ordinary query still rejects
managed sessions.

Manual `/compact` uses `ai.personal_assistant.submit` with a matching
`commandName` and text only. Main runs the native command on the bound
session and returns a command result. A successful compaction creates no
user message or missing-reply retry. Generated buttons cannot request
compaction. Main rejects `/clear` and `/goal` even when typed directly.

When `PersonalAssistantComposer` is rendered with an explicit project workspace
binding (`workspaceId` and `canLinkWorkspaceFile`), it offers project-file
selection through `@` and the quick panel via
`ai.personal_assistant.workspace_file.select`; the default global PA
conversation currently uses standard attachment uploads.
`ai.personal_assistant.workspace_file.select` accepts an optional suggestion
with the project revision and a path. Main validates the candidate before using
it to position the native picker. Only the file confirmed in that picker can
produce a reference. The same window submits its opaque ID as a
`workspace-file` part. Main rechecks the project and original input before
reading the current file. Ordinary uploads use saved bytes.

On the global route, `workspaceId` limits one input to a project and keeps
the global conversation open. For a project conversation,
`coordinatorWorkspaceId` selects its fixed session for history, submission
and approval commands. Main checks the project and work selection together,
then returns a small admission result. Accepted inputs, replies and work cards update through
[committed DataApi reads](./agent-session-runtime.md#public-responses-and-work-cards).
A blocked input keeps the draft. A lost response calls for checking the
conversation before resending.

`ai.personal_assistant.approvals.changed` carries no arguments. Windows
read pending previews through `ai.personal_assistant.approvals.list` and
respond through `ai.personal_assistant.approvals.respond`. Each live request
keeps the `createdAt` timestamp Main assigned on registration so a refresh
preserves its position in the conversation. The originating
PA entry receives the worker's name and work title. For a `question`
preview, submit `approved: true` with `updatedInput.answers` and optional
`updatedInput.annotations`, or decline with `approved: false` and no input.
Permission decisions reject `updatedInput`. Main checks the live request and
returns the response to that worker even if the coordinator is idle.
The ordinary session cannot respond through `ai.tool.respond_approval`.
See [Tool approval](./tool-approval.md#personal-assistant-approvals).

## Tool result reads

A deferred result is addressed by `{ topicId, messageId, toolCallId }`. The reference identifies the latest value; it carries no content revision and cannot retrieve an older result. `ai.tool.get_result` requires an explicit `purpose`:

| Purpose | Ready response | Limit |
|---|---|---|
| `preview` | Structured `output` plus `truncated` | At most 32 KiB for the serialized UTF-8 response; fields and collections may be shortened |
| `text-range` | Serialized JSON text or legacy envelope text plus optional `nextCursor` | At most 256 KiB of UTF-8 text per read; `cursor` is a byte offset, defaulting to zero |
| `full` | Complete `output` | Explicit full-value consumers such as copy and export; no preview truncation |

`status: 'ready'` carries the requested purpose. The current handler returns `unavailable` when neither the live owner nor persisted output can resolve the identity. The protocol also permits `pending`; consumers retry it on relevant invalidation or reattachment. Neither availability status changes the tool execution state, and `unavailable` is not an execution failure.

Ordinary deferred cards fetch details when opened. Generic readers page serialized text and load bounded media previews; specialized cards use bounded previews. Legacy entity ranges retain the skeleton and inline values, followed by blob bodies labeled with their field paths. Copy and export request `full` explicitly, including meta-tool cards that display bounded previews. A replacement invalidates the current reader and restarts pagination from byte zero; cursors do not pin historical values.

Each renderer shares a latest-value LRU bounded to 16 MiB of serialized UTF-8 responses. It deduplicates active reads and fences obsolete completions locally, without an immutable SWR cache or content-version keys. A full response larger than that budget reaches its explicit mounted consumer but is not retained in the shared cache. Closing the last conversation observer releases that topic's cached and in-flight ownership while preserving other observers. Projection replacement, reattachment and relevant persisted-message changes invalidate retained details; ordered delivery is described in [Execution Overlay](./execution-overlay.md).

## Status and other transports

`useTopicStreamStatus(topicId)` still reads `topic.stream.statuses.<topicId>` from shared cache. Sidebar status, read receipts and approval anchors remain cross-window mirrors; message bodies travel through directed projection delivery.

The low-level `ai.stream.attach/detach` and chunk events remain available for existing raw-stream consumers. SSE, channel and one-shot prompt listeners keep their stream-specific contracts. Desktop root/child views no longer use chunk replay or `IpcChatTransport`.

## One-shot text generation

`ai.text.generate` accepts `disableTools: true` for text-only background work,
including the fallback for runtimes without native next-prompt prediction.
Claude Code, Pi, Pi Durable and Grok Build use `ai.agent.session.predict_prompt` and
`ai.agent.session.abort_prediction`; see [Agent Session Runtime](./agent-session-runtime.md#next-prompt-suggestions).
The flag suppresses tool registration
without creating or changing an Agent execution. An optional `requestId` pairs
the request with `ai.text.abort`; callers must still ignore stale results.

## Related references

- [Execution Overlay](./execution-overlay.md) — projection publication and recovery.
- [Tool Approval](./tool-approval.md) — approval ownership and persistent decisions.
- [Stream Manager](./stream-manager.md) — Main execution and persistence.
