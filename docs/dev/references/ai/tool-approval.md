---
description: Main-as-writer tool approval through ai.tool.respond_approval, approval-requested parts, and persistent MCP decisions
sources:
  - src/main/ai/AiService.ts
  - src/main/ai/agentSession/AgentSessionRuntimeService.ts
  - src/main/ai/agentSession/RootMessageProjection.ts
  - src/main/ipc/handlers/ai.ts
  - src/renderer/pages/home/hooks/useToolApprovalBridge.ts
  - src/renderer/components/chat/messages/hooks/useMessageLeafCapabilities.ts
  - src/renderer/pages/extensions/mcp/McpSettings.tsx
  - src/main/ai/runtime/claudeCode/settingsBuilder.ts
  - src/main/ai/runtime/claudeCode/sandboxSettings.ts
  - src/main/ai/toolApproval/sandboxPolicy.ts
  - src/main/ai/runtime/piDurable/durableSandbox.ts
  - src/main/ai/runtime/claudeCode/ClaudeCodeRuntimeDriver.ts
  - src/main/ai/runtime/claudeCode/ToolApprovalRegistry.ts
  - src/main/ai/runtime/claudeCode/hooks.ts
  - src/main/ai/toolApproval/ToolApprovalRegistry.ts
  - src/main/ai/toolApproval/builtinToolPolicyRegistry.ts
  - src/main/ai/toolApproval/commandPolicy/index.ts
  - src/main/ai/toolApproval/commandPolicy/checkCommand.ts
  - src/main/ai/toolApproval/commandPolicy/policyEvaluator.ts
  - src/main/ai/toolApproval/commandPolicy/readOnlyCommand.ts
  - src/main/ai/toolApproval/commandPolicy/commandParser.ts
  - src/main/ai/toolApproval/commandPolicy/commandSemantics.ts
  - src/main/ai/toolApproval/commandPolicy/policySchema.ts
  - src/main/ai/toolApproval/commandPolicy/command-policy.json
  - src/main/ai/toolApproval/commandPolicy/builtinDestructiveDetector.ts
  - src/main/ai/runtime/piDurable/piApprovalFacts.ts
  - packages/agent-behavior/src/orchestration/gate.ts
  - src/main/ai/toolApproval/builtinToolPolicy.ts
  - src/main/ai/toolApproval/toolGuards.ts
  - src/main/ai/toolApproval/dependencyGuard.ts
  - src/main/ai/toolApproval/userDataSqliteGuard.ts
  - src/main/ai/runtime/claudeCode/guardRules.ts
  - src/main/ai/mcp/createMcpBridgeServer.ts
  - src/main/ai/mcp/McpRuntimeService.ts
  - src/main/ai/mcp/mcpRequestOptions.ts
  - src/main/ai/mcp/connections/ClientMcpConnection.ts
  - src/main/ai/mcp/connections/ExternalMcpConnection.ts
  - src/main/ai/tools/adapters/claudeCode/agentTools.ts
  - src/shared/ai/tools/mcpSourcePolicy.ts
  - src/shared/ai/claudecode/toolRules.ts
  - src/renderer/components/composer/variants/PermissionRequestComposer.tsx
  - src/renderer/components/chat/messages/tools/model/projectToolCall.ts
  - src/renderer/components/chat/messages/tools/shared/ArgsTable.tsx
  - src/shared/ipc/schemas/ai.ts
  - src/main/services/ComputerUseApproval.ts
  - src/main/services/ComputerUseService.ts
  - src/main/ipc/handlers/computerUse.ts
  - src/shared/ipc/schemas/computerUse.ts
  - src/renderer/components/composer/variants/ComputerUseApprovalComposer.tsx
---

# Tool Approval

## Model

Main is the single writer of approval state. The renderer surfaces an
`approval-requested` ToolUIPart, takes the user's decision, and posts it
to Main. Main applies the decision to the DB-authoritative anchor parts,
persists, and resumes the stream.

A card whose request is gone is never left answerable. When a connection or
stream ends with an approval still pending, `ToolApprovalRegistry.onAborted`
retires the persisted card to `output-error`, so the composer stops offering a
question nothing can receive. When Pi Durable resumes an interactive turn on startup,
a still-pending tool approval or Ask User Question registers a fresh interaction.
Turns recorded without a desktop responder keep their headless behavior.

Claude Code in Plan Mode omits built-in file mutation tools from the model's tool list.
Switching into or out of Plan Mode refreshes that list for the next turn. A switch
into Plan Mode during a turn also blocks file mutation calls and non-read-only `Bash`
or `PowerShell` calls (including writes via redirections or pipelines) immediately via
`PreToolUse` and `canUseTool`, while leaving provably read-only inspection commands available.

MCP skill loading and file reads follow each Skill’s server-owned reading permission
through ordinary tool approval. Unconfigured entries ask each time; Full Access skips
prompts, and explicit disablement remains effective. Reading a skill adds no session
activation or additional approval rules for later tools; see [MCP Skills Client](./mcp-skills-client.md).

For open Claude Code Agents, each enabled, user-installed skill contributes its installed
folder to the SDK and to Cherry's workspace-boundary check for file tools. The runtime
points the model to that folder for file operations and script commands. A linked mirror
resolves to the installed folder for Cherry's check; a detached discovery copy stays outside
these working roots because reconciliation replaces it. Enabled built-in skills remain
discoverable without adding working roots. Sealed Agents add no managed skill directories.
The normal permission mode and hard tool denials still apply.

The composer identifies the requesting Agent or subagent. Child requests carry the
spawning tool-call ID in provider metadata; the card uses that identity to show the
matching task name and background status, with a link to the task in Agent sessions.
Shell commands are shown in full in a scrollable, copyable preview. The optional
rejection reason expands on demand. Opening task details or expanding the reason
with Enter never submits an approval decision.

The composer identifies the requesting Agent or subagent. Child requests carry the
spawning tool-call ID in provider metadata; the card uses that identity to show the
matching task name and background status, with a link to the task in Agent sessions.
Shell commands are shown in full in a scrollable, copyable preview. The optional
rejection reason expands on demand. Opening task details or expanding the reason
with Enter never submits an approval decision.

For knowledge base imports, the approval card shows each write destination in
input order. A batch item inherits the request folder unless the item specifies
its own folder. If no folder is specified, the destination is the knowledge base root.

## End-to-end flow

1. **Tool needs approval** — at `execute` time, the wrapper checks
   `tool.needsApproval` and the assistant's auto-approve policy. If
   approval is required, the wrapper writes an `approval-requested` part
   and resolves the tool's promise into a held state (agent-session runtime:
   holds its registered approval; MCP: stream pauses on the approval part).

2. **Stream pauses** — `AiStreamManager` transitions the topic to
   `awaiting-approval`. The `topic.stream.statuses.<topicId>` shared-cache
   entry carries the status; every renderer window reading that key sees
   the pause atomically.

3. **User decides** — the approval card renders from the part. On click,
   `useToolApprovalBridge` (`src/renderer/pages/home/hooks/useToolApprovalBridge.ts`)
   calls `ipcApi.request('ai.tool.respond_approval', ...)` with `approvalId`,
   `approved`, optional `reason` / `updatedInput`, `topicId`, `anchorId`.

4. **Main applies** — the IpcApi handler in `src/main/ipc/handlers/ai.ts`
   delegates to `AiService.respondToolApproval`, which branches on transport
   **before** touching the topic-message DB:
   - **Agent-session registry path**: hands the decision to
     `AgentSessionRuntimeService.respondToolApproval`, which settles any
     persisted interaction card and dispatches the live approval registry
     entry so the existing runtime proceeds. When a live entry handles it, the handler
     **early-returns — no DB read happens** (and `topicId` / `anchorId`
     are not required). When no live entry matches — the connection was torn
     down, or the app restarted — the card is settled with the decision the
     user actually made. Only the first decision recorded on a pending or retired,
     unanswered card returns `{ ok: false, reason: 'undelivered' }`. Already-answered,
     missing, or mismatched cards return `{ ok: false, reason: 'rejected' }` and are
     never replayed. An agent-session topic never reaches the MCP chat-table lookup.
     The renderer sends an undelivered answer as the session's next user message.
     If sending fails or admission is blocked, it hands the answer to that session's
     normal composer, appending to any existing draft so the user can retry.
   - **MCP path** (reached only when no live entry matched; requires
     `topicId` + `anchorId`): reads the anchor message's current `parts`
     from DB, applies the decision, and **writes only when the target
     `approval-requested` part is present on the DB row** — guarding the
     overlay-only case (approval received before the part has persisted).
     When all approvals on the turn are decided it dispatches a synthetic
     `continue-conversation` request through `dispatchStreamRequest`; the
     provider applies the decision when it reads parts.

5. **Awaiting-approval clears** — the moment the continue stream
   broadcasts `pending`, the shared-cache entry flips back. Every window
   sees the approval card disappear in the same tick.

For native Agent root messages, the host retains each resolved approval by tool-call
ID, including its real approval ID. Later native results may omit approval metadata;
the projection reapplies the decision before publishing and persisting, and restores
it from persisted parts after reconnecting. A host refusal remains `output-denied`;
a permitted call can still finish with a genuine execution error.

## Shell command policy

Claude Code checks the effective mode in `system/init` before enabling approvals.
A live switch must confirm the requested mode. While either check is pending,
the guard and permission callback deny tool calls. A mismatch stops the session.
The mandatory guard blocks execution on callback failure. Advisory callbacks
run separately. Skill shell expansions use `PreSkillShellCommand` and the same
guard rules. An expansion that needs approval cannot run inline.

Claude Code, Pi and Pi Durable evaluate the complete shell invocation before execution.
In `auto`, ordinary commands run without a first-use Shell grant. A matching risk rule or
incomplete analysis asks for that invocation only. A saved tool grant cannot bypass these asks.
An applicable `deny` blocks every mode, including Full Access, and exposes no approval action.
The command policy must deny destructive operations for every built-in role. A rule's
scope determines which roles it covers independently of its effect. Children use their
root's mode and protected role.

Runtimes reach the policy only through the `commandPolicy` barrel's `checkCommand`. It takes
the command, its dialect (from the tool name), cwd, built-in role and the root's permission
mode, and returns `deny`, `ask` (only in `auto`) or `allow`, the localized policy reason, card
evidence and a `context` fingerprint. A runtime compares the fingerprint after a grant instead
of re-deriving the policy inputs. The feedback-submission guard shared by Cherry Assistant and Personal Assistant and the
dependency-install guard (`dependencyGuard.ts`) also use
the barrel's `resolveInvocationCommands`, which returns every command and redirection an invocation
runs (wrapped, substituted and nested-shell commands included) and whether any part stayed
unresolved; it makes no policy decision of its own. The Claude Code `shell-plan` guard uses
user-data SQLite guard also use the barrel's `resolveInvocationCommands`, which returns every
command, redirection and heredoc an invocation runs (wrapped, substituted and nested-shell
commands included) and whether any part stayed unresolved; it makes no policy decision of its own. The Claude Code `shell-plan` guard uses
`isReadOnlyCommand` from the same barrel to allow only provably read-only `Bash` and
`PowerShell` invocations in `plan` mode. The parser, semantic adapters, JSON document and the
built-in role's destructive-operation detector are private to the directory; lint rejects
deep imports. Decisions are cached per command, dialect and role, because one call is
checked by a hook, a permission callback and again after approval.

The bundled [`command-policy.json`](../../../../src/main/ai/toolApproval/commandPolicy/command-policy.json)
is validated atomically. Unknown versions, fields, roles, detectors, invalid selectors,
duplicate IDs and missing mandatory denial block shell execution. There is no cloud fetch,
user override or live reload. Command selectors match one executable node: executable choices
are OR, an ordered subcommand path and option groups are AND. `allOf`, `anyOf` and `noneOf`
operate on recognized options, never substrings or other commands' flags.

The parser loads matching Bash and PowerShell WebAssembly grammars from
`feature.agents.command_parser_assets`. The main build emits the runtime and both grammars
under `out/main/assets/command-parsers`; desktop packages include them for offline use.
Each invocation disposes its syntax tree and parser. Syntax becomes executable nodes, literal
and dynamic arguments, control context, pipeline identities, redirections, heredoc data and
source ranges. Literal shell code is parsed in its nested dialect; Node/Python code triggers
an inline-code rule. Git adapters consume option values before matching destructive forms.
Ambiguous path/branch checkout, unsupported forms and parser limits require approval. An
option of unknown arity before a package manager's subcommand requires approval only when a
later word is a subcommand some rule selects. PowerShell script blocks and assignments are
analyzed as the commands they contain; `Invoke-Expression` text is parsed like `eval`, and
.NET method calls stay opaque. `find -exec` and `fd --exec` argv are analyzed as commands, and
an interpreter reading a process substitution (`bash <(curl …)`) requires approval. A parser
asset failure blocks shell execution; an analysis failure on one input requires approval.

Analysis is bounded to 65,536 characters per source, 10,000 nodes, 128 structural levels,
8 nested interpreter levels and 64 nested sources, with a 200 ms parse budget. Valid complete
nodes before an input truncation can still establish a denial. Across all analyzed nodes,
`deny` wins over `ask`, and no constituent command starts before the final decision.

The approval carries the full effective input, cwd, localized reasons and command evidence.
The card names each matched rule by its localized label and shows the matched segment only when
it differs from the full command. A grant permits this invocation only;
mode, role, policy or input changes while waiting invalidate it. With a live background
responder, child approvals remain answerable after the parent finishes. Without a responder,
asks block rather than running or waiting indefinitely. Codemode itself remains automatic;
its nested tools pass the same gate.

This is a usability guard, not operating-system isolation or proof of safety. Unmatched
programs, script files, aliases, Git hooks and ambient configuration can still have arbitrary
side effects. Shell filesystem access is not contained by this policy. SQLite protection,
disabled tools, install and role-specific guards can independently tighten the outcome.

## Shell sandbox

An Agent whose capabilities declare a `sandbox` overlay runs Claude Code Bash in the CLI's
sandbox; today only Cherry Support declares one, and it is empty. Before each such connection is
built, `checkClaudeCodeSandboxAvailability` runs the bundled CLI's `claude sandbox status` with a
throwaway config directory and treats the sandbox as available only for `statusVersion` 3,
`supported` and `enabled` true and a null `unavailableReason`; native Windows is never asked.
On Linux it then runs `bwrap --unshare-user … unshare --user --map-root-user true`, because the
CLI's seccomp helper nests a user namespace that `status` does not try and that Ubuntu's stock
`bwrap-userns-restrict` AppArmor profile forbids (anthropics/claude-code#43454).
On Linux the CLI finds `bwrap` and `socat` through `PATH`, so `trustedSandboxPath` drops empty and
relative entries and entries spelled inside or resolving into the workspace, the Agent data
directory, an overlay's writable paths or the CLI's sandbox temp directories
(`claudeCodeSandboxTempRoots`); the probes run with that `PATH`, and a sandboxed CLI gets the same one. Each probe settles
within 5 seconds, killing its process group on timeout. Any failure, including creating or removing
the throwaway directory or finding no trusted dependency, reports the sandbox unavailable.
`resolveSandbox` merges the overlay into the base policy and returns it with the trusted `PATH`; each
runtime drops the policy when its sandbox is unavailable, so a machine without one (Linux without
bubblewrap or socat, Ubuntu with that profile loaded, native Windows) keeps the per-call
shell approval and the reason is logged. The policy's `readablePaths` are the session's own and the
overlay's writable paths, Cherry's logs, the trusted `PATH` entries, git's global config files and the
overlay's readable paths without relative entries, the home directory or its ancestors; under the home
directory a contained command reads nothing else on either runtime. Each adapter destructures every
policy field and asserts nothing is left, so a new field fails type checking until both translate it.
The Claude Code adapter turns the policy into the SDK `sandbox` option: writes stay in the workspace,
Agent data and temp directories, the network allowlist is strict and empty, reads are denied under the
home directory except the readable paths inside it (`denyRead` and `allowRead`), and sandboxed Bash
runs without a card. Once `mergeRuntimeSettings` has added the provider credentials to the CLI's final
environment, `withSandboxedEnvDenied` unsets every variable in it for sandboxed commands
(`credentials.envVars`), except `PATH` and the names `isSandboxSafeEnvKey` allows, which Pi Durable
uses too; the CLI's own sandbox proxy variables are unaffected, and an approved escape keeps the full
environment.

Before a sandboxed connection submits any input, a new turn or a steer into the running one, the
driver reads the settings the running CLI loaded through `claude.settings()` (the CLI's
`get_settings` control request), so managed tiers only the CLI sees, such as the policy cache in its
own config directory, are covered. Apart from the flag tier through which Cherry sets the sandbox,
`assertSandboxSettingsUnchanged` refuses the input with a localized error when a tier has its own
`sandbox` block, a `policyHelper` or `policyHelpers`, `permissions.additionalDirectories`, or
`WebFetch(domain:…)` / `Edit(…)` allow rules, or when the CLI does not report its settings. A refused
turn fails before submission; a refused steer is rejected as `not-dispatched`, so the host queues it as
the next turn, which checks again.

The connection's verified state reaches the guard table as `sandboxed`. A Bash call with
`dangerouslyDisableSandbox` set asks through `sandbox-escape`, whose reason says the command
leaves the sandbox; Full Access skips that card, and a headless or responder-less turn denies the
escape outside Full Access. Support's `support-bash` asks for shell calls the sandbox does not
cover (PowerShell, escapes, or any call without a sandbox) and for every shell call in plan mode,
and headless or responder-less turns deny every Support shell call in every mode. PowerShell and
other tools, MCP web access included, are outside this boundary.

A network denial alone does not lead every model to the escape. When a sandboxed Bash result
reports `deny network-outbound <host>`, a PostToolUse or PostToolUseFailure hook (the CLI uses the
first for a zero exit code and the second otherwise) appends `sandboxEscapeGuidance`: rerun with
`dangerouslyDisableSandbox` if the user's request needs the host, do not use `allowed_domains` or
other tools, and tell the user if it does not. The CLI rejects `allowed_domains` under the strict
allowlist before any hook runs, so the guidance must arrive with the first denial. A blocked file
read or write reports no violation, only the command's own error such as `Operation not permitted`,
so a sandboxed session's system prompt also ends with `SANDBOX_PROMPT_GUIDANCE`, which states the
network, write and read limits and the escape.

On Pi Durable, `prepareDurableSandbox` gives an Agent with an overlay the MXC sandbox from
`@cherrystudio/sandbox` through `SandboxService`, after probing it with the session's command spec;
anything but `ready`, and native Windows, keeps per-call approval and logs the reason. The wrapped
`bash` tool runs each call without the escape as one MXC instance: `/bin/bash -c` in the workspace,
`network: deny`, writes to the workspace, the Agent data directory, a temporary directory owned by
the connection and the overlay's writable paths, and reads only to the policy's readable paths and
the macOS developer tools that `xcode-select -p` selects (`toMxcGrants`). A path granted both ways
would stay read-only, so writable paths are granted once. The instance gets only the variables of
the session environment that `isSandboxSafeEnvKey` allows (no tokens), the trusted `PATH` and its own temporary
directory; output streams as it arrives, past the tool's retention limit it also spills to a host
temporary file the result names, and the tool timeout and abort stop the instance. The tool description states the limits,
and `dangerouslyDisableSandbox` runs the unwrapped tool on the host after `sandbox-escape` asks.
`readPiApprovalFacts` passes the sandboxed state to the guard table and marks a contained call
`sandboxed`, which `decideApproval` allows outside plan mode unless a rule or the command policy
requires approval.

## Personal Assistant approvals

New global and project coordinators default to `auto`. Existing saved
settings and worker permission modes stay unchanged. The Pi Durable
coordinator can assign, resume and transfer work within the current scope.
A verified `dispatch_work` or `coordinate_project` call needs no separate
confirmation for routing. Main binds the native
call to its request, target, revision, policy and selected files. An
invalid destination or attachment returns a tool error without opening
an approval card. Creating an isolated Git worktree still requires a
separate approval in `auto`. Its preview includes the destination,
instructions and selected files. A batch cannot request a new checkout.
Main verifies each target when its item is admitted, including after an
earlier item in the batch has started. An ordinary session ID identifies a
candidate. Main determines current access from the input and the target.

The coordinator uses Cherry Assistant's built-in tool policies. For a current upload,
`read_file` and `save_attachment` check the live attachment grant. The handle grants
no directory access. In `auto` mode, saving an attachment still requires approval.

For a mounted Cherry tool that requires approval, the coordinator shows the call
and its inputs. Creating an Agent or Assistant or updating another Agent also
requires the standard configuration preview. Approval stays disabled until that
preview succeeds. If Main cannot verify the operation, it blocks the call without
offering a generic approval.

Pi applies the worker's own tool policy. When a tool needs a decision,
the original PA conversation shows the agent, work title and operation.
This also covers foreground subagent calls within the live worker turn.
Work started in a project returns there. Work started globally returns
to the global PA even when a project coordinator assigned the worker.
Neither coordinator has to be running. The ordinary conversation receiving the
work cannot answer the approval request.

The worker remains headless. Main uses the same pending approval ID and
the original tool call for both approval and denial. It verifies the
current turn, delivery, target access and project chain again before accepting
the decision. Stopping the turn, cancelling the work or pausing the project
withdraws affected requests. A second click cannot repeat the action.
Unsupported shell previews and agent configuration changes that require a separate review cannot
be authorized through a generic worker preview.

If a required approval cannot be offered, the action does not run. Main
records `approvalUnavailable` once on the verified work delivery and
projects the reason onto the existing work card. The coordinator may still
complete other steps. A live question or approval takes display priority.
No extra approval, model turn or notification is created. A window that is
temporarily closed can still recover a valid request from the registry.

A Pi worker's root `AskUserQuestion` uses the same live route. Its answer
resumes only that question. It grants no tool permission. Native subagents
and unattended schedules gain no question responder. Closing a question
declines it. Collapsing a card leaves the request pending.

Each pending question or approval appears in the PA conversation at its
registration time. Cards scroll with the conversation as new messages
arrive below them. Each card starts expanded, keeps its own expansion
state and disappears when resolved or withdrawn. New cards leave keyboard
focus where it is. The composer
continues to send messages to the coordinator. Windows re-read live
requests on opening. Pi Durable can register a fresh request after restart.
The usual stream idle timeout still applies. Expired calls stay closed.

The [coordinator cron tool](./agent-session-runtime.md#personal-assistant-managed-plans)
uses the built-in cron approval policy. Main verifies the root, current input
and scope for each action. Only an interactive global coordinator can manage
plans. A project coordinator can only query its own runs. Forked threads
do not receive coordinator plan results. An ordinary conversation keeps
its Agent-scoped cron permissions even when it executes PA work.

An exact replay of previously accepted work reads its receipt without
asking again. Main checks the original sender, input, item, argument
fingerprint and current access before returning it. A changed request
cannot reuse the receipt.

A verified project assignment lets the fixed project root use
`dispatch_work` for its default executor in that workspace. Main verifies
the active input, assignment, project revision and selected file grants at
the point of use. This assignment cannot select a custom executor, ordinary
conversation, separate checkout or different project. Ordinary background
turns, child threads and calls from Code Mode have no such delegation authority.
The project's `reply` tool can return a result only to its verified
direct caller.

The local publication tool `send_to_user` cannot address an external
recipient. It does not satisfy a separate tool's approval requirement.
Coordinators ask their own questions in the conversation.

## Pi Durable headless tool approval

Ordinary scheduled tasks (including Heartbeat) and ordinary validated
cross-session deliveries grant `autoApproveHeadlessTools` for their active
headless turn. Managed Personal Assistant work and its completion receipts
do not acquire that grant. Only a live worker on a user-initiated PA request
can route a tool decision or question to the owning conversation. Scheduled work and its
descendants have no such responder. With the unattended grant, Pi can run native file
tools within their allowed roots without a card. The same applies to mounted
external MCP tools with Auto Approve enabled. Tools in `disabledAutoApproveTools`
require manual approval (`prompt`). Unattended turns block these calls both
directly and through `codemode`, except in Full Access (`bypassPermissions`).
For a scheduled Personal Assistant coordinator, Main authorizes
`dispatch_work` only for a fresh built-in worker. The global coordinator
can use `coordinate_project` for its authorized project. Initialization
and status wakes cannot dispatch. The private review can stage a local
notice after validating the original plan. These checks grant no
additional file or channel permissions.

An external `filesystem` server can write or delete within its own `baseDir` as
checked by `validatePath`. Pi's native roots do not constrain that server. Use
`disabledTools` to prevent the Agent from calling a tool.

The grant stays in memory and expires with the turn. Interactive turns, channels
with inherited or overridden permissions, autonomous runs, Pi Durable runtime-recovered
runs, and stale contexts receive no such grant. A scheduled job retried as a new
turn after restart receives a fresh grant. Shell commands, built-in privileged tools and
cross-session delegation retain their own checks. Plan restrictions, disabled tools,
protected SQLite files and native path checks still apply. Claude Code keeps its
existing SDK and workspace rules.

For ordinary Agent tasks, Pi Durable checks the calling root’s own turn for `cron` mutations. External
channels and other headless turns without the grant can use `cron list`
but cannot create, update, pause, resume, or remove scheduled tasks through `cron`. This applies
even when the channel uses Full Access.

## Persistent decisions

MCP tool auto-approve opt-outs (`disabledAutoApproveTools`) apply **only for MCP tools**.
Users toggle them in MCP Settings
(`src/renderer/pages/extensions/mcp/McpSettings.tsx`), which persists the server's
`disabledAutoApproveTools` list, while chat message leaves read that setting through
`useMessageLeafCapabilities`
(`src/renderer/components/chat/messages/hooks/useMessageLeafCapabilities.ts`) so
subsequent calls skip the approval card when auto-approved (and in Agent sessions when
the session's permission mode allows automatic execution). There is no generic
per-tool default for non-MCP agent-runtime tools.

For what a single approval authorizes, see [External MCP per-call approval guarantees](#external-mcp-per-call-approval-guarantees).

## Computer Use application consent

Computer Use is enabled by default; a previously saved disabled setting is preserved.
Ordinary mode requires consent for the resolved native application before launch,
control, content reads or input. The composer offers **Always** (persist this stable
application identity), **Approve for session** (this conversation controller, across
turns and REPL resets), and **Reject** (this request only). Session grants expire when
the conversation controller closes or Cherry Studio exits. Computer Use settings list
saved identities and allow revocation; existing handles recheck permission too.

`bypassPermissions` skips application prompts without saving grants. Operating-system
permissions, explicit Computer Use disablement, user stops and exclusive ownership
still apply. A second application in a REPL cell needs its own consent. Discovery and
identity resolution precede consent, but do not authorize content access.

These in-flight host requests use `ToolApprovalRegistry` with `application` presentation.
The requesting window reads `computer_use.get_approvals`, refreshes on
`computer_use.approvals_changed`, and answers `computer_use.respond_approval` with an
explicit scope. Generic `ai.tool.respond_approval` cannot approve an application request.
The requests are transient and are removed on cancellation; they are not persisted
as tool-result history or resumed through a synthetic conversation continuation.
Human approval time is excluded from the REPL execution deadline.

## External MCP per-call approval guarantees

These guarantees describe external MCP per-call approval in the Claude Code
agent runtime; other runtimes' approval paths are not covered here.

### Approved arguments

The executed arguments are the ones the approval decision received. The dialog
has no argument editor: approve sends `{ match, approved: true }`; deny sends
`{ match, approved: false, reason }`. Neither sets `updatedInput`
(`src/renderer/components/composer/variants/PermissionRequestComposer.tsx:225`).
The IPC route schema still permits `updatedInput`
(`src/shared/ipc/schemas/ai.ts:332`).

Main stores `originalInput: input` and resolves the decision against that input
(`src/main/ai/runtime/claudeCode/settingsBuilder.ts:611`). Because this dialog
does not set `updatedInput`, the decision adapter returns `originalInput`
unchanged as the SDK's execution input
(`src/main/ai/runtime/claudeCode/ToolApprovalRegistry.ts:16`).

Pi file-tool cards preserve native `path`, `oldText` and `newText` fields or
map them cleanly through canonical/fallback projection in
`src/renderer/components/chat/messages/tools/model/projectToolCall.ts`. This presentation
mapping preserves the original message and execution input; it does not rewrite the
approved operation. Native Pi `edits` arrays use the shared MultiEdit card and map
each hunk's `oldText` / `newText` independently, preserving all edit hunks.

The rendered card is not byte-bound to that object: the stream approval chunk
carries only IDs, the card uses earlier streamed tool input, and a configured
`PreToolUse` hook may rewrite input before approval
(`src/main/ai/agentSession/AgentSessionRuntimeService.ts:2582`,
`src/main/ai/runtime/claudeCode/ClaudeCodeRuntimeDriver.ts`,
`src/renderer/components/chat/messages/tools/model/projectToolCall.ts`,
`src/main/ai/runtime/claudeCode/settingsBuilder.ts:335`). The pinned
`@anthropic-ai/claude-agent-sdk` permits this through
`PreToolUseHookSpecificOutput.updatedInput`. The renderer also
cannot distinguish every JSON value type: the string `"false"` and boolean
`false` render identically
(`src/renderer/components/chat/messages/tools/shared/ArgsTable.tsx:10`).

The bridge forwards `request.params.arguments` directly
(`src/main/ai/mcp/createMcpBridgeServer.ts:256`). The normalisation step parses
string arguments as JSON, with an empty or whitespace-only string becoming `{}`;
objects pass through untouched (`src/main/ai/mcp/McpRuntimeService.ts:716`).
The connection sends `{ name, arguments: args ?? {} }`
(`src/main/ai/mcp/connections/ClientMcpConnection.ts:327`). This is an argument
value guarantee, not a promise of byte-identical JSON serialization.

### Execution and failures

At Cherry's runtime layer, MCP tool errors and timeouts do not trigger
automatic re-execution. An `isError: true` result is returned directly; thrown
errors are logged and rethrown (`src/main/ai/mcp/McpRuntimeService.ts:757`) through the bridge
(`src/main/ai/mcp/createMcpBridgeServer.ts:262`), reaching the model as a tool
error once the client has finished its internal handling.

The pinned `@modelcontextprotocol/client` 2.3.0 (`package.json:262`) can make
repeated `tools/call` requests inside the same approval through `Client#callTool`.
With the client's header mirroring active (`modern` protocol era outside a
browser), a `-32020 HeaderMismatch` triggers a one-shot retry: evict and refresh
`tools/list`, then issue `tools/call` again with the same params. Cherry
passes no `toolDefinition`, so that retry path is enabled
(`src/main/ai/mcp/connections/ClientMcpConnection.ts:327`); the first error is
not necessarily what the model sees.

The client also enables `input_required` auto-fulfilment with a ten-round cap
(`src/main/ai/mcp/connections/ClientMcpConnection.ts:95`). Its SDK-level
`input_required` continuation repeats the same `tools/call` method with the
original params plus `inputResponses` and/or `requestState` as supplied by the
continuation. A server
handler can therefore be entered again inside one approved call. Neither this
continuation nor the header-mismatch retry re-enters the approval check; an
absolute "never retried automatically" is not a property of the implementation.

The connected request and its continuations have a default 60,000 ms budget;
a server's `timeout` overrides it in seconds only when truthy
(`src/main/ai/mcp/mcpRequestOptions.ts:18`). The schema accepts `timeout: 0`
(`src/shared/data/types/mcpServer.ts:72`), but zero falls back to 60,000 ms
rather than disabling the timer. `longRunning` resets the request
timer on progress with a ten-minute total cap
(`src/main/ai/mcp/mcpRequestOptions.ts:18`), enforced by the connection's abort
signal (`src/main/ai/mcp/connections/ClientMcpConnection.ts:267`). Connection
establishment happens before that budget starts and is governed separately,
with a 180,000 ms floor (`src/main/ai/mcp/McpRuntimeService.ts:736`,
`src/main/ai/mcp/McpRuntimeService.ts:123`, `src/main/ai/mcp/McpRuntimeService.ts:378`).
The connection retry gate records `retryAt` and limits subsequent connection
attempts; it does not itself reconnect or re-execute the failed call
(`src/main/ai/mcp/McpRuntimeService.ts:457`, `src/main/ai/mcp/McpRuntimeService.ts:517`).

Each new model tool call that reaches the per-call decision branch of
`canUseTool` gets a fresh `approvalId`
(`src/main/ai/runtime/claudeCode/settingsBuilder.ts:513`, `src/main/ai/runtime/claudeCode/settingsBuilder.ts:599`).
Dispatch consumes that approval entry once, without memoising by tool name or
arguments (`src/main/ai/toolApproval/ToolApprovalRegistry.ts:88`). Pi Durable
likewise gives every approval registration a fresh ID
(`src/main/ai/runtime/piDurable/piBehaviorHost.ts`), because a native call reference
repeats across Durable stores, including a new store in the same session. SDK permission
suggestions (`permission_suggestions` / `permissionSuggestions`) are unused.
The MCP portion of the pre-approved tool list contains built-in tool policies
only; user-defined MCP tools are excluded (`src/main/ai/runtime/claudeCode/settingsBuilder.ts:507`,
`src/main/ai/runtime/claudeCode/settingsBuilder.ts:715`, `src/main/ai/toolApproval/builtinToolPolicy.ts:40`).
The complete `allowedTools` list also includes `TaskCreate`, `TaskGet`,
`TaskUpdate`, and `TaskList`, filtered by `disallowedTools`
(`src/main/ai/runtime/claudeCode/settingsBuilder.ts:288`,
`src/main/ai/runtime/claudeCode/settingsBuilder.ts:356`).

### Boundaries

| Condition | Current behavior |
|---|---|
| `disabledAutoApproveTools` | Source policy forces listed tools to `approval: 'prompt'` before mode defaults, including `bypassPermissions` (`src/shared/ai/tools/mcpSourcePolicy.ts:35`, `src/main/ai/tools/adapters/claudeCode/agentTools.ts:76`, `src/shared/ai/claudecode/toolRules.ts:62`). That resolver result is not by itself a dialog: the callback must be reached and the background auto-allow must not apply; source-forced prompt alone does not set `requiresUserResponse` (`src/main/ai/runtime/claudeCode/settingsBuilder.ts:549`, `src/main/ai/runtime/claudeCode/settingsBuilder.ts:571`, `src/main/ai/runtime/claudeCode/settingsBuilder.ts:577`). |
| `bypassPermissions` (Full Access) | Auto-approves unless source policy takes precedence in the resolver (`src/shared/ai/claudecode/toolRules.ts:76`). The SDK skips the callback on auto-approved paths, so the resolver alone does not guarantee per-call confirmation (`src/main/ai/runtime/claudeCode/hooks.ts:87`). |
| `acceptEdits` | Auto-approves the built-in edit-tool set, not arbitrary external MCP tools (`src/shared/ai/claudecode/toolRules.ts:26`, `src/shared/ai/claudecode/toolRules.ts:80`). The SDK approves edits inside its working directories before the callback, so an edit callback that arrives in `acceptEdits` is an SDK escalation (outside those directories, or a sensitive file such as `.git/config`) and stays on the approval path; an out-of-workspace edit also holds through the `workspace-escape` guard (`src/main/ai/runtime/claudeCode/settingsBuilder.ts:607`, `src/main/ai/runtime/claudeCode/settingsBuilder.ts:807`). Bash stays on `prompt`: the SDK auto-approves its own path-checked filesystem commands before the callback, so a Bash call that reaches `canUseTool` is one the SDK escalated. |
| No interactive responder | A call requiring a user response is denied when no responder is available; a missing approval emitter also denies. Ordinary background requests can auto-allow before these guards (`src/main/ai/runtime/claudeCode/settingsBuilder.ts:577`, `src/main/ai/runtime/claudeCode/settingsBuilder.ts:585`, `src/main/ai/runtime/claudeCode/settingsBuilder.ts:602`). |
| `disabledTools` | Tools are omitted from exposure, and runtime calls are rejected; this is not an approval decision (`src/main/ai/tools/adapters/claudeCode/agentTools.ts:77`, `src/main/ai/mcp/McpRuntimeService.ts:728`). |
| Explicit `updatedInput` from another caller | The decision adapter accepts replacement input; argument fidelity above describes this dialog, not every possible approval sender (`src/main/ai/runtime/claudeCode/ToolApprovalRegistry.ts:16`). |
| OAuth authentication challenge | The URL transport can resend a request rejected before acceptance after credentials are reloaded or authorization completes, within the same approval (`src/main/ai/mcp/connections/ExternalMcpConnection.ts:260`). |

## Shared built-in tool guards

Claude Code and Pi Durable share the implementations for dependency-install checks
and protection against writes to user SQLite data. Each runtime supplies its own
invocation context to these checks; the rules run in-process, not as user shell hooks.

| Check | Shared implementation | Claude Code adapter | Pi Durable adapter |
|---|---|---|---|
| Shared or global dependency installs and managed dependency changes | `toolApproval/dependencyGuard.ts` | `runtime/claudeCode/guardRules.ts` | `runtime/piDurable/piApprovalFacts.ts` |
| User SQLite writes | `toolApproval/userDataSqliteGuard.ts` | `runtime/claudeCode/guardRules.ts` | `runtime/piDurable/piApprovalFacts.ts` |

## Why this design

- **No renderer writes** — the renderer cannot PATCH approval state. If
  it did, it would race Main's authoritative re-read and cause the
  approval card to reappear on every click.
- **Cross-window consistency** — the shared-cache `awaiting-approval`
  status is the single source of truth for "this topic is paused".
- **Overlay/persist gap** — the renderer sometimes sees the
  `approval-requested` part via overlay before it lands in the DB row.
  Writing unconditionally would clobber the (concurrent) Main-side
  persistence; the conditional write + continue-dispatch covers that case.

## Where to read more

- IpcApi route: `src/main/ipc/handlers/ai.ts` (`ai.tool.respond_approval`)
- Main decision owner: `src/main/ai/AiService.ts` (`respondToolApproval`)
- Renderer bridge: `src/renderer/pages/home/hooks/useToolApprovalBridge.ts`
- Persistent decisions: `src/renderer/pages/extensions/mcp/McpSettings.tsx` & `src/renderer/components/chat/messages/hooks/useMessageLeafCapabilities.ts`
- Status broadcast: [Stream Manager](./stream-manager.md)
