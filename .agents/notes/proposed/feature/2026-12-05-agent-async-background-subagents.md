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

This applies to interactive desktop turns (`headless !== true`) on Claude Code and Pi Durable, including turns sent from a paired device through remote access. Channel, scheduled-task, delivery-recovery and doctor turns (`headless: true`) keep today's hold, Stop and continuation behavior: nobody watches them for a later result. Codex, Cursor and ACP agents do not hold replies, and this Spec does not change their drivers. Since #26680, Codex and ACP agents also report background tasks to Main without holding the reply (`awaitingReply: false`). The Main rules that read background work therefore apply to them as well: the session-list indicator, stopping background work on delete and archive, the deferred settings change, and the edit confirmation.

A background task is any task the main agent starts in the background: a subagent, a workflow, or a `run_in_background` shell. The rules below apply to all of them.

A headless turn does not start on a session while an interactive turn's background work runs there. Channel, scheduled, delivery and doctor admission treat it as they treat an open reply today: a channel message gets the busy notice, a scheduled run is skipped, a doctor run does not start, and a delivery waits and is retried when the background work drains. Today the held reply keeps these turns out; once the reply settles, admission has to check background work itself. Otherwise the interactive task's result would reach the headless turn, whose reply goes to an external chat, and the task's approval requests would be decided under that turn's rules. Background work whose results never wake the main agent, such as Codex and ACP detached commands, does not hold these turns back. Remote-access turns are interactive and are not held back.

Moving a running foreground subagent to the background is out of scope. Pi Durable cannot re-parent a running child ([agent behavior package](../architecture/2026-10-18-agent-behavior-package.md)), and supporting it only on Claude Code would make the runtimes diverge. The user controls the mode through the prompt.

This Spec partially supersedes section 12 of the boundary ownership plan and the background reply continuity decision for interactive turns. Both stay current for headless turns. The final implementation layer cross-links and updates them.

### The reply settles when the main agent's turn ends

A successful native terminal settles an interactive reply even when background results are pending. `pendingResultToolCallIds` keeps attributing task events to the launching reply but no longer delays settlement. The topic returns to `done`, the composer shows Send, Claude Code follow-ups leave Main's queue, and Pi Durable inputs are admitted, as after any other completed reply. Background task chips, task cards and the Flow view keep updating through their existing channels.

### Results return at the bottom

A background result can wake an idle main agent after the launching reply has settled. In that case Main opens a new assistant row at the end of the current branch with turn origin `background-work`, instead of reopening the launching message. Its header shows a background-work label. Main saves the origin with the row, so the label stays after a restart, unlike the goal-round label, which lives only in a cache of the running session. A result that arrives while a reply is still open is folded by the native runtime into that run and stays in that reply. A background result never reopens a settled reply.

### Stop ends only the current turn

Session Stop on an interactive turn stops that turn and its foreground subagents. Background subagents keep running, and their results still wake the main agent afterwards, including a result that was already waiting when Stop arrived. A single background task is stopped with the existing per-task Stop in the right pane (`ai.agent.session.stop_background_task`), which the task's Flow view also shows while the task runs.

Stop also means that nothing the user sent starts on its own. A steer that the model has not read yet is withdrawn and shown as not sent, with Resend and Edit. Queued follow-ups do not start on their own either.

- **Pi Durable:** product Stop no longer stops running background children for interactive turns. Headless turns keep stopping them. An interactive Stop is recorded as foreground-only, so it does not keep later background results from waking the agent. A tool call that Stop aborts reads to the model as stopped by the user, so a woken agent does not redo the stopped work unasked.
- **Claude Code:** the connection keeps its subprocess on user Stop: it interrupts and reports `stop-confirmed`, as Pi Durable already does. It also declares `perTaskStopAffordance`, which spares background agents and workflows on interrupt; background shells survive the interrupt as well. Each unread steer is withdrawn with the SDK's `cancel_async_message`, which leaves queued task notifications in place.

### Background work stays visible

After its reply settles, a session with running background tasks keeps a running indicator in the session list, read from the existing background-task cache. Deleting or archiving such a session stops its background tasks and completes, instead of today's generic busy rejection. Archiving one or several selected conversations has no confirmation of its own and can be undone, but undoing it does not restart the stopped tasks. So when any of those conversations runs background tasks, archiving first shows a confirmation that names them; cancelling leaves the conversations and the tasks unchanged. Archiving all of an agent's conversations and deleting permanently already ask, and those confirmations stay the only prompt; the archive-all confirmation adds that running background tasks will be stopped. Quitting the app already asks for confirmation while background work runs (`RuntimeQuitConfirmationService`). That guard reads connection occupancy rather than the reply, so it keeps working after the reply settles and is unchanged. Nothing stops background work unless the user confirms an action that ends it.

A background task belongs to the session's branch, not to the message that launched it. Deleting that message leaves the task running and listed, and its result still opens a row at the bottom. Only the tool-call card goes with the deleted message. Task events addressed to a deleted row are skipped; they never count as a connection error.

### Background tasks still ask for approval

A background subagent whose tool call needs approval still asks the user, also after its launching reply has settled. Claude Code's own interface does the same: "Background subagents surface every permission prompt in your main session" ([subagents documentation](https://code.claude.com/docs/en/sub-agents)). The rules that decide when to ask are unchanged; this Spec does not change permission policy. New Claude Code and Pi Durable agents are created in `auto` mode (`createDefaults` in `agentRuntimeCapabilities.ts`), where a request is rare: destructive or out-of-workspace commands, global installs, tools that always need approval, and the user's own ask rules. An agent with no stored mode falls back to `default` (Ask Before Acting), where requests are frequent. Subagents still cannot ask the user questions: Claude Code removes `AskUserQuestion` from subagents, and Pi Durable answers a subagent's call as unavailable.

The request uses the existing approval card. The card names the source subagent and labels it as a background task, and the session row shows the pending badge. The request appears as its own message, never inside another reply. Claude Code connections already present every subagent request this way. Pi Durable chooses the presentation from the root conversation's attendance, so a background child's request during a later streaming turn would attach to that turn's reply. The implementation presents a background child's request as a message instead. The interactive responder stays reachable after the reply settles: it is recorded on the connection's background occupancy, not on the reply. Headless turns keep denying requests that need a person.

### Model and effort changes apply live

A model or reasoning-effort change applies to the foreground from the next message without a rebuild. A running background task keeps the model and reasoning effort it was launched with. Applying these changes live is a prerequisite, tracked in #26602 and implemented outside this stack. Claude Code switches the main loop with the SDK's `setModel()`. The CLI's effort setting is session-wide, so the gateway pins each subagent's effort, service tier and fast mode by `x-claude-code-agent-id` at its first request. Pi Durable reconfigures only the root conversation. A change the runtime cannot apply live needs a rebuild and follows the next section. Examples are a Claude Code model on another route, or an effort change on the subscription route, where the gateway cannot pin it.

### No new connection while background work runs

Three actions need a new connection: editing a user message, reassigning the session to another agent, and changing a setting such as the workspace, MCP definitions, skills, instructions or language. On both runtimes, Main does not create a new connection while background tasks run on the current one. Closing the connection would end those tasks. Keeping it beside a new one would keep its main agent alive: Claude Code's CLI wakes its own main agent on every task completion, and the host cannot stop that.

- **A rebuild-requiring setting change.** A message sent after the change starts at once on the current connection, with the settings that connection was opened with. The change takes effect once the background work releases the connection: the next message after that rebuilds the connection with the new settings. A reply records the model it actually ran with, not the newer selection. Nothing tells the user that the change is pending. A Claude Code effort change on the subscription route takes this path too.
- **Editing a user message.** Saving the edit shows a confirmation that names the running tasks, instead of today's generic busy error. Confirming stops the tasks and then applies the edit; cancelling changes nothing. The confirmation is interim: keeping the tasks running across the edit is tracked in #27478.
- **Reassigning the session.** The desktop offers another agent only in an empty conversation, which cannot have background tasks, so reassignment needs no confirmation. Main keeps refusing a reassignment while background work runs. An entry that offers reassignment in a conversation with messages must first ask to stop the tasks, as an edit does.

No timer forces the rebuild.

### Remote access

Turns sent from a paired device are interactive and follow this Spec. The device shows what the desktop shows:

- **Result rows carry their saved turn origin,** so the device shows the background-work label.
- **The device lists running background tasks** and receives their changes live.
- **A background approval that arrives after its reply settled is pushed live,** like an approval inside a streaming reply. Today such a card is only listed and answerable (`src/main/services/remoteAccess/README.md`).

Today's protocol cannot carry the task list or the live approval. Its live model assumes that session state changes inside a turn: every interaction belongs to an execution, and a change outside a turn reaches the device only through a history commit, which waits while another turn runs. Once replies settle before their background work ends, state also changes between turns. The protocol is reworked separately in #26918, which models session state that changes outside a turn and lets newer and older peers negotiate it. This Spec's remote part builds on that version. Older desktops and older mobile clients keep working with newer peers in both directions, and the mobile client adapts in the same release.

### Model guidance and documentation

Pi Durable's `subagent` tool description also permits `background: true` when the user asks for background execution. Claude Code's tool text comes from the SDK and is unchanged. The final layer updates `agent-session-runtime.md`, the remote access and remote protocol READMEs, and the affected package READMEs.

### Where running background tasks are shown

Running background tasks are listed in a one-line card styled like the queued follow-ups dock and placed directly above it (prototype variant B2). The card lists the running task names, expands in place, and each row opens the task's Flow view. It hides when no task is running. It replaces the task chips under the latest message. The existing task cards in the launching message and the Flow view are unchanged.

One detail is still open: whether the card's expanded rows carry their own Stop, which would sit next to the queued follow-ups' Remove. This Spec is updated with it before the renderer layer.

## Alternatives considered

- **Release the hold only when the user sends another message** (run-handoff): unblocks input but keeps Stop and an open reply after every background launch, so the user cannot tell the reply is done.
- **Write continuations back into the launching message:** keeps one row per request, but that message may be far above the end of the conversation, and a settled reply would reopen.
- **Settle the reply but keep Stop ending background work:** Stop in a later turn would kill work the user started earlier.
- **Send the waiting steer or follow-up right after Stop**, as queue-by-default terminal agents do when Esc interrupts the turn: Stop would no longer mean stop. In Cherry, steering is its own explicit action.
- **Force the rebuild after a grace period** (#20880): ends live work without asking the user.
- **Hold a message sent after a rebuild-requiring change until the background work ends**, in the queued follow-ups dock with an action that stops the tasks and sends now: the message gets no reply for a cause the user set earlier, and a task that never ends, such as a dev server, holds it indefinitely.
- **A second confirmation naming the running tasks before deleting permanently or archiving all of an agent's conversations:** the user has already confirmed an action that ends the session's work. Archiving selected conversations has no confirmation of its own, so it asks instead (AC6).
- **Keep background tasks running across an edit**, as Claude Code's own client does after a rewind: the intended end state, tracked in #27478. Claude Code would need the CLI's in-process `rewind_conversation` control request, which the SDK does not expose. Pi Durable would need an in-place rewind of the root conversation, because today's edit forks a new conversation and a result stays bound to the conversation that launched its work. Out of scope for this Spec.
- **Edit into a new session (Fork) while the tasks keep running in the original:** the user has two sessions to follow, and Edit no longer means the rewind users expect.
- **Hand background results to the foreground agent:** an edit, a reassignment or a rebuild would take effect at once, while the replaced connection only finished its tasks and their results went to the agent in the foreground. On Claude Code the CLI wakes the replaced main agent on every task completion, and the host cannot stop it, so that agent could still call tools based on a deleted conversation or an old workspace. Pi Durable could deliver those results quietly through `agent-behavior`, but the runtimes stay aligned. Shelved until the Claude Code runtime is retired.
- **A header button with a right-pane page** (prototype variant C): the button shows the running count and opens a "Background tasks" page in the right pane, grouped as pending, running and finished. The task names stay out of sight until the user opens the pane. Not chosen for the first implementation.
- **Move a running foreground subagent to the background:** Pi Durable needs native re-parenting for it. An experiment that gave every child a background owner worked, but it moved the turn-to-child abort cascade from native ownership into Cherry code. Deferred.
- **Apply the same change to channel and headless turns:** nobody is watching them, and a later result would arrive on a channel as an unsolicited message. Deferred.
- **Keep the turn origin only in a cache of the running session,** as the goal-round label does: after a restart, history would show several rows for one request with nothing to mark the background results, the confusion the label exists to prevent.
- **Add optional fields to today's session snapshot** for the task list and a signal to list approvals again: older peers keep working, but the protocol keeps its turn-only live model. Approvals would still be pulled instead of pushed, and subagent output would have no place.
- **Never ask from background subagents, denying like a headless turn:** the user's own ask rules would silently become denials, and under Ask Before Acting a background task could not run any command. Claude Code itself surfaces these prompts. Changing that is a permission-policy decision outside this Spec.

## Acceptance criteria

- AC1 — In an interactive session on Claude Code and on Pi Durable, a reply whose main agent launched a background subagent and finished its turn settles: the composer shows Send and the session list stops showing streaming, while the subagent's task card in the launching message keeps updating. (verification: unit — Main reducer and runtime service owner; Electron — runtime integration owner)
- AC2 — While that subagent runs, a newly sent message starts a new turn at once on both runtimes. (verification: unit — Main runtime service owner; Electron — runtime integration owner)
- AC3 — A result that arrives while the session is idle produces a new assistant row at the end of the branch with the background-work label, which remains after the app restarts, and the launching message keeps its content; a result that arrives while a reply is open stays in that reply without an extra row. (verification: unit — Main handoff and subagent wake tests with `setupTestDatabase`; Electron — runtime integration owner)
- AC4 — Session Stop during a later turn ends that turn and its foreground subagents, while a running background subagent continues and its result later wakes the main agent; per-task Stop ends only its own task. A steer the model has not read when Stop arrives is shown as not sent, and nothing the user sent starts on its own after Stop. (verification: unit — Pi Durable connection and Claude Code owner tests; Electron — runtime integration owner)
- AC5 — Headless turns keep the hold, the Stop behavior and the continuation into the same reply that exist before this change. (verification: unit — Main reducer and runtime service owner)
- AC6 — A session with running background tasks shows a running indicator in the session list after its reply settles, and deleting or archiving it stops those tasks and completes, instead of a busy error. Archiving one or several selected conversations while any of them runs background tasks first shows a confirmation that names the tasks; cancelling leaves the conversations and the tasks unchanged. The confirmation for archiving all of an agent's conversations says that running background tasks will be stopped. (verification: unit — Main agent lifecycle owner; renderer — session list owner; Electron — runtime integration owner)
- AC7 — On Claude Code and on Pi Durable, a message sent after a rebuild-requiring setting change such as the workspace, while background work runs, starts at once on the current connection with its earlier settings, and its reply records the model that connection ran. No timer stops the work. The first message after the work ends runs with the new settings. A Claude Code effort change on the subscription route behaves the same. (verification: unit — Main runtime service owner; Electron — runtime integration owner)
- AC8 — On Claude Code and on Pi Durable, a model or reasoning-effort change that the runtime applies live, made while a background subagent runs, lets the next message start at once with the new settings, while the background subagent continues on the model and reasoning effort it was launched with. A change the runtime cannot apply live follows AC7. (verification: unit — Claude Code and Pi Durable connection owners; Electron — runtime integration owner)
- AC9 — On Claude Code and on Pi Durable, after the launching reply has settled, a background subagent's tool call that needs approval shows the approval card naming that subagent as a background task, as its own message and not inside a later streaming reply; approving lets the task continue, and denying fails only that call. (verification: unit — Claude Code permission and Pi Durable approval owners; Electron — runtime integration owner)
- AC10 — While an interactive turn's background work runs on a session, a channel message for that session gets the busy notice, a scheduled run is skipped, and a delivery waits and starts after the work drains, as each does while a reply is open today. A message sent from a paired device starts at once. No headless turn presents an approval to a person. (verification: unit — Main runtime service, channel and delivery owners)
- AC11 — On Claude Code, a `run_in_background` shell launched by an interactive reply does not hold that reply, and when it finishes while the session is idle, its result opens a new row at the bottom with the background-work label. (verification: unit — Claude Code connection owner; Electron — runtime integration owner)
- AC12 — Deleting the message that launched a running background task leaves the task running and listed. Its result still opens a new row at the bottom, and no connection error is reported. (verification: unit — Main runtime service owner with `setupTestDatabase`; Electron — runtime integration owner)
- AC13 — On Claude Code and on Pi Durable, editing a user message while a background task runs shows a confirmation that names the running tasks instead of a busy error. Confirming stops them and applies the edit; cancelling leaves the conversation and the tasks unchanged. (verification: unit — Main runtime service owner with `setupTestDatabase`; renderer — message editor owner; Electron — runtime integration owner)
- AC14 — On Claude Code and on Pi Durable, Main refuses to reassign a session to another agent while a background task runs, and leaves the session and the tasks unchanged. The desktop offers reassignment only in an empty conversation, which has no background tasks. (verification: unit — Main agent lifecycle owner)
- AC15 — On a paired mobile client, a result row shows the background-work label, and running background tasks are listed with live updates. A background approval that arrives after its reply settled appears live and can be answered. An older mobile client with a newer desktop, and a newer mobile client with an older desktop, keep working without these additions. (verification: unit — remote protocol and remote access owners; interoperability — desktop and mobile client owners)

## Risks

- A single user request can again produce several assistant rows, the shape #20658 complained about. The background-work label and the live background task card are the mitigation, and Claude Code uses the same model.
- Retaining the Claude Code subprocess on Stop changes a long-standing path. A Stop that never confirms must still end the reply within the existing Stop bound.
- A confirmed quit, a crash or a forced kill still ends background work: the Claude Code subprocess exits, and Pi Durable marks running children interrupted when it reopens. Asynchronous use makes this more common; restart behavior is unchanged by this Spec.
- A background result that arrives after Stop wakes the main agent, which may still choose to redo the stopped foreground work. The tool results it reads say that the user stopped that work, which makes this unlikely but does not prevent it. Pi Durable also does not yet record a foreground subagent that Stop ends as stopped by the user; #26771 tracks that.
- A stuck background task stays in the background task card and keeps the session-list indicator until the user stops it. That is visible, but it is not resolved automatically.
- While background work runs, a rebuild-requiring change does not take effect, and nothing tells the user. Replies keep the earlier workspace, tools or instructions until the work ends, so a user who turned a tool off for safety still has it until then. A task that never ends, such as a dev server, keeps the earlier settings until the user stops it.
- Archiving stops a session's background tasks, although an archived session can be restored. The confirmations say so, but a user who confirms without reading still loses tasks they expected to finish in the archived session.
- While background work runs, saving an edit asks to stop the tasks. A long background task delays the edit, and the only immediate path ends the work. #27478 tracks keeping the tasks across an edit.
- A background shell that never ends, such as a dev server, keeps its session refusing channel messages and skipping scheduled runs, and keeps its deliveries waiting, until it ends or the user stops it.
- The remote part waits for the protocol rework in #26918. Both span two repositories and releases, and a peer without the matching version misses the label, the task list or the live approval.
- Under Ask Before Acting, every shell command of a background subagent asks. A long background run can then wait on approvals while the user works in another session, and the pending badge is the only signal outside it.
