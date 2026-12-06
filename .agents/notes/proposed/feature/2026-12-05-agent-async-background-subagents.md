# Agent Note: Background subagents no longer hold interactive replies

Status: proposed

English | [中文](2026-12-05-agent-async-background-subagents.zh.md)

## Problem

The model already chooses whether a subagent runs in the foreground or the background: Claude Code's `Agent` tool takes `run_in_background`, and Pi Durable's `subagent` tool takes `background`. A user can ask for either in the prompt. Main still keeps the launching reply open until every background result it owns has returned (`pendingResultToolCallIds` in `agentSessionRuntimeState.ts`), as section 12 of the [boundary ownership plan](../simplification/2026-11-05-agent-runtime-boundary-ownership.md) requires. While the reply waits, its topic stays streaming. The composer shows Stop, and a new message waits until the background result has returned and been answered. Claude Code follow-ups stay in Main's follow-up queue; Pi Durable inputs wait in Main's queue because no native work is running. Background execution frees the model but not the user.

Section 12 chose to wait so that one request would not split into several replies (#20658). Claude Code's own interface makes the other choice: a background agent leaves the conversation free, and its result arrives in a later turn. The closed issue #17545 and the stalled PR #21033 asked for the same in Cherry.

The hold also hides five behaviors that become visible once a reply settles:

- **Session Stop ends background work.** Pi Durable's `requestStop` interrupts the root and then stops every running background child. Claude Code connections do not retain their subprocess on Stop, so Stop closes the CLI and every background task with it. Cherry also does not declare the SDK's `perTaskStopAffordance`.
- **Running work disappears from the session list.** The sidebar spinner reads only the topic stream status, so after the reply settles it no longer reflects running background work.
- **A configuration change waits invisibly.** A change that needs a connection rebuild waits until background work releases the connection (the rebuild deferral in `AgentSessionRuntimeService.ensureConnection`). The waiting state never reaches the renderer. Rebuilding earlier would end that work: the Claude Code subprocess exits, and Pi Durable interrupts running background children when the connection reopens (`decideOnOpen` in `agent-behavior`). The hold makes this path rare for subagents today; afterwards users will often change settings while background work runs.
- **Editing, changing the agent, deleting and archiving are refused.** Editing a user message and reassigning the session to another agent close every connection of the session, so Main refuses both while background work runs (`assertSessionEditable` in `AgentSessionRuntimeService`). Deleting or archiving the session is refused as busy for the same reason (`assertSessionsSettled` in `AgentLifecycleService` reads `isSessionBusyForArchive`, which counts background occupancy). The renderer enables all four from the stream status alone, so once the reply settles they would fail with a generic busy error.
- **Continuations go to an old message.** Background continuation reuses the launching assistant message ([background reply continuity](../../implemented/bug-fix/2026-11-09-agent-background-reply-continuity.md)). Once the user has moved on, the main agent's reaction to a result would be written into a message far above the end of the conversation.

## Proposal

### Scope

This applies to interactive desktop turns (`headless !== true`) on Claude Code and Pi Durable, including turns sent from a paired device through remote access. Channel, scheduled-task, delivery-recovery and doctor turns (`headless: true`) keep today's hold, Stop and continuation behavior: nobody watches them for a later result. Codex, Cursor and ACP do not hold replies today and are unchanged.

A background task is any task the main agent starts in the background: a subagent, a workflow, or a `run_in_background` shell. The rules below apply to all of them.

A headless turn does not start on a session while an interactive turn's background work runs there. Channel, scheduled, delivery and doctor admission also check background work, and admission is retried when the background work drains. Today the held reply keeps these turns out; once the reply settles, admission has to check background work itself. Otherwise the interactive task's result would reach the headless turn, whose reply goes to an external chat, and the task's approval requests would be decided under that turn's rules. Remote-access turns are interactive and are not held back.

Moving a running foreground subagent to the background is out of scope. Pi Durable cannot re-parent a running child ([agent behavior package](../architecture/2026-10-18-agent-behavior-package.md)), and supporting it only on Claude Code would make the runtimes diverge. The user controls the mode through the prompt.

This Spec partially supersedes section 12 of the boundary ownership plan and the background reply continuity decision for interactive turns. Both stay current for headless turns. The final implementation layer cross-links and updates them.

### The reply settles when the main agent's turn ends

A successful native terminal settles an interactive reply even when background results are pending. `pendingResultToolCallIds` keeps attributing task events to the launching reply but no longer delays settlement. The topic returns to `done`, the composer shows Send, Claude Code follow-ups leave Main's queue, and Pi Durable inputs are admitted, as after any other completed reply. Background task chips, task cards and the Flow view keep updating through their existing channels.

### Results return at the bottom

A background result can wake an idle main agent after the launching reply has settled. In that case Main opens a new assistant row at the end of the current branch with turn origin `background-work`, instead of reopening the launching message. Its header shows a background-work label, like the existing goal-round label. A result that arrives while a reply is still open is folded by the native runtime into that run and stays in that reply. A background result never reopens a settled reply.

### Stop ends only the current turn

Session Stop on an interactive turn stops that turn and its foreground subagents. Background subagents keep running. A single background task is stopped with the existing per-task Stop in the right pane (`ai.agent.session.stop_background_task`), which the task's Flow view also shows while the task runs.

- **Pi Durable:** product Stop no longer stops running background children for interactive turns. Headless turns keep stopping them.
- **Claude Code:** the connection keeps its subprocess on user Stop: it interrupts and reports `stop-confirmed`, as Pi Durable already does. It also declares `perTaskStopAffordance`, which the SDK documents as sparing background agents and workflows on interrupt. Implementation verifies whether background shells survive an interrupt. If they do not, that limit is recorded and shown rather than hidden.

### Background work stays visible

After its reply settles, a session with running background tasks keeps a running indicator in the session list, read from the existing background-task cache. Deleting or archiving such a session asks for confirmation that names the running tasks, instead of today's generic busy rejection; confirming stops them and then deletes or archives the session. Quitting the app already asks for confirmation while background work runs (`RuntimeQuitConfirmationService`). That guard reads connection occupancy rather than the reply, so it keeps working after the reply settles and is unchanged. Nothing stops background work silently.

A background task belongs to the session's branch, not to the message that launched it. Deleting that message leaves the task running and listed, and its result still opens a row at the bottom. Only the tool-call card goes with the deleted message. Task events addressed to a deleted row are skipped; they never count as a connection error.

### Background tasks still ask for approval

A background subagent whose tool call needs approval still asks the user, also after its launching reply has settled. Claude Code's own interface does the same: "Background subagents surface every permission prompt in your main session" ([subagents documentation](https://code.claude.com/docs/en/sub-agents)). The rules that decide when to ask are unchanged; this Spec does not change permission policy. New Claude Code and Pi Durable agents are created in `auto` mode (`createDefaults` in `agentRuntimeCapabilities.ts`), where a request is rare: destructive or out-of-workspace commands, global installs, tools that always need approval, and the user's own ask rules. An agent with no stored mode falls back to `default` (Ask Before Acting), where requests are frequent. Subagents still cannot ask the user questions: Claude Code removes `AskUserQuestion` from subagents, and Pi Durable answers a subagent's call as unavailable.

The request uses the existing approval card. The card names the source subagent and labels it as a background task, and the session row shows the pending badge. The request appears as its own message, never inside another reply. Claude Code connections already present every subagent request this way. Pi Durable chooses the presentation from the root conversation's attendance, so a background child's request during a later streaming turn would attach to that turn's reply. The implementation presents a background child's request as a message instead. The interactive responder stays reachable after the reply settles: it is recorded on the connection's background occupancy, not on the reply. The same holds for tasks on a connection that an edit, a reassignment or a rebuild replaced (see below). Headless turns keep denying requests that need a person.

### Model and effort changes apply live

A model or reasoning-effort change applies to the foreground from the next message without a rebuild. A running background task keeps the model and reasoning effort it was launched with. Applying these changes live is a prerequisite, tracked in #26602 and implemented outside this stack. Claude Code switches the main loop with the SDK's `setModel()`. The CLI's effort setting is session-wide, so the gateway pins each subagent's effort, service tier and fast mode by `x-claude-code-agent-id` at its first request. Pi Durable reconfigures only the root conversation. A change the runtime cannot apply live takes the path below. Examples are a Claude Code model on another route, or an effort change on the subscription route, where the gateway cannot pin it.

### Background results go to the foreground agent

A background task runs to completion under the snapshot it was launched with: model, reasoning effort, configuration and native context. Its result goes to the main agent that is in the foreground when the task completes. That agent opens a row at the bottom, as described above. The row's label carries the task description, so the result reads correctly even when that agent never saw the launch. Claude Code reports each task's output file in `task_notification`. Pi Durable can already deliver a child's result without waking the root (quiet delivery in `agent-behavior`).

Three actions replace the foreground connection while background work may run. None of them waits for that work, is refused because of it, or asks about it:

- **Editing a user message.** The edit deletes the edited message and every row after it, then continues from the retained prefix. It takes effect at once.
- **Reassigning the session to another agent.** The next message goes to the new agent at once.
- **Changing a setting that needs a new connection,** such as the workspace, MCP definitions, skills, instructions or language. The next message starts at once with the new settings.

In each case the previous connection is demoted instead of closed. It only finishes its tasks. Its main agent does not react to their results: Main discards any reaction the runtime starts on its own. The connection closes after its last task ends. A same-runtime switch or rebuild gives the new connection a native fork at the current head, so two connections never share one native transcript. If that fork fails, the change falls back to today's deferral and waits until the background work releases the connection. No timer forces a rebuild.

### Remote access

Turns sent from a paired device are interactive and follow this Spec. The remote protocol carries what the desktop shows:

- **Result rows carry their turn origin,** so the device shows the background-work label.
- **The device can list running background tasks** and receives their events.
- **A background approval that arrives after its reply settled is pushed live,** like an approval inside a streaming reply. Today such a card is only listed and answerable (`src/main/services/remoteAccess/README.md`).

New wire fields are optional, so older desktops and older mobile clients keep working with newer peers in both directions. The mobile client adapts in the same release.

### Model guidance and documentation

Pi Durable's `subagent` tool description also permits `background: true` when the user asks for background execution. Claude Code's tool text comes from the SDK and is unchanged. The final layer updates `agent-session-runtime.md`, the remote access and remote protocol READMEs, and the affected package READMEs.

### Undecided: where running background tasks are shown

Two placements remain under review in a local prototype:

- **A row above the composer:** a one-line card styled like the queued follow-ups dock and placed directly above it, listing the running task names. It expands in place, and each row opens the task's Flow view. It hides when no task is running.
- **A header button with a right-pane page:** a header button shows the running count and opens a "Background tasks" page in the right pane. The page groups tasks as pending, running and finished.

Both replace the task chips under the latest message. The existing task cards in the launching message and the Flow view are unchanged. One detail is also open: whether the row's expanded entries carry their own Stop, which would sit next to the queued follow-ups' Remove. This Spec is updated with the choice before the renderer layer.

## Alternatives considered

- **Release the hold only when the user sends another message** (run-handoff): unblocks input but keeps Stop and an open reply after every background launch, so the user cannot tell the reply is done.
- **Write continuations back into the launching message:** keeps one row per request, but that message may be far above the end of the conversation, and a settled reply would reopen.
- **Settle the reply but keep Stop ending background work:** Stop in a later turn would kill work the user started earlier.
- **Force the rebuild after a grace period** (#20880): ends live work without asking the user.
- **Wait for background work before a rebuild-requiring change, with an action that stops the tasks and sends now:** an earlier draft of this Spec. The foreground still waits, and the only way out ends the work.
- **Confirm and stop background work before an edit or a reassignment:** simple, but it ends work the user started for reasons the edit does not concern.
- **Let the replaced main agent keep reacting to its own results:** its reaction would land in a native context the foreground no longer uses. No mechanism carries rows added later into another context, so the foreground agent would not know the result.
- **Move a running foreground subagent to the background:** Pi Durable needs native re-parenting for it. An experiment that gave every child a background owner worked, but it moved the turn-to-child abort cascade from native ownership into Cherry code. Deferred.
- **Apply the same change to channel and headless turns:** nobody is watching them, and a later result would arrive on a channel as an unsolicited message. Deferred.
- **Never ask from background subagents, denying like a headless turn:** the user's own ask rules would silently become denials, and under Ask Before Acting a background task could not run any command. Claude Code itself surfaces these prompts. Changing that is a permission-policy decision outside this Spec.

## Acceptance criteria

- AC1 — In an interactive session on Claude Code and on Pi Durable, a reply whose main agent launched a background subagent and finished its turn settles: the composer shows Send and the session list stops showing streaming, while the subagent's task chip keeps updating. (verification: unit — Main reducer and runtime service owner; Electron — runtime integration owner)
- AC2 — While that subagent runs, a newly sent message starts a new turn at once on both runtimes. (verification: unit — Main runtime service owner; Electron — runtime integration owner)
- AC3 — A result that arrives while the session is idle produces a new assistant row at the end of the branch with the background-work label, and the launching message keeps its content; a result that arrives while a reply is open stays in that reply without an extra row. (verification: unit — Main handoff and subagent wake tests with `setupTestDatabase`; Electron — runtime integration owner)
- AC4 — Session Stop during a later turn ends that turn and its foreground subagents, while a running background subagent continues and later reports; per-task Stop ends only its own task. (verification: unit — Pi Durable connection and Claude Code owner tests; Electron — runtime integration owner)
- AC5 — Headless turns keep the hold, the Stop behavior and the continuation into the same reply that exist before this change. (verification: unit — Main reducer and runtime service owner)
- AC6 — A session with running background tasks shows a running indicator in the session list after its reply settles, and deleting or archiving it shows a confirmation that names those tasks instead of a busy error; confirming stops them and completes the deletion or archive. (verification: renderer — session list owner; Electron — runtime integration owner)
- AC7 — On Claude Code and on Pi Durable, after changing a rebuild-requiring setting such as the workspace while a background task runs, the next message starts at once with the new settings. The task continues under its launch settings, no timer stops it, and its result is answered by the foreground agent in a new row at the bottom. (verification: unit — Main runtime service and runtime connection owners; Electron — runtime integration owner)
- AC8 — On Claude Code and on Pi Durable, changing the model or the reasoning effort while a background subagent runs lets the next message start at once with the new settings, while the background subagent continues on the model and reasoning effort it was launched with. (verification: unit — Claude Code and Pi Durable connection owners; Electron — runtime integration owner)
- AC9 — On Claude Code and on Pi Durable, after the launching reply has settled, a background subagent's tool call that needs approval shows the approval card naming that subagent as a background task, as its own message and not inside a later streaming reply; approving lets the task continue, and denying fails only that call. This also holds for a task whose connection an edit, a reassignment or a rebuild replaced. (verification: unit — Claude Code permission and Pi Durable approval owners; Electron — runtime integration owner)
- AC10 — While an interactive turn's background work runs on a session, a channel message, a scheduled run and a delivery for that session wait and start after the work drains, while a message sent from a paired device starts at once. No headless turn presents an approval to a person. (verification: unit — Main runtime service, channel and delivery owners)
- AC11 — On Claude Code, a `run_in_background` shell launched by an interactive reply does not hold that reply, and when it finishes while the session is idle, its result opens a new row at the bottom with the background-work label. (verification: unit — Claude Code connection owner; Electron — runtime integration owner)
- AC12 — Deleting the message that launched a running background task leaves the task running and listed. Its result still opens a new row at the bottom, and no connection error is reported. (verification: unit — Main runtime service owner with `setupTestDatabase`; Electron — runtime integration owner)
- AC13 — On Claude Code and on Pi Durable, editing a user message while a background task runs takes effect at once without a confirmation. The task keeps running, and the foreground agent answers its result in a new row at the bottom of the edited conversation, labeled with the task description. (verification: unit — Main runtime service and fork owners with `setupTestDatabase`; Electron — runtime integration owner)
- AC14 — Reassigning a session to another agent while a background task runs takes effect at once: the next message starts with the new agent, and the new agent answers the task's result in a new row at the bottom. (verification: unit — Main runtime service and agent lifecycle owners; Electron — runtime integration owner)
- AC15 — On a paired mobile client, a result row shows the background-work label, and running background tasks are listed with live updates. A background approval that arrives after its reply settled appears live and can be answered. An older mobile client with a newer desktop, and a newer mobile client with an older desktop, keep working without these additions. (verification: unit — remote protocol and remote access owners; interoperability — desktop and mobile client owners)

## Risks

- A single user request can again produce several assistant rows, the shape #20658 complained about. The background-work label and the live task chips are the mitigation, and Claude Code uses the same model.
- If the SDK spares only background agents and workflows, a Claude Code background shell still ends on Stop.
- Retaining the Claude Code subprocess on Stop changes a long-standing path. A Stop that never confirms must still end the reply within the existing Stop bound.
- A confirmed quit, a crash or a forced kill still ends background work: the Claude Code subprocess exits, and Pi Durable marks running children interrupted when it reopens. Asynchronous use makes this more common; restart behavior is unchanged by this Spec.
- A stuck background task keeps its chip and the session-list indicator until the user stops it. That is visible, but it is not resolved automatically.
- While a demoted connection drains, two connections of one session run at once. State keyed by session today must be keyed per connection: Claude Code's approval emitter, tool policy and MCP catalog, the background-task cache, and per-task Stop routing. A missed key routes an approval or a task list to the wrong connection.
- A handed-off result reaches an agent that may never have seen the launch, or whose context no longer holds it after an edit. The task description in the result row is all it has.
- The native fork at the current head can fail, for example when the head has no fork checkpoint. The change then waits as it does today, without a visible state.
- The remote protocol change spans two repositories and releases. A peer without the matching version misses the label, the task list or the live approval.
- Under Ask Before Acting, every shell command of a background subagent asks. A long background run can then wait on approvals while the user works in another session, and the pending badge is the only signal outside it.
