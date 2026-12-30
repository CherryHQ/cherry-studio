# Agent Note: Personal Assistant and on-demand project coordination

Status: proposed

English | [中文](2026-12-09-local-project-coordinator.zh.md)

## Problem

In Work, users can find sessions by directory. An Agent can hand work to another session, receive its result and run on a schedule. When a user comes back tomorrow to revise a report, they must still remember which session owns the draft, which version they saw and which schedule will use it. A directory alone answers none of those questions. This proposal builds on [session delivery](../../../../docs/dev/references/ai/agent-session-runtime.md) and [scheduled tasks](../../../../docs/dev/references/job-and-scheduler/scheduled-tasks-page.md).

## Proposal

**One place to ask, follow up and collect the result.** Personal Assistant (PA) is a desktop entry with one fixed main session per local profile. The Agent uses the current turn, context and tools to interpret intent, choose materials, delegate and judge results. Main and the runtime enforce authorization, execution order, persistence and reliable delivery. Add a deterministic check when a concrete failure requires it.

### Engineering principles

Engineering constrains capabilities, supplies capabilities and keeps execution reliable. The Agent makes decisions.

- Constrain capabilities. Main and the runtime check caller identity, scope, authorization, revisions, read-only restrictions and outbound limits.
- Supply capabilities. Reuse Cherry's sessions, tools, files and task services. Add only missing handoff and lookup capabilities.
- Keep execution reliable. Track scheduling, persistence, deduplication, recovery and delivery. Distinguish acceptance, execution and receipt.

Agents interpret intent and choose executors, tools, comparison methods and when to report. Check existing tools and infrastructure before adding engineering logic for a verifiable gap. Evaluate business decisions separately from enforcement.

### What the user sees

Open PA from either sidebar layout, a shortcut, a deep link or a second window. All paths lead to the same conversation. Preserve the existing landing page, Work recents, regular chats and Cherry Assistant. No setup wizard, model selection or directory is required before the first request.

For “Use the attached template for this week’s report, then translate the separate résumé”, show two work cards. Each shows its title, owner, verified state, blockers and available files. A card opens a read-only preview. Continue brings a removable work reference back to the PA composer. “Make the report English” resumes the report alone. An accepted card must never imply that execution or delivery succeeded.

| Session | Entry and visibility | Who may submit |
| --- | --- | --- |
| Global coordinator | The only PA conversation entry at launch | User input and authenticated coordination events |
| Project coordinator | Created on demand, internal to Main with no separate page | Authorized assignments from the global coordinator |
| Existing ordinary session | Reuse an eligible session by `session_id` without manual linking. Keep its original entry and composer | Original user and authorized PA deliveries share one target lock |
| PA-created work session | Only its authorized card details. No independent chat, ordinary lists, recents, search result, empty-session reuse or default route | Only controlled dispatch. Redirect a direct link to the card and reject ordinary reads, writes and forks in Main |

At launch, users can follow up on PA-created work and request revisions in the coordinator chat without switching between sessions. Revisit direct access to worker chats based on user feedback. When users open work details, they can inspect tool arguments and results for that assignment under the same rules as ordinary sessions and subagents.

Persist creation purpose when creating an internal session. One Agent can serve both kinds. In an interactive user turn, coordinators can search and read visible Agent sessions within the request scope. Project coordinators stay within their project. A lookup neither grants lasting access nor forwards historical attachments. Main rechecks the target at dispatch. The model never supplies or receives a `grant_id`. Ordinary Chat topics, coordinators, private workers and dedicated task sessions cannot be selected as ordinary targets. Cancelling work or pausing or removing a plan leaves independent user turns alone.

### One coordinator role, independent execution

Provision a protected `personal-assistant` Agent with Pi Durable. New global and project coordinators default to `auto`. Preserve saved settings and the permission modes of ordinary sessions and workers. The global and project coordinators use the same role, English system prompt (SP), tool contract, scheduler and lifecycle, with separate Agent identities, session histories and scope. Create or retrieve the Agent, main session and unique binding atomically. Keep a fixed main session through compaction, restart and model changes. If it becomes invalid, stop dependent dispatch and offer repair. Never silently promote the latest session or create a replacement.

Both coordinator levels reuse Cherry Assistant’s general capabilities and default bundled skills. Users configure PA once. The model follows the shared PA preference. Project coordinators use the global coordinator’s external MCP bindings, skill library selections, disabled tools and default permission mode (partially extended by per-project permission mode overrides in [PA SOTA L2 Orchestration](../architecture/2026-12-28-pa-sota-l2-orchestration.md)). Settings and installation actions update the same source and make their impact on all coordinators clear. Each coordinator keeps its own Agent ID, memory directory, workspace and local skills. Check current access against the actual session and reject revoked bindings. Shared selections convey no individual approvals and leave ordinary Cherry Assistant and worker settings unchanged.

```mermaid
flowchart TD
  User --> PA["Personal Assistant"]
  PA -->|Known work or new assignment| S["Work session"]
  PA -->|Ongoing project decisions| P["Project coordinator"]
  P -->|Project work| T["Work session in project"]
  S -->|completion| PA
  T -->|completion| P
  P -->|reply| PA
  PA -->|send_to_user| User
```

The arrows show responsibility. Main handles every transfer. A coordinator can answer, perform short authorized actions, create or edit projects and schedules, and organize materials. The SP steers long work to asynchronous delegation. Avoid a second classifier, polling model or a tool ban based on presumed duration. A work session is the last cross-session hop. Its existing Subagents can run in parallel. Independent sessions may also run concurrently.

| Need | Preferred action | Guard |
| --- | --- | --- |
| Known answer or status | Answer from committed evidence. Look up detail only as needed | Name missing evidence. Never infer progress from a timeout |
| Revise one deliverable | Resume the responsible session directly, including across levels | Recheck Agent, original branch, revision, environment and access. Preserve any outstanding project responsibility |
| New independent outcome | Use a separate work session for each independently editable outcome unless the request calls for an eligible existing session | For a new session, honor a compatible `agent_id`. Otherwise Main resolves Cherry Assistant and the work location |
| Shared background is essential | Consider a supported fork | Verify the whole prefix and checkpoint are shareable. Otherwise create a clean session with selected material |
| Continued project decisions | Delegate to that project for replanning, follow-up or conflicting evidence | Record the decision expected, acceptance criteria and return route. Do not wake every ancestor |

A worker is a session’s responsibility on this assignment. Reuse its Agent, harness, model settings, tools, memory and permission mode. Do not add a Worker Agent. The [creation path](../../../../src/main/data/services/AgentSessionMessageService.ts) defaults to the sender, and [cross-Agent routing](../../../../src/main/ai/mcp/servers/cherryAutonomyTools.ts) can choose the target’s last Workspace. Neither default applies to new PA work. Do not change ordinary defaults. An unavailable explicit target blocks the item.

PA coordinates sessions. Each target keeps its execution policy. Route a tool question or permission request to the user with the original session and turn. Reject late decisions after cancellation or a policy change. A dispatch grants no additional tool permissions. Keep both coordinator roles on Pi Durable for the first release. Verify input identity, tool authority, reminders, publication and recovery before enabling another coordinator harness. Leave existing Cherry Assistant installations unchanged.

### Project scope and files

Work manages the workspace name and directory. Each workspace can have one PA configuration keyed by `workspaceId`. Users need no activation step. Save the configuration on the first instruction edit, accepted project assignment or project schedule. Ordinary queries and direct dispatch leave it untouched. Saving instructions alone does not allocate a coordinator. The first operation that needs the coordinator creates a single binding. On first use, read authorized earlier work, including direct assignments, by scope and fetch only the necessary detail. No project-wide copy of the global conversation.

With no chosen folder, allocate a stable managed directory owned by the project Workspace. Keep per-session temporary storage for unrelated one-off work. The execution directory is the verified environment path, otherwise the Workspace path. Keep an existing binding stable. A missing explicit location blocks execution. Additional roots belong to the Workspace roadmap. Workers use the ordinary Pi file tools and Cherry permission policy. The Agent chooses whether to read, edit, replace or save a separate copy. A full write can overwrite an intervening change. PA checks the active delegation before writing. Use an available Git worktree for independent changes when appropriate. Never merge or remove uncommitted work automatically.

Archiving a project pauses its automation and preserves files, sessions and history. Restoring it reuses the binding. Show affected PA work and plans before the user confirms workspace deletion. Main verifies ownership before using the existing workspace cancellation, drain and deletion flow. Internal sessions cannot be deleted individually. Owned sessions can be removed with their workspace. Retain completed outcomes and content delivered to global PA. A deleted target cannot accept revisions. Linking work across scopes shares only approved material. A move that cannot keep its original history safe starts a new session with a link to its source.

Reuse the ordinary Session composer for uploads and `@` file selection. After choosing a project, users can refer to the original file or ask the executor to read a path in its working directory. A managed upload uses its saved content. An authorized Workspace file is read at execution. Save a separate copy only when a specific version must remain fixed. If a historical path no longer proves the original content, explain the gap. A replacement affects this request unless the user extends it to the schedule. A retry of notification uses the produced report, without rereading the changed source.

The Agent selects relevant material. Main rechecks the source, recipient, branch and current grant on each hop. Prepare bytes outside the transaction. Commit sanitized file parts, retained references and delivery together. Return selected managed artifacts through the same mechanism. Verify the receiver can read the intended bytes and the user can open the result. Do not widen access to a directory to enable a single file. Once a managed upload and the target message reference commit together, the recipient can read it as a session attachment under its own branch and file rules. Deleting the sender’s message does not revoke that independent reference. Check each onward handoff separately. Access to a live workspace file still depends on the current grant each time it is opened. Revocation cannot recall copies already read.

Both coordinator levels serve the same local user. When the global coordinator delegates to a project, Main includes the complete text of the selected user request, an optional assignment written by the global coordinator, and its required acceptance criteria as separate parts. A scheduled handoff includes only the bound plan’s instruction as its source text. Attachments remain explicitly selected and unrelated conversation history is excluded. Every worker receives the assigning coordinator’s instructions and selected files. The coordinator supplies relevant context and avoids disclosing secrets to workers or through replies, titles, errors and previews. Main checks provenance and file access without matching source excerpts or judging the meaning of free text. If recipients already share readable files, Agent memory or history, filtering this handoff cannot isolate them. The first release does not offer per-task isolation from an Agent’s existing memory or a reused session’s history. File selection and access checks still apply.

### Admission and steering

One desktop Main shares three logical modules. The event bus uses [typed events](../../../../src/main/core/lifecycle/event.ts) to publish committed facts by reference. The scheduler decides when a target may run. The coordinator chooses work and recipients. Neither module needs a second transcript, event store or durable task queue. Synchronous listeners schedule checks and return. Agent-loop tokens and tool events stay inside the runtime.

Notify after input, delivery acceptance or settlement, due registration, approval, cancellation or scope change. At startup, on real idle, on recovery and during a low-frequency sweep, reload pending records. Coalesce wake-ups by target while retaining each distinct input. A pre-turn check may register due work for that target through the same path. Do not scan every schedule before inference. The scheduler never decides that two natural-language messages mean the same thing.

| Source | When ready | While the target is busy |
| --- | --- | --- |
| Explicit stop, pause, approval, revocation or plain reminder | Main handles the authenticated action immediately | Apply to its actual owner without a model call |
| P0 user input | Always first among eligible inputs to this session, in submission order | Try Steer only on a compatible open interactive turn. Honor explicit Follow-up |
| P1 user-initiated work and its replies | Order by first ready time plus the P1 allowance | Wait without inserting into an active turn |
| P2 scheduled work and its replies | Same ordering, with a longer allowance | Remain pending. A new user-requested run does not reprioritize the schedule |

Compare only independent inputs whose dependencies, scope, revision, timing and authorization remain valid. Preserve causality. Break equal deadlines by stable enqueue order. A sole ready item runs immediately. A retry or restart preserves its original ready time. These deadlines rank work, never expire it. Continuous P0 input can starve background work. Measure the oldest wait and missed times. There is no new global inference quota or consecutive foreground cap.

Use one active loop per coordinator. Under the existing [topic lock](../../../../src/main/ai/streamManager/AiStreamManager.ts), wait for terminal persistence, recheck eligibility and let the existing owner claim once. Guard both the [delivery queue](../../../../src/main/ai/agentSession/AgentSessionDeliveryService.ts) and the [runtime launch path](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts). A lock alone cannot enforce priority. Never reorder inputs already accepted by Pi.

An event may wake an interactive coordinator without creating another execution mode. Keep source identity, available response channel and permissions separate. If the turn cannot accept Steer, queue the input. After an ambiguous submission, reconcile the original native ID before any retry. Only a confirmed rejection with released ownership permits fallback. Steer does not propagate across sessions. “Send it” followed by “wait” may reach one model request in order, but cannot reliably interrupt a tool in flight. Do not add a delay or scan before every tool. Report the actual outcome and never repeat an external action whose status is unknown.

### Delivery and responsibility

Keep project membership, current responsibility and the return route separate. A user may ask the global coordinator about a project worker directly. That query leaves the outstanding project assignment intact. A revision to work still under project coordination follows its owner. Transferring ownership requires an explicit, version-checked handoff. A project can look up an authorized result even when only the requester was woken.

| Operation | What Main commits | What ends |
| --- | --- | --- |
| `dispatch_work` | Create a session with its first delivery atomically or resume an eligible session. Request `completion` | One target turn. Check outcome as well as transport status |
| `coordinate_project` | Persist the assignment, recipient, revision and return anchor with a `none` delivery to the fixed project main session | The start message may be consumed while the commitment is open |
| `reply(final=false)` | Record progress for the assigning coordinator. Leave `deliveryInReplyTo` empty. Set `needs_attention: true` only for an immediate decision or blocker | Progress keeps the assignment open without extending the deadline or restarting work. Routine updates do not wake the owner. An explicit request returns `attention_queued`. Private schedules return `false`. A final report retires any outstanding request for help that the owner has not yet claimed |
| `reply(final=true)` | Check ownership and revision, close the commitment and write its one final reply in one transaction. Reserve `deliveryInReplyTo` for that start ID | The child commitment closes. Parent acceptance remains independent |
| `send_to_user` | Declare text for the original user entry. Pi commits the successful result | Preserve part order and replay the same declaration once |
| `render_ui`, `navigate` | Reuse the existing view and navigation tools at the verified user entry | A complete view can answer on its own. Button clicks create new inputs |
| `report_artifacts` | Select finished workspace files or verified child results in display order | Deliver to the user entry. An assigned project stages its own files privately and selects them in `reply` |

Keep [Delivery](../../../../src/shared/ai/agentSessionDelivery.ts) at `none` and `completion`. Its `accepted`, `delivering`, `consumed` and `failed` states track transport. Only `delivering` may own `turnRef`. A migration and a test may finish after the project coordinator returns. The first result can wake it for a progress decision. The second can produce a final success, partial result, failure or cancellation. A tool that returned a final result before its turn was interrupted must not publish a second one.

When several valid inputs share a turn, writes must specify the current input message’s `input_id`. For an upward report, `assignment_id` identifies the project assignment’s original `delivery_id`. Omit it only for a single eligible assignment. Otherwise choose by title and revision. Never infer the parent from the latest input, UI tab or model-supplied destination. Multiple results may wake the parent individually.

For an open project assignment from a user request, the owner can query `list_work(work_id)` for the latest verified `work[].progress` (`message_id`, `message`). Only an explicit request for attention queues progress for delivery. The flag has no effect on final reports.

The coordinator decides whether to wait, report separately or summarize once, following the latest user instructions. Explain gaps and failures. After interruption, compare the request and available tool arguments with accepted `item` numbers in `list_work`. Retry only when safe. An independent call that never started has no work record.

A text answer can cover successful results from the same request across turns. In `send_to_user.covered_delivery_ids`, list exactly their `delivery_id` values. A reply to its own receipt alone needs no list. Include that result when listing others. Select verified files by producer and file ID. Main verifies current revisions and records coverage on commit. Other items stay independent. A later receipt cannot repeat the same result. A fresh user request can ask for it again.

Only bound global and project coordinator roots exclude `AskUserQuestion`. For clarification, the coordinator asks via `send_to_user` or an available `render_ui` view, then ends the turn. The answer returns to the original entry as a new input. An assigned project reports the blocker to its parent through `reply`. Ordinary sessions retain their question flow and tool approvals remain unchanged.

When delegated work requires a user decision, a Pi worker asks through `AskUserQuestion` at the original user entry. Main reuses the ownership and routing checks for approvals and returns structured answers directly to the original live call. Global work routed through a project returns to the global entry. Direct project work returns to that project. Answers grant no tool permissions. Only the requesting worker waits. Coordinators can query the waiting state on demand. Questions and answers do not wake coordinators or append an SR by default. Stale or duplicate responses cannot affect another request. Native subagents and unattended schedules gain no new interaction rights.

Global and project conversations share Cherry’s Session layout, message viewport, scrolling and composer primitives. PA supplies public conversation entries, work cards, live requests and its own submission routes. Preserve declaration order, deduplicate delivered attachments and keep in-progress interactions intact when they scroll off screen. The ordinary Session history API stays closed to managed sessions. Verify scroll position per conversation and preserve the user’s reading position when a new message arrives.

Show each pending question and approval as a collapsible card in the originating conversation, ordered by registration time alongside messages and work cards. Later messages appear below pending cards. Cards scroll with the conversation and leave the composer available. Expand new cards by default. Preserve each card’s expansion state on refresh and remove it when resolved or withdrawn. Cards never take keyboard focus on arrival, refresh or removal. Users can click or press `Tab` to enter a card. Preserve the composer’s draft, caret, selection and IME composition. Pressing `Enter` in the composer must never answer a question or approve an action on a card.

Use Cherry’s existing interaction registry, stream idle timeouts and Pi Durable recovery. Refresh live requests on reopening the window. Respond only to a current registration, including after restart. Keep unsent answers in the existing per-request draft cache. An expired call stays closed. An interrupted job can report `cancelled` without a user decision.

Session parts retain each reply. Private source metadata holds the input selection and one correction claim. Work and delivery identify the result revision. Settled task runs own scheduled notices. Upgrade preserves prior replies without adding a separate publication record for new ones. A brief action label before a regular tool may appear while the user waits. It clears on steering or completion and never counts as an answer.

Keep internal events, raw tool arguments and private text out of public streams, saved history, search, remote access, exports, summaries and notifications. Internal deliveries can have `role=user`. Check trusted provenance. Every P0 must lead to a visible answer, accepted card, verifiable pending request or explicit failure. Only a direct user input with neither a committed public response nor an accepted delegation may receive one correction. Progress alone leaves it unanswered. Work receipts and upward reports never trigger a forced public reply. If a direct input still has no response or accepted work after settlement, Main shows a retryable status without exposing internal text. A silent background check may end quietly.

### Permission and recovery boundaries

Bind actions to the real coordinator root, session, branch, native thread, turn and assignment. The usable scope is the intersection of current policy, existing grants, delegated scope and executor capabilities. Check at discovery, invocation, claim and access, including Tool Search, Code Mode, MCP, local harnesses, forks and inherited extensions. Grant a narrow reply or dispatch capability to verified coordinator events. Do not unlock generic [headless session tools](../../../../src/main/ai/mcp/servers/cherryAutonomyTools.ts) or simulate a responder. Never let delivery itself confer unattended file or channel privileges.

The global coordinator can dispatch directly or through one project. Projects can dispatch only to their own workers. Reject self, ancestor, sibling-project and worker-to-worker delegation. Charge each accepted dispatch once against the root budget. Accept independently, preserving successful siblings if another item fails. Routine internal dispatch, continuation and handoff through `dispatch_work` and `coordinate_project` within verified PA scope require no additional user approval. Invalid calls are blocked and returned to the model for correction. Creating a Git worktree still requires separate approval in `auto` mode. Background turns stay within their authorized scope.

When a worker carrying out a current delegation or its foreground subagent invokes a tool that requires a user decision, use the existing `ToolApprovalRegistry` for the original call and revision. Keep the worker headless and show the approval once at the originating user entry: the project entry for direct project work, or the global entry for work originating globally, including through a project. Resolving the original call does not require an active coordinator turn or another model call. Rejection, cancellation, revocation or expiry prevents execution. Repeated clicks cannot repeat execution. Closing a window temporarily does not change approval eligibility. If no eligible user entry can respond, block the action and show the blocker once in the existing work status. Silent schedules retain their notification policy. Creating a schedule adds no confirmation dialog. Main authenticates the interactive request for plan and project changes, checks any current plan or project reference and its revision, and rechecks grants. Authorization never depends on matching a quoted passage.

| Persistent fact | Smallest owner and invariant |
| --- | --- |
| Scope and work | Unique global or optional project binding. Derive the card from session, active revision, owner and delivery. Each accepted item returns `work_id`, `revision`, `session_id` and `delivery_id`. Reuse the work ID across inputs. Main assigns the item number at admission and returns the original receipt for an exact retry under the same input. Revise, transfer or cancel by the observed `delivery_id`. Work-specific publication still requires `expected_revision`. The project coordinator can cancel work assigned directly by a project user. The global coordinator cancels work it assigned, including child work under that assignment. Do not reuse cascading `ownerSessionId`, `groupId` or `taskId` for coordination |
| Responsibility | Persist only continuing obligations. Key by source and stable item, with mutable, versioned target. Separate the accepted item from its current attempt |
| Deduplication | Keep a stable intent key, fingerprint and reference for the replay window. Main rechecks authorization before returning the original receipt for the same key and arguments. Different arguments conflict. Replanning cannot bypass the key by changing tool call ID |
| Claim and revision | Check the original execution branch, owner and expected version before claiming or publishing. An ambiguous fork leaves a result on the original card for review. A late result cannot replace a newer version |

Use synchronous `DbService.withWriteTx` operations for each atomic boundary. Keep model calls, native persistence, file copying and network access outside the transaction. Commit before waking. On restart reconcile native input IDs, recover original deliveries, then recheck open responsibilities and pending publications. An active obligation protects its anchors even after the initiating turn is consumed. Recheck both identities on reassignment, cancellation, deletion and timeout. Cancel only the matching live turn. Never abort a subsequent user turn.

Track waiting through real outstanding children, unread replies, a live question, pending approval or a future trigger. When none explains an open commitment, reconcile once for its current version, then surface it for review. Progress cannot reset deadlines indefinitely. A committed answer survives view loss. An unknown external outcome remains unresolved until verified. Clearing history invalidates stale retries and must not resurrect deleted content.

### Scheduled work and conditional notification

Keep four choices independent. The global coordinator, a project or a named work session owns the schedule. Plan management tools are available only to the global coordinator during user interactions. Cards and tools share `plan_id`. Each run keeps its own `run_id` and `plan_revision`. A fixed reminder can run in Main, stable work in its bound session, and changing assignments through a coordinator. The coordinator uses one `cron` tool. The global coordinator can query `runs` for plans it manages within the selected scope. A project coordinator can only query its authorized project runs. A work binding selects the work and retains its branch checks. Its reporting coordinator receives status for lookup, the next relevant input or an immediate queue check. Workers receive the current execution instructions and any authorized comparison evidence. They do not inherit PA plan tools or receive PA status reminders on ordinary inputs. Existing conversations retain their ordinary `cron` contract. Status alone does not start a model turn. Select coordinator execution when a scheduled task needs a decision. Delivery means always, under the user’s condition, or silent. Show saved sources, timezone, execution target, notification policy and next run on the card. The same edit command updates instructions, delivery, conditions and timing from the card or the coordinator.

For “Every Friday generate a report, tell me only about new high risks”, the coordinator decides whether to request an initial read-only check. That check cannot write business files, publish early or advance the regular cursor. The runtime records execution facts without maintaining file versions, comparison baselines or proof of each file read.

On Friday the executing Agent prepares the report. If the user requests a report only when risk increases, the Agent checks first. Preserve the user’s thresholds, exceptions and constraints. The Agent chooses Git, session history, scripts or other approved tools to compare changes and reports uncertainty when evidence is insufficient. No specific observation tool is required. Lack of a previous run alone cannot block a valid notification.

For protected runs, prevent [direct channel listeners and the ordinary task runner](../../../../src/main/ai/agents/runAgentTask.ts) and [default Job notifications](../../../../src/main/ai/agents/agentTaskJobHandler.ts) from publishing early. Keep internal collection and history. A conditional Agent can request delivery only to the bound outlet. A silent run has no notification tool. Commit the permitted pending delivery with the actual result after validating the current revision and grants. Retry that publication alone. Keep “no request to notify”, “could not check” and “no change observed” distinct.

Use [JobManager](../../../../src/main/core/job/JobManager.ts) and a unique occurrence per schedule, revision and intended UTC instant. In one write transaction reread the cursor and revision, register the occurrence, enqueue and advance the cursor conditionally. Use a separate idempotency key for explicit runs, including initialization. A busy target retains its accepted input. No silent substitution. Keep deduplication after terminal Jobs expire. Multiple schedules may report to one coordinator without owning its main session. Schedule removal preserves work, history and files.

Job handoff releases its slot. Count only actual failed executions toward the existing three-consecutive-failure pause. A known rejection does not count. Reconcile uncertain admission against the original input. A successful empty result resets the count. Cancellation, pause and a verified empty result are distinct. Check pause and authorization at claim and immediately before launch. Pause blocks new starts, allows in-flight work to settle once and retains pending outcomes. Resume only valid items. Missed recurring intervals and overdue one-shots are visible. Do not replay them automatically or let the timer fire an overdue external action on restart.

Use committed schedules, runs and deliveries for recovery. Even without another user message, restore future timers after registration rolls back and reconcile the original run after a failed handoff. Prefer startup, system wake, state changes and existing delivery retries. Avoid a PA pass over all schedules every minute. Do not call a model to poll progress or treat a missed occurrence as a new command.

### Stable prompts, memory and compaction

Use one English role SP at both levels. Reply in the user’s language unless instructed otherwise. Keep the tool declarations and their order, system text, working directory and committed prefix stable for identical configurations. Add an English system reminder (SR) only for relevant missing facts, after complete input or tool groups. Preserve user text and treat files, earlier answers and tool results as data. Do not rewrite previous reminders or resend an inventory of sessions on every turn.

Both coordinators share Cherry Assistant's guidance for product questions and feedback. Use a work session for an independently revisable result and a subagent for a local check. For new work, omit `session_id` and `agent_id` unless the user specifies a target. A session appearing in `list_work` alone never justifies selecting it. For mixed requests, answer the immediate question before delegating. Dispatch returns each admission to the current loop without forcing a stop or starting a separate turn. Finish remaining actions, then yield and wait for results without polling. An assigned project withholds `final: true` while child results are pending.

For a simple direct question, put the complete answer in the first `send_to_user` call. This built-in channel remains available when the user rules out external tools. When nothing remains to do, `end_turn: true` lets Pi finish after a successful tool call without another generation. Require one input on the root turn and one tool call in the batch. Accept a `send_to_user` declaration of `answer` for that input on an interactive turn or when handling a verified successful work receipt bound to the current turn. A project can also use `reply(final=true, outcome="success")` for the current input’s own assignment, including on the last child result. Exclude scheduled runs and their delegated assignments, progress, notices, failed calls and reports on other assignments.

```text
Use the user's language and requested format. Ordinary text cannot deliver
a reply. For a simple direct question, call mcp__workspace__send_to_user
first with the full answer in message. Answer before delegating.
Set end_turn: true on the last answer or successful final reply only
when there is one input and no further action remains.
Keep one owner per deliverable. Resume it for revisions. Ask a project
coordinator to take over only when the project needs continuing decisions.
Use tool_search for available capabilities. Pass only relevant authorized
instructions and files. Report to the assigning coordinator with reply.
Use send_to_user for text, render_ui for views and report_artifacts for files.
For direct requests, ordinary text before a tool may briefly label the wait.
Use vcc_recall for missing prior decisions and list_work for current work.
After dispatch, finish any remaining requests and end the turn naturally.
Never claim success from acceptance alone.
```

For a PA `completion` request, give the worker an English reminder that its final answer returns automatically. Tell it to avoid looking up or contacting the recipient across sessions. Keep sender and session IDs out of the reminder. New work dispatched by an assigned project inherits that project. The project coordinator reports verified results to its owner through `reply`.

The sample above establishes the role. The host supplies changing facts like the following only to the intended root. Reminders and tools share stable IDs. IDs alone grant no access. Prefer the same `file_…` handle for reads and delegation. Main resolves it within the current source only. Use local labels for files without an entry or a unique match. Retries and existing schedules keep their source bindings. Select registered results by `delivery_id` and `file_entry_id` together.

```xml
<system-reminder>
  <assignment input_id="M9" assignment_id="D0" work_id="W1" revision="2" />
  New work inherits this project. Use dispatch_work directly unless you need more information. Report verified results to your coordinator via reply.
  <result input_id="M9" work_id="W8" revision="1" delivery_id="D3" status="completed" />
</system-reminder>
```

On first use of a bound input in a model request, store its rendered factual reminder in private source metadata. An empty string records that none was needed. Retries and restarts reuse the original bytes. Later results belong to a subsequent eligible input. Main still verifies current permissions and revisions at tool execution. For coordinator `cron` calls with multiple inputs, supply `input_id`. An ambiguous selection prompts a retry.

At compaction preserve unresolved purpose, responsible session, revision, constraints, cancellation, return route, relevant evidence and the next decision. Keep native compaction, accounting and recovery for coordinators, ordinary sessions and Subagents. Reconcile against durable facts at resume. Reject stale revisions. Revocation does not imply forgetting. Main rejects subsequent reads and handoffs that rely on a revoked grant. Cherry and Pi retain their native handling of previously read content, summaries and memory. PA does not rewrite historical SRs or rebuild summaries on revocation. Explicit deletion requests follow the existing deletion workflow. Compare serialized prefixes between equivalent requests. Report actual provider cache hits separately.

Use existing settings and explicitly handed-off preferences. Current user instructions override project conventions, which override shared preferences within policy. Reusing Cherry Assistant can share Agent-level memory across workspaces. Project instructions and the project main session carry local decisions. Do not clone memory files or build a new synchronization layer. Cross-Agent preference sharing depends on separate upstream support and does not block the first release.

### Evidence behind the boundaries

The original comparison used Cherry `30d312e4c2` on 2026-12-10. [Anthropic’s comparison](https://code.claude.com/docs/en/claude-projects#classic-projects) distinguishes coordinating Claude Projects from classic project collections. [OpenClaw](https://docs.openclaw.ai/concepts/session#dm-isolation) also separates a single entry from the decision to share context. The first three products below are based on vendor documentation. The last three include source inspection at the linked revisions. These are design precedents, without runtime trials or access to closed services.

| Product and evidence level | How one assignment travels | Decision for Cherry |
| --- | --- | --- |
| Claude Projects, project UX baseline | One project has a persistent main conversation. Follow-ups can go to an existing thread. Overview shows active work and threads awaiting the user. The main conversation receives reports, and the user can inspect the worker thread. [Official project structure](https://code.claude.com/docs/en/claude-projects#how-a-project-is-organized) | Keep one Personal Assistant conversation entry with a unified right sidebar (tasks, details, plans, and shared assistant settings), while Main discovers workspaces automatically and preserves original destinations. |
| Cursor Projects, direct comparison | The coordinator takes assignments in chat. The project retains shared context and a task board. Schedules and subscribed events can wake it. In an internal on-call handoff, a new engineer’s coordinator used project material to identify work in flight and unattended issues. [Launch, 2026-09-10](https://cursor.com/blog/projects) · [On-call handoff, 2026-11-10](https://cursor.com/blog/projects-multiplayer) | Look up unfinished work when a coordinator first intervenes. |
| Devin Managed Devins, direct comparison | The main Devin dispatches to linked child sessions on independent VMs. It can steer workers, inspect their trajectories, or schedule a reminder to check back. Users can message workers directly. [Cognition product description](https://cognition.com/blog/devin-can-now-manage-devins) | Keep the execution identity. PA-created work opens as an authorized preview. Separate histories do not isolate file writes. |
| OpenClaw, asynchronous reporting in a personal assistant | Spawn registration records the controller, requesting session and turn, and requester lifecycle revision separately. Completion resolves the destination from the requester and delivers an event with an idempotency key. Recovery checks whether the report has been consumed. An isolated scheduled turn can collect and wait for child results when it needs to aggregate them. [Spawn registration](https://github.com/openclaw/openclaw/blob/d2bdde99bd3e4ff2907e70c001901982f83492ce/src/agents/subagents/spawn/subagent-spawn.ts#L549-L584), [completion event](https://github.com/openclaw/openclaw/blob/d2bdde99bd3e4ff2907e70c001901982f83492ce/src/agents/subagents/announce/subagent-announce.ts#L427-L534), [recovery](https://docs.openclaw.ai/gateway/restart-recovery#subagents), [scheduled delivery](https://docs.openclaw.ai/automation/cron-jobs/payloads#subagent-and-discord-delivery) | Remember the requester and branch. Release the model while a responsibility waits across turns. |
| Paperclip, issue-driven multi-agent coordination | An issue carries an assignee, project, parent, and state. A due heartbeat is claimed before enqueue. On issue checkout, a transaction checks the expected state, assignee, and run lock before recording the executing run. [Product model](https://github.com/paperclipai/paperclip/blob/94a904fb60c9789b7727978754e385e5052f3229/docs/start/core-concepts.md#L20-L76), [heartbeat scheduling](https://github.com/paperclipai/paperclip/blob/94a904fb60c9789b7727978754e385e5052f3229/server/src/services/heartbeat/scheduling.ts#L1368-L1427), [issue checkout](https://github.com/paperclipai/paperclip/blob/94a904fb60c9789b7727978754e385e5052f3229/server/src/services/issues.ts#L12926-L12987) | Claim atomically and retain only the necessary relationships. Avoid a parallel issue hierarchy. |
| OpenHands, distinct Canvas and SDK paths | The Canvas cloud launch path returns a conversation ID, link, and initial status. The SDK's `task` tool can wait for a worker result. Its `TaskManager` creates a separate child conversation and passes the parent working directory. Launch receipts, terminal receipts, and workspace isolation have distinct contracts. [Canvas launch result](https://github.com/OpenHands/OpenHands/blob/2c5f235a021bfcbe5c30bcc5e72cd082c87f9fb8/src/services/child-conversation-launch.ts#L443-L461), [SDK tool contract](https://docs.openhands.dev/sdk/guides/task-tool-set), [SDK conversation creation](https://github.com/OpenHands/software-agent-sdk/blob/fb041e668a8817cf43272ce52bd988932bbd35c9/openhands-tools/openhands/tools/task/manager.py#L280-L350) | Distinguish acceptance, completion and access to the artifact. |

- Separate eligibility time from ready-work ordering. Borrow deadline ordering for P1 and P2 only. Browser frame budgets and timer constants do not define model latency. [React Scheduler v19.2.0](https://github.com/facebook/react/blob/v19.2.0/packages/scheduler/src/forks/Scheduler.js)
- Long-running commitments need an owner and a stopping condition. A correction to one report does not silently become a project rule. [LangChain, Building Persistent Agents](https://www.langchain.com/blog/building-persistent-agents)
- An inbox, timers and a durable outbox allow waiting without polling. Window focus can suppress a notification. Reopen the committed result from history. [Anthropic, Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) · [Cherry notification delivery](../../../../src/main/services/NotificationService.ts) · [Notification deduplication record](../../../../src/main/data/services/NotificationRecordService.ts)
- Recheck current authority and evidence before claiming again. Worktrees can isolate code changes. Prefer a single writer for each shared file. [OpenAI, Symphony](https://openai.com/index/open-source-codex-orchestration-symphony/) · [Scheduling and recovery specification](https://github.com/openai/symphony/blob/main/SPEC.md#74-idempotency-and-recovery-rules)
- If absolute error count and error rate reverse the release recommendation, show both criteria, their source and the resulting choice. Leave an unspecified decisive judgment to the user. [Anthropic, How AI agents shape experts’ judgment calls](https://www.anthropic.com/research/agents-judgment-calls)
- Test a correction that stops only supplier B and a follow-up that preserves ongoing work. [LangChain, 2026-11-05](https://www.langchain.com/blog/agents-are-going-async)
- At a deadline, retain partial evidence, optional questions and unresolved approvals separately. [OpenAI, 2026-11-20](https://developers.openai.com/blog/time-awareness-and-async-input-for-personal-agents)
- Measure missed alerts and noise across three checks of the same blocker. [LangChain, 2026-11-17](https://www.langchain.com/blog/what-weve-learned-building-proactive-agents)
- After a policy change, recheck the authoritative file and keep historical evidence identifiable. [DejaVuBench, 2026-12-07, preprint figure 4](https://arxiv.org/html/2612.10884v1#S4.SS1.SSS2)
- Open the artifacts and recompute a total across different source revisions. A terminal status alone cannot establish usability. [HandsOffBench, 2026-12-01, preprint](https://arxiv.org/abs/2612.01122)
- Exercise two schedules and one user request against a constrained shared upstream account. Report delays without promising a global cap. [Anthropic, 2026-12-09](https://www.anthropic.com/research/multi-agent-governance)

### Two desktop walkthroughs

#### Independent evidence and a reversed decision

Prepare two versioned read-only inputs in a test workspace. The written supplier quote in `quotes-v1.csv` lists tax-inclusive prices in CNY and freight per order.

```csv
offer,unit_cny,freight_cny,working_days
A.standard,90,30,5
A.express,90,90,3
B.standard,88,80,3
```

The checkout preview in `checkout-v1.csv` gives the subtotal for ten units and a separate delivery charge for that order.

```csv
offer,quantity,subtotal_cny,delivery_cny,working_days
A.standard,10,900,30,5
A.express,10,900,90,3
B.standard,10,880,80,3
```

1. In PA, request separate checks of the quote and checkout preview for ten units each, express for A this time only, no purchase. Each worker receives its source and criteria without the other answer. Inspect the actual handoffs and file reads. The user needs only the main report.
2. From the main report the user can see A at CNY 990 and B at CNY 960, both in three working days, with B cheaper by CNY 30. The report attributes the express requirement to this request and links both original sources. When the user withdraws that requirement, each worker recalculates on its original task. The revised report shows A standard at CNY 930 in five days and B at CNY 960 in three. The user can reply “Five days works. Choose A.” Record the decision. Placing an order requires separate authority. A later comparison uses the ordinary criterion and the earlier report still explains its express price.
3. Replay step one separately, changing only B’s delivery charge in the checkout preview from 80 to 120 and labeling that source v2. The written quote supports CNY 960 for B and the preview CNY 1,000. Compared with A at CNY 990, the two sources favor different suppliers. The report identifies the row behind the CNY 40 discrepancy, presents both results, and leaves the choice open. Missing returns terms may appear as optional follow-up. Check for zero additional assignments, supplier contacts, and orders.
4. In the desktop walkthrough record active review time from report readiness to decision, required worker sessions opened, and further questions needed to decide. Record any evidence links the user opens voluntarily. For matching inputs the user can decide from the main report with zero required worker sessions and follow-up questions. For conflicting inputs the user can identify the discrepancy and decide whose figure to verify. Compare review time across report versions and record model runtime separately.

#### Pause across a weekend

Use a controlled `Asia/Shanghai` clock. Pause the project on Friday 2026-12-11 while one item is executing, another is admitted and waiting, a daily 09:00 check is enabled and a one-off is due Saturday noon. Deliver the running item’s result twice. Restart on Monday 08:55. The project stays paused, the running item has settled once, the waiting item has not started, and the two missed daily checks and one-off are distinguishable. Resume before 09:00. Revalidate the waiting item, start Monday’s check once and never auto-send the missed one-off. A stale pre-pause planner cannot dispatch on resume.

### Delivery order

1. **M1.** Ship a testable global path through a fixed PA, direct answers, one-hop work, attachments, cards, ordinary session reuse, P0 input, revision and recovery. Verify restart after first acceptance before adding other scopes.
2. **M2.** Enable optional project scopes, on-demand recursion, cross-turn replies, handoff, conflict resolution and authorized history access.
3. **M3.** Integrate scheduled work, read-only initialization, P1/P2 ordering under load, conditional publication and pause recovery. A dedicated Projects page follows separately.

## Alternatives considered

- Ending the turn on dispatch can drop another action in the same request. Requiring a public answer for each receipt can duplicate a combined report. Let the coordinator end a complete direct answer explicitly and identify which results a summary covers.
- A pinned chat with a longer prompt cannot enforce stable identity, prevent duplicate effects or recover a missed trigger.
- A permanent chat/work pair or a busy-time query fork needs another history and a rule for the next message when either loop finishes. One coordinator delegates costly work and retains one input owner.
- A coordinator at every hop adds inference to simple revisions. A single global planner must carry every project’s history. Reuse the same coordinator role only when local decisions are necessary.
- A single Agent would share long-term memory files across global and project sessions. Copying configuration into every project risks stale settings after changes or revocation. Separate identities with shared configuration require the runtime to verify both the source of settings and the actual executor.
- Extending `replyPolicy` with `manual` alone leaves no owner after consumption. Keeping `delivering` would retain the old turn. Reserving the unique reply link for progress blocks the final result. An advance checklist would couple a model prediction to delivery eligibility. Only accepted work creates an execution obligation.
- Generic background delegation would widen permissions for ordinary schedules and replies. A separate execution engine would duplicate queues, recovery, approvals and timeouts. Keep trusted coordinator admission and the existing executors.
- A new file-version service, a rule DSL and a global goal ledger would duplicate available files, tool-based reasoning and execution evidence. The tradeoff is that the executing Agent can misjudge conditions, so measure both false positives and omissions.

## Acceptance criteria

- AC1 — Opening PA concurrently in two windows and reopening after restart yields the same global Agent and main session. Existing profiles, landing page and ordinary recents are unchanged. (verification: populated SQLite and Electron — identity owner)
- AC2 — Eligible P0 wins even against overdue P2 on the same idle session. With example allowances of 5 and 30 seconds, P2 ready at 0 loses to P1 at 1 and wins against P1 at 28. At 25 the earlier enqueue wins. Only one contender claims after duplicate wakes. (verification: scheduler integration — runtime owner)
- AC3 — Check every target under current grants. Reject self, ancestor, sibling project and horizontal worker dispatch. A trusted return to a parent still works. Ordinary background runs gain no privileges. (verification: main integration — permission owner)
- AC4 — With three workers finishing out of order and one failure, the coordinator can release a verified result independently. When asked for one report, it summarizes once, identifies the failure and distinguishes conflicting criteria with their sources. Coverage tracks only the successful results named in the summary. A later receipt cannot repeat that summary. (verification: SQLite and Electron — delivery owner)
- AC5 — For two identically named tasks, an explicit card resumes the original branch. Ambiguity affecting the outcome prompts one relevant question. A tab change cannot redirect work. (verification: renderer and Electron — navigation owner)
- AC6 — Crash before and after acceptance or public commit, including after commit but before UI update. Replaying the same intent yields one work session, one accepted request and one answer. A changed target under the same key conflicts. (verification: SQLite fault injection and Electron — recovery owner)
- AC7 — When the binding and history are intact, a regular turn can rebuild lost native context under the same `sessionId`. A missing, archived or invalid main binding blocks dependent dispatch. Verify the original identity or offer compatible backup recovery. Never silently substitute another session or replay an action with an unknown outcome. (verification: SQLite and Electron — identity owner)
- AC8 — Concurrent first use creates one configuration per workspace. Viewing settings, discarding edits and direct dispatch leave an unconfigured workspace unchanged. Saving project instructions alone does not start a coordinator. First project-level decisions converge on one fixed session. Restore reuses it. Configure shared assistant settings from Personal Assistant. Verify that existing and new project coordinators share the selections, project memories and local skills stay separate, and an old connection cannot invoke an unbound MCP server. Disable a skill or tool and tighten permissions. Check existing and new coordinators without changing ordinary or worker session settings. (verification: SQLite, renderer and Pi integration — project owner)
- AC9 — Closing the window while Main remains alive preserves progress. After a restart with one item accepted, the coordinator can reconcile the original request with accepted positions and dispatch the second item without duplicating the first. Verify separate delivery and a single two-file report. (verification: recovery and Electron — delivery owner)
- AC10 — No extra dialog on ordinary scheduling or authorized internal dispatch, continuation and handoff. Invalid dispatch is rejected. In the default `auto` mode of a new coordinator, creating a Git worktree still requires approval. A genuine worker or delegated foreground subagent approval appears once at the originating global or project entry and settles the original pending call without another coordinator turn. Rejection, cancellation, revocation or expiry prevents execution. Duplicate responses cannot repeat execution. A tool variant, channel or stale approval cannot widen a grant. When unattended without an eligible responder, an action that still requires approval waits or reports a blocker without performing it. (verification: approval integration — permission owner)
- AC11 — Short answers need no worker. New delegated work defaults to Cherry Assistant, respects a compatible explicit Agent and reuses it for revisions. Internal sessions stay out of direct reads, edits, forks and ordinary listings. Eligible ordinary sessions can receive work without manual linking and retain their own composer. (verification: main, renderer and Electron — session owner)
- AC12 — Change the branch while a revision waits, then transfer the work. No delivery lands on the unrelated branch. Late results stay with the old revision. Cancelling an old request cannot stop an independent live turn. (verification: branch and cancellation integration — runtime owner)
- AC13 — A at 9,800 plus 500 loses to B at 10,100 delivered. Change only freight to 100 and A wins. In the mixed-source walkthrough, expose the CNY 40 conflict and ask which evidence governs without placing an order. (verification: fixed real-model fixtures — evaluation owner)
- AC14 — Reproduce the weekend pause across restart. Duplicate receipts settle once, pending work is not lost, expired one-off delivery does not run and the next valid occurrence starts once. An exhausted one-shot without verifiable run evidence cannot be shown as completed or automatically replayed. (verification: controlled clock and SQLite — scheduling owner)
- AC15 — Exercise all three schedule owners and two schedules reporting to one PA. A read-only Monday observation finds A, Friday adds B, the next read fails, then C appears. Only B and C notify once each. No early channel send, cursor advance or business write during initialization. Deleting a schedule preserves its user session. (verification: controlled clock, model and channels — scheduling owner)
- AC16 — While the worker writes a report, an available coordinator answers a status question before completion from committed facts. The answer excludes private tool history. (verification: Electron and execution traces — interaction owner)
- AC17 — Race four distinct dispatches for three remaining root slots. At most three succeed. Replaying one spends no extra slot. Block the excess item without rolling back its siblings. (verification: concurrent writes — coordination owner)
- AC18 — Resuming a known project task directly avoids project inference. On first later involvement, the project coordinator receives the complete selected user request and separate acceptance criteria, with or without an assignment message, and finds authorized earlier work. For a scheduled handoff it receives the bound instruction. Only the responsible coordinator combines conflicting results. (verification: model traces — routing owner)
- AC19 — Test “send” followed by “wait” before execution, after submission and with an unknown outcome. Preserve order and report actual effects. Do not promise interception or retry an uncertain send. (verification: controlled external sink — runtime owner)
- AC20 — After two compactions and a restart, the correct report and branch are recoverable. A newer receipt overrides a stale summary. The same work ID remains usable across inputs. A stale revision or out-of-scope ID cannot authorize changes. (verification: compaction and recovery — prompt owner)
- AC21 — Under one configuration compare the serialized SP, tool order and previously committed prefix across follow-ups, reminders and replies. Detect deliberate tool reordering. Record rebuilds for changed authorization, model or compaction. (verification: request capture — provider owner)
- AC22 — While busy, consume each amendment and independent request once in the original order. Honor Follow-up, queue rejected Steer safely and reconcile uncertain acceptance. Never open a second coordinator loop. A single direct answer can end the turn without an extra generation. Multiple inputs in the turn or multiple calls in the batch keep the loop open. Only an unanswered direct input without accepted work can receive one correction. (verification: runtime queue traces — runtime owner)
- AC23 — Use identically named files, an updated workspace file, a saved upload and a private marker in unrelated text. Verify workers receive coordinator-authored instructions with only selected files, the intended bytes reach each isolated recipient and the result opens after restart. After source deletion the committed upload remains readable on the target branch. A rolled-back handoff grants nothing. Revoking workspace access blocks further reads under that grant. (verification: real files, SQLite and Electron — file owner)
- AC24 — A per-report language override leaves later work unchanged. Reuse actual Agent memory rules. Verify that a new session for the same Agent can still receive that Agent’s memory across workspaces. Per-task isolation from existing memory or session history is out of scope. After revocation, reads and handoffs relying on the revoked grant fail. Previously read content and summaries follow native rules. (verification: prompt and permission fixtures — memory owner)
- AC25 — Two open project assignments, a user interruption and two competing final replies preserve the correct destinations. Progress never consumes the final slot. One terminal decision wins. Search, restart, remote clients and notifications expose no internal content. (verification: delivery and public projection — messaging owner)
- AC26 — A target last used B. Dispatch explicitly to a worktree in A. Verify the actual directory and block a released environment. A worker can create and edit a report under the same file policy as an ordinary session. Block the write if the user denies it, the delegation expires or the path points elsewhere during approval or queuing. Archiving the project or deleting its last worker keeps its managed directory, files and ordinary sessions. Failed ownership checks cancel no work. Confirmed deletion stops work in that workspace and removes related plans while keeping the original directory and files delivered to global PA. (verification: VCS, filesystem and SQLite — workspace owner)

## Risks

Model calls and approvals can delay a reply. P0 priority applies at admission, with no guaranteed service time. Selecting and phrasing instructions relies on coordinator judgment. Measure foreground latency, oldest background wait, extra model calls, mistaken routes and missing alerts. Repeat fixed tasks with one prompt change at a time and keep authority checks independently testable.

A local desktop cannot run after process exit. A platform notification is not proof of delivery. Revocation cannot erase information already observed. If storage, branch or provider evidence is missing, surface the gap. The first release has no global PA off switch. Hiding the entry leaves saved plans unchanged. Pause a project or plan to stop new starts in that scope while retaining authorized reads and settlement of work in progress. Support forward upgrades of existing profiles, preserving ordinary tasks, conversations and pending jobs. Managed plans are available in normal desktop profiles under the same permission checks as other profiles. Opening an upgraded profile in an older build is unsupported. Use a separate backup compatible with that build. An older scheduler can advance a timer without performing the work. On return, reconcile against managed run evidence and surface uncertain outcomes without replaying them. Current clients must keep internal records private.
