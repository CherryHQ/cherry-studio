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
  - src/main/ai/toolApproval/toolDecision.ts
  - src/main/ai/toolApproval/nativeDecision.ts
  - src/main/ai/toolApproval/nativeInspection.ts
  - src/main/ai/toolApproval/pathContainment.ts
  - src/main/ai/toolApproval/mcpAccess.ts
  - src/main/ai/mcp/hostedMount.ts
  - src/main/ai/toolApproval/mcpApproval.ts
  - src/main/ai/toolApproval/claudeGate.ts
  - src/main/ai/toolApproval/chatGate.ts
  - src/main/services/plugins/builtinPluginCatalog.ts
  - src/main/data/services/PluginService.ts
  - src/main/services/plugins/builtinPluginAccess.ts
  - src/main/services/plugins/builtinPluginState.ts
  - src/main/data/services/McpToolService.ts
  - src/main/ai/toolApproval/commandPolicy/index.ts
  - src/main/ai/toolApproval/commandPolicy/checkCommand.ts
  - src/main/ai/toolApproval/commandPolicy/policyEvaluator.ts
  - src/main/ai/toolApproval/commandPolicy/readOnlyCommand.ts
  - src/main/ai/toolApproval/commandPolicy/commandParser.ts
  - src/main/ai/toolApproval/commandPolicy/commandSemantics.ts
  - src/main/ai/toolApproval/commandPolicy/policySchema.ts
  - src/main/ai/toolApproval/commandPolicy/command-policy.json
  - src/main/ai/toolApproval/commandPolicy/builtinDestructiveDetector.ts
  - src/main/ai/toolApproval/commandPolicy/outsideWorkspaceMove.ts
  - src/main/ai/toolApproval/commandPolicy/outsideWorkspaceOverwrite.ts
  - src/main/ai/toolApproval/commandPolicy/overwriteTargets.ts
  - src/main/ai/toolApproval/commandPolicy/fileTasks.ts
  - src/main/ai/messages/shownFileTasksPlan.ts
  - src/main/ai/toolApproval/piToolGate.ts
  - src/main/ai/toolApproval/contentRule.ts
  - src/main/ai/runtime/piDurable/durableMcp.ts
  - packages/agent-runtime-pi-durable/src/behavior/harness.ts
  - packages/agent-runtime-pi-durable/src/behavior/orchestration/gate.ts
  - src/main/services/plugins/builtinAgentPlugins.ts
  - src/main/ai/toolApproval/toolGuards.ts
  - src/main/ai/agents/builtin/builtinAgentCapabilities.ts
  - src/main/ai/agents/builtin/builtinAgentGuardRules.ts
  - src/main/data/services/AgentChannelService.ts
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
Shell commands are shown in full in a scrollable, copyable preview. Write approvals
include the proposed contents even when the completed tool row has no reliable diff.
Questions and approvals appear above the composer. The normal draft stays mounted
and its tools are disabled until the decision is complete. When no text input is
available, the card contains its own actions and hides the composer toolbar.
Collapsing the details leaves those actions available.
Provider-defined choices keep their option IDs. An adapter can also declare `acceptsDenialReason` when it
can send feedback with a temporary denial. Local Claude Code returns that text in
the `canUseTool` denial message. Requests limited to option IDs omit the editor unless
the adapter declares `denialDelivery`.

Antigravity (AGY) offers feedback on primary interactive sessions that support
additional prompts and provide a one-time rejection. The desktop waits for the
original turn to finish before sending feedback in the same session. AGY can
reject a new prompt while processing a permission response. Older sessions
without this capability keep the button-only layout.

For Codex commands and file changes, the desktop sends typed feedback as a user
message after the denial is accepted. A native `decline` steers the current turn.
When only `cancel` is offered as a temporary refusal, the button reads Deny and
the next message waits for the original turn to end. If both options are available,
Cancel remains separate and interrupts without sending feedback. A failed send
or an unconfirmed cancellation returns the instruction to the draft.

Enter in the editor submits a non-empty denial reason. When keyboard shortcuts
are available, Enter approves an empty field and Escape denies the request.
The editor ignores these shortcuts during IME composition. Explicit allow actions
remain available and omit any draft denial reason.

For knowledge base imports, the approval card shows each write destination in
input order. A batch item inherits the request folder unless the item specifies
its own folder. If no folder is specified, the card shows the target knowledge
base name with a root label or a generic root label if it cannot resolve the name.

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
In `auto`, ordinary commands run without a first-use Shell grant. A home path alone does
not trigger approval when the entire invocation, including redirects, is read-only.
A matching risk rule or
incomplete analysis asks for that invocation only. A saved tool grant cannot bypass these asks.
An applicable `deny` blocks every mode, including Full Access, and exposes no approval action.
The built-in Assistant, Support and Doctor retain their destructive-operation denial; role
scope is independent of a rule's effect. Children use their root's mode and protected role.

Runtimes reach the policy only through the `commandPolicy` barrel's `checkCommand`. It takes
the command, its dialect (from the tool name), cwd, built-in role and the root's permission
mode, and returns `deny`, `ask` (only in `auto`) or `allow`, the localized policy reason, card
evidence and a `context` fingerprint. A runtime compares the fingerprint after a grant instead
of re-deriving the policy inputs. The built-in Assistant's feedback-submission guard and the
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
deep imports. Decisions are cached per command, dialect, role and directories, because one call
is checked by a hook, a permission callback and again after approval. A decision about a move,
an overwrite or the `cherry-file-tasks` script depends on the file system and is never cached.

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

The `outside-workspace-move` rule asks before a command moves, renames or trashes anything outside
the Agent's workspace. It judges where a path leads, not how it is written: `~`, variables,
relative segments, preceding directory changes, globs and symlinks are resolved against the file
system, for the source and the destination. Whatever cannot be resolved without running the
command counts as outside. The rule covers `mv`, `git mv`, `rename`, the trash commands,
`rsync --remove-source-files`, `robocopy /mov`, `Move-Item` and `Rename-Item`, in every Agent that
uses this policy. Moves that stay inside the workspace and commands that only read are unaffected.
Relative paths start from the directory the runtime reports for the shell, which can differ from
the workspace root. The [decision note](../../../../.agents/notes/implemented/bug-fix/2026-12-29-outside-workspace-move-approval.md)
records the trade-offs.

The `outside-workspace-overwrite` rule asks before a command replaces the content of a file that
already exists outside the workspace. It follows the shell and its paths with the same functions as
the move rule and then looks at the real target. New files stay automatic. A directory target counts
with the names the command puts there; when those names are unknown, any existing entry asks. The rule
covers output redirections, `cp`, `install`, `rsync`, `ditto`, `scp`, `tee`, `sed -i`, `ln -f`, `curl`,
`wget`, archive tools, `gzip -f` and its relatives, and the PowerShell cmdlets that write files. `dd`,
`truncate` and `cp -f` ask through their own rules, wherever the file is. Forms that keep the existing
content, such as `>>`, `tee -a` and `cp -n`, stay automatic.

Two locations are exempt, by real path: the system temporary directory and the Agent's own data
directory. Cherry Studio's own files are not, even when they lie in the temporary directory: its
working files there (except the sandbox's per-session temporary directories), the profile and
`~/.cherrystudio`. Native write and edit tools do not use this rule; outside the workspace and the
Agent's data directory they already ask for new files too. The
[decision note](../../../../.agents/notes/implemented/bug-fix/2026-12-29-outside-workspace-overwrite-approval.md)
records the trade-offs.

The `file-tasks` rule covers the script of the Assistant's `cherry-file-tasks` skill, because the text of
such a call does not show that it moves files. In `auto`, `scan`, `plan`, `status` and `sheet` run
without a card, and every `apply`, `undo` and unrecognized call asks. Recognition only withholds this
rule's own question, so `default` still asks for each command and Full Access still asks for none. A
recognized call is one direct command with only literal words: the Bun that ships with Cherry Studio, found
first on the command's `PATH`; the installed script with unchanged contents; and no `bunfig.toml` in the
working directory. The Pi Durable runtime passes these facts as `fileTasks` and puts the shipped Bun first
on the `PATH` of every command that names the script. A Bun installed in the dependency settings is a mise
shim, which would first run what a `mise.toml` in the working directory names. Cherry Assistant on Claude
Code does not pass them and an open terminal can have its own shell state, so there each call asks.
Reading the script file does not ask.

The `file-tasks-unseen-plan` rule denies, in every permission mode, an `apply` of any plan but the newest
one that the user saw before their latest message, or of a plan edited since. Main looks the plan up in
the stored conversation, so the rule holds after a restart. A plan counts as seen once the run that saved
it has finished with a reply; a run that failed, was stopped or is still going does not count. The plan's
ID is read only from the output of a recognized `plan` call, so other tools and commands that print the
same line do not count. Messages
from other sessions and background work are not the user's, and scheduled runs have no plan that anyone
saw.

The rule covers only this skill's `apply`, and only for Cherry Assistant. Other agents, including
ordinary Claude Code sessions, are not checked. The call is found among the parsed words of each command,
so a commit message or a note that quotes it is left alone. So is another skill's script of the same
name, unless it is given a plan of this skill. Within that scope the rule also covers calls that are not
recognized, commands typed into an open terminal and sessions that pass no `fileTasks`. Where the words
cannot be read, such as inline Python, `xargs` or text piped to a shell, a text that names the script,
`apply` and an unseen plan is denied. `undo` is not restricted. The reason tells the model to show the
current plan and end its reply.

A command names its plan by the digest of the stored plan, and both Main and the script check it. For
`apply` and `undo`, Main reads that plan and adds a `summary` to the approval details: the action, the
number of files, the folder, and the old and new place of each file, never text from the model. It covers
only the files that this run still has to move. Main works them out from the script's record and, after a
run that was cut off, from the files themselves, by the same rules as the script. The card
shows the sentence first and keeps the files behind **View files** and the command behind **View
command**. Spaces, line breaks and invisible characters that a page would hide in a file name are marked
the same way as in the plan that the script writes for the reply. The summary is part of the `context`
fingerprint, so a plan or a set of files that changes while the card is open invalidates the grant. Without a readable plan the card shows the command as before. `summary` is
optional and not specific to this skill.

This is a usability guard, not operating-system isolation or proof of safety. Unmatched
programs, script files, aliases, Git hooks and ambient configuration can still have arbitrary
side effects, including moving or overwriting files. Shell filesystem access is not contained by this policy. SQLite protection,
disabled tools, install and role-specific guards can independently tighten the outcome.

## File contents during the new-user guide

The new-user guide tells the user that file contents are not sent to the model and that the Assistant asks
before it looks at one. `contentRule.ts` keeps that promise in the Pi tool gate. It is on for one
conversation from the moment the user picks the tidy or rename task until that task is over: the last round
was applied or had nothing to change after an applied one, an invoice sheet was delivered, the user left the
task, or the conversation was deleted or handed to another Agent. An error, a stop, a refused card, a
rewritten request and a restart leave it on. The state is the `newUserGuide:progress` record, read for every call. A record that cannot be read counts as on.

While it is on, every call asks unless it is on a fixed list:

- tools whose result holds no file contents, such as the to-do list, a question to the user and starting a
  subagent. The calls that a subagent or code mode makes pass the gate one by one. `vcc_recall` is not one of
  them, because it can return what an earlier allowed call read;
- one recognized call of the `cherry-file-tasks` script;
- `write` for the plan that the script asks for, if this conversation wrote that file or it does not exist
  yet. A file anywhere else could change what a later call of the script runs, and a request of another
  conversation can hold contents, such as the rows of invoices;
- `read`, `read_file` and `to_markdown` for a file that the user attached to their own message, and `read` for
  its converted text, for the files of the skill, and for the requests that this conversation wrote and the
  plans, records and lists that its own results of the script name. An attached folder does not count for the
  files in it. Files in the working directory are attached by their place, so they ask again once a call ran
  that may have moved files. The check takes a path as it is written, like the tools do.

Any command can print a text that looks like a result of the script. The gate therefore reports each call
that it lets run and that names the script through `onFileTasksCall`. The progress record keeps the IDs of the
recognized ones, and only their results open a list, end the task or change the choices of the guide, also
after a restart. The rule also lasts until background subagents of the run are done.

An unknown tool asks. The question sets `alwaysAsk`, so it also shows in Full Access and for MCP tools set to
Auto Approve, and it is never remembered. Without anyone to answer, the call is blocked. When another rule
also warns about the call, one card shows both. `details.summary` carries the sentence that says what
allowing means.

No tool call brings in the project instructions, workspace skills and plugin context of the working
directory, so the prompt leaves them out while the rule is on. `withoutWorkspaceText` is part of the
connection signature, so the next turn after the task has them again.

An allowed call can read more than its card names, and code of an installed plugin runs outside the rule.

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
Main checks containment against the connection's sandbox and runs the tool guards.
Outside Plan mode, a contained command runs automatically unless a guard or command policy
requires consent.

## Live tool access

Main evaluates managed MCP access in `toolApproval/toolDecision.ts`. Claude Code
checks it in both the pre-use hook and the permission callback. Pi Durable
supplies the original call and current plan through `Approvals.authorize`.
Chat maps the decision to AI SDK approval and checks access at execution.
A missing or inactive server invalidates a bound handle. A remote Skill uses
its server ID and Skill URI, independently of the wrapper tool's default.

Built-in and external MCP tools follow the same [approval contract](#mcp-approval-contract).
In ordinary interactive calls, Auto Approve skips the Cherry approval card
in Chat, Default, Accept Edits and Auto. Claude can still require a prompt
through an explicit SDK rule. Plan blocks external tools whose read-only
status is unknown.

Pi checks the scope of a headless task before resolving an external tool.
In Default and Accept Edits the task needs a headless grant, even with Auto
Approve on. Claude Channel turns retain their own admission checks. A background child can still request consent by standalone
message after the foreground stream ends. With no turn and no responder,
a stale grant cannot authorize a call.

### Pi Durable call lifecycle

1. The Harness passes the thread, task key, parent call ID, input, abort signal,
   plan reader and answer memo to Main. `piBehaviorHost.ts` installs the interaction
   ports. `durableDesktop.ts` supplies the session and the discovered MCP identities.
2. `toolApproval/piToolGate.ts` resolves the mounted target and reads live access.
   Native calls use file roots, terminal control, sandbox containment, command
   policy and resource guards. These checks can block a call even in Full Access.
3. Main reuses the decision while its inputs match. It reads current restrictions
   on mode review, after consent and at the MCP handoff. A review that still asks
   keeps the same card. `ToolApprovalRegistry` correlates and settles responses.
   Disabling the source while the card is open invalidates that call even if the
   user enables it again before replying.
4. The answer memo binds consent to the session, context, thread, task, parent,
   target, mode, command context and input. Replay through the gate checks the
   binding and current restrictions. An old grant without a binding requires a new call.
5. Durable commits intent after the hook. Before either MCP transport sends,
   `durableMcp.ts` consumes the matching one-use check and forwards the checked input.
   A different registration, changed arguments, cancellation or missing check stops
   dispatch. If Durable resumes an interrupted read directly at execution after a
   restart, the in-memory check is gone and the caller must retry through the gate.
   The SDK owns execution of native tools after the hook.

### Module boundaries

Only Main's approval modules import the access resolver and decision function.
`toolExposure` projects the same decision under default interactive conditions
for Claude SDK discovery and Chat registration. A tool list grants no permission
to dispatch. The live decision uses the actual mode and interaction state.

The repository's Oxlint rules restrict the named imports of each gate, including
the Chat continuation binder, and reject direct policy re-exports. Runtime
adapters can read connected metadata and coordinate existing tasks. The permission
check at the last host-controlled handoff still matters for SDK callbacks,
changed settings and resumed calls. TypeScript and lint alone cannot establish
that an external client dispatched the exact arguments or executed only once.

### Claude Code, Chat and local MCP calls

| Entry | Who decides and waits | Final check |
|---|---|---|
| Claude Code | `claudeGate.ts` connects the SDK hook and permission callback to the same source resolution and decision. Concurrent callbacks with the same ID, caller, input and ask rule share one pending reply. | `mcpApproval.ts` checks the live source, mode, input and cancellation after consent. Each mounted MCP server checks and consumes the matching per-call grant through `request.params._meta['claudecode/toolUseId']` (server, tool, arguments and live policy recheck) before any `tools/call` handler runs. |
| AI SDK Chat | `chatGate.ts` projects the tool settings into SDK registration and binds built-in tool execution directly. Main binds the final assistant message's answered calls to the continuation context, skipping spent approval IDs. | A manual call must match the approved SDK request and response, including the approval ID, call ID, tool and input. Execution consumes the answer once and records the approval ID in an in-process spent set (bounded to the 10,000 most recent IDs) so re-binding an unfinalized message cannot re-execute it within the same process; across restarts, normal terminal persistence transitions the tool part from approval-responded to output-available or output-error (a mid-execution crash before terminal persistence is outside this single-use bound). Unlike agent-session approvals (which latch mid-wait revocations through `watchMcpRevocation`), Chat approvals resume through stateless persisted continuations and check live server/tool availability at continuation execution time—disabling and re-enabling a source before the user answers does not permanently revoke the pending card. Script calls cannot manufacture a response. |
| Local Session MCP Gateway (`cherry_studio`) | ACP, Local Claude, Codex and Cursor route enabled built-in domains, automation and external MCP through one leased HTTP endpoint with the live session mode; non-headless ACP sessions also mount `RedactionProvider` (omitted on Local Claude, Codex and Cursor), and non-Claude runtimes (or Claude fallback when native `--plugin-dir` mounting is unused) mount `SkillsProvider` while Claude normally mounts attached skills via its native `--plugin-dir` plugin strategy. Calls go through the shared `mcpApproval.ts` decision and pending-reply checks. | The gateway checks the lease, credential scope, live turn, Agent, `disabledTools`, browser switch/read-only constraints, and (on ACP) redaction policy again before dispatch. Ending the turn or closing the lease cancels pending requests. |

A local MCP approval message records the user's decision. On approval it
shows a settled decision even if the client reports execution in a separate
message. The decision alone does not establish that the operation succeeded.

`ToolApprovalRegistry` correlates pending answers and cancellation. The session
runtime presents stream requests and persists separate message requests. Chat
resumes through its own persisted AI SDK messages. Application consent, protocol
permissions and interactive questions retain their own lifetimes.

`McpRuntimeService` rechecks active server identity, enabled state and a change
from automatic to manual before direct, task and forwarded tool dispatch.
Chat resource reads check scope after catalog lookup and again at connection
handoff. Remote Skill reads retain the server and Skill URI across manifest
and file requests. User previews and app launches keep their own authorization.

API Gateway's HTTP bridge uses its own external authorization instead of the
Claude session gate. The Claude per-call grant binds and consumes a single
`tools/call` invocation matching the approved `claudecode/toolUseId`, server,
tool and arguments; client-side MCP retries (for example header mismatch or
`input_required` continuations) still run inside that single approved call.

## Pi Durable headless tool approval

Unattended interaction state carries four orthogonal facts:

- `currentTurn` (`'interactive' | 'headless' | 'none'`) — whether an active turn exists and whether a non-desktop trigger started it;
- `userResponse` (`'stream' | 'message' | 'unavailable'`) — whether a live responder can answer an approval card;
- `autoApproveHeadlessTools` — scoped write/schedule/external-MCP grant held only by active scheduled tasks (including Heartbeat) and validated cross-session deliveries (never expands reads outside working roots);
- `readonlyEventTurn` — strict read-only inspection and notification allowlist for `readonly_notify` MCP event turns (blocks `delegation_cancel` and task cancellations).

In Pi Durable Auto, native `read` can access files outside the working roots (including
unattended turns), while write boundaries, Plan mode, explicit holds, disabled tools,
and protected SQLite checks still apply. Built-in `generate_image` defaults to
auto-approve in `builtin.image-generation` uniformly across runtimes (overridable to
manual approval in plugin or MCP settings) and can incur provider charges without
confirmation. Active headless turns can call `agent_list`, `session_deliveries`, and
(outside `readonlyEventTurn`) `delegation_cancel`, while cross-session discovery,
reads, renames, and new delegations stay marked `interactiveOnlyTools`.

Native `read` also allows exact attachment files from the current user turn while
that turn is active; the allowance expires with the turn and does not widen writes or
unrelated outside reads.

Scheduled tasks (including Heartbeat) and validated cross-session deliveries grant
`autoApproveHeadlessTools` for their active headless turn. Pi can run native file
edits within their allowed roots without a card (outside reads still require Auto or
interactive approval, other than current-turn attachments). MCP tools use the same
consent decision on authorized turns regardless of source. Tools with `autoApprove: false`
require manual approval (`prompt`). Unattended turns block these calls both
directly and through `codemode`, except in Full Access (`bypassPermissions`).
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

Pi Durable checks the calling root's own turn for `cron` mutations. External
channels and other headless turns without the grant can use `cron list`
but cannot create, update, pause, resume, or remove scheduled tasks through `cron`. This applies
even when the channel uses Full Access.

## Persistent decisions

Plugins update individual components and tools through `plugin.access.patch`
(IpcApi), and MCP Settings updates external server tools through
`PATCH /mcp-servers/:id/tool-access` (DataApi). For built-in plugins, Main merges the
endpoint’s `promptTools` with SQLite overrides before selecting tools.
For each switch the explicit user choice wins, followed by the current preset.
Both switches default to on when neither supplies a value. Preset installation
and general server edits leave the tool choices untouched.

An explicit boolean survives a preset change even when it matched the old
default. Import and export preserve that distinction. Reset sends `null` for
one field and displays its effective value. Disabling the tool preserves its
Auto Approve choice. The row disappears when both fields are empty.
Agent data scope and unattended authorization are checked separately.

`McpToolService` resolves the defaults and user choices in `mcp_tool` by
server ID and tool name. For external tools, discovery, direct calls and
forwarded calls honor the
same saved IDs, legacy aliases and server wildcards. Bundled tools recheck plugin,
server and tool availability before execution. Browser control applies to the
automation surface. An external tool named `mcp__browser__click` follows its own
server settings.

### MCP approval contract

[Official plugin tools](../plugin/README.md#mount-a-plugins-mcp-tools) require a mount on the calling Agent. Main rechecks the registration, mount, session, tool name, arguments and switches after approval and before dispatch. Only a request for roots needs a worktree. Skill reads and event watches retain the selected server’s identity across their own approval prompts. Removing and reselecting a server invalidates outstanding approvals. A plugin's own read-only annotation cannot grant automatic approval.

Pi and [Claude Code subagents](https://code.claude.com/docs/en/sub-agents#available-tools) inherit their Agent's mounts and tool restrictions by default, just as they do for other MCP servers. Each call needs its own approval decision. In Claude Code, `PreToolUse` covers automatic approvals and `canUseTool` handles requests that need confirmation. The bridge consumes a matching, single-use grant before dispatch.

The host resolves the mounted tool by its original identity in
`toolApproval/mcpAccess.ts`. Main passes the resulting facts to `authorizeTool` in
`toolApproval/toolDecision.ts`. The decision has no tool name or source input.
Once the session permits the call, an enabled tool follows this table.

| Effective choice | Default, Accept Edits and Smart Approval | Full Access |
|---|---|---|
| Automatic | Allow | Allow |
| Manual | Ask, or deny without a responder | Allow |

The App component marks `redaction_update` as requiring a fresh decision
(`alwaysAsk`) in all modes, including Full Access. The automatic setting cannot
override it. Plan permits only the two read operations, `redaction_status` and
`redaction_overview`, subject to normal tool access. All three require an
interactive turn and omit audit samples, raw values and rule text from results.

Explicit SDK ask rules remain binding. A disabled tool, a missing grant or an
interactive-only operation on a headless turn cannot be authorized by changing
modes. In Plan a tool also needs a trusted read-only declaration. Knowledge
Base list, search and read and Web Search lookups declare this capability.
An unknown operation, a mixed read/write tool or an external server's own
annotation cannot establish read-only access. A recorded Pi plan remains
binding even in Full Access.

Claude computes the SDK allowlist from visible names. Its snapshot retains
external identities so the hook and callback can resolve current settings.
Pi uses the original identity even for shortened and deferred names. Both
recheck after a pending grant. A changed input requires a new request.
Chat uses the default interactive decision for SDK registration and rejects
a stale automatic handle if consent becomes necessary. Remote skill reads
also check the active source and requested URI.

Agent restrictions apply to guidance, runtime tool selection and live calls.
A global rule (`mcp__*`) covers all MCP servers. A server rule accepts
`mcp__<server>` or `mcp__<server>__*`. Claude and Pi recognize the raw,
underscore and function-call names of bundled tools. The Agent's Knowledge
Search switch covers search, list and read. Individual plugin switches remain
independent.

Chat reads the resulting `toolSettings` through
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

Main records the input in `toolApproval/mcpApproval.ts`. A changed input or
a different `updatedInput` invalidates the answer. The Claude adapter returns
the checked input to the SDK.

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
`buildToolPermissions` in `src/main/ai/runtime/claudeCode/settingsBuilder.ts`). The pinned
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

Each new manual call receives a fresh `approvalId` in `mcpApproval.ts`.
Concurrent callbacks for the same waiting call share its result. Dispatch
consumes the registry entry once. Pi Durable
likewise gives every approval registration a fresh ID
(`src/main/ai/toolApproval/piToolGate.ts`), because a native call reference
repeats across Durable stores, including a new store in the same session. SDK permission
suggestions (`permission_suggestions` / `permissionSuggestions`) are unused.
Claude derives explicit MCP names from mounted plugin settings and host tools.
Pi uses the server identity and original tool name from discovery. A manual setting
requires approval in Smart Approval too. Full Access lifts that prompt. Interactive
turn requirements, disabled tools and resource scope still apply. Remote skill reads
use the source server and requested URI. External servers supply their own descriptors.
The complete `allowedTools` list also includes `TaskCreate`, `TaskGet`,
`TaskUpdate`, and `TaskList`, filtered by `disallowedTools`
(`buildClaudeCodeSettings` and `buildToolPermissions` in `src/main/ai/runtime/claudeCode/settingsBuilder.ts`).

### Boundaries

| Condition | Current behavior |
|---|---|
| Manual MCP tool | Uses the shared [MCP approval contract](#mcp-approval-contract). |
| Full Access | Skips ordinary prompts. PreToolUse still enforces disabled tools and interaction requirements when the SDK skips the callback. |
| Accept Edits | Native edits escalated by the SDK require a response. MCP tools retain their saved choice. |
| No interactive responder | An approval is denied when no responder is available (`userResponse === 'unavailable'`), when an ordinary main-agent request arrives after its turn ended, or when no approval emitter is bound. Only ordinary headless-turn requests auto-allow through the attendance shortcut. Subagent calls that reach the callback follow the root session's permission mode. When a subagent call needs approval and an interactive responder is available, the prompt appears as an independent message. |
| `disabledTools` | Applies to discovery and warm calls, including aliases and wildcards. |
| Explicit `updatedInput` | A changed MCP argument invalidates the grant. Other tool types have their own validation. |
| OAuth authentication challenge | The URL transport can resend a request rejected before acceptance after credentials are reloaded or authorization completes, within the same approval (`src/main/ai/mcp/connections/ExternalMcpConnection.ts:260`). |

## Shared built-in tool guards

Claude Code and Pi Durable share the implementations for workspace path containment,
shell inspection, native tool authorization, dependency-install checks, and protection
against writes to user SQLite data. Each runtime supplies its own invocation context
and facts; the pure decision function (`nativeDecision.ts`) carries no runtime imports
so it is model-checked directly by `tla-ts`, and `claudeGate.ts` / `piToolGate.ts`
consume it for native calls. In Plan mode, both runtimes allow provably read-only
shell invocations (`isReadOnlyCommand`) while blocking mutating commands, global
installs, edits, and role-level asks (Support's `support-bash` still blocks in Plan mode).

| Check | Shared implementation | Claude Code adapter | Pi Durable adapter |
|---|---|---|---|
| Native tool authorization | `toolApproval/nativeDecision.ts` | `toolApproval/claudeGate.ts` | `toolApproval/piToolGate.ts` |
| Shell fact extraction | `toolApproval/nativeInspection.ts` | `toolApproval/claudeGate.ts` | `toolApproval/piToolGate.ts` |
| Workspace path containment | `toolApproval/pathContainment.ts` | `runtime/claudeCode/guardRules.ts` | `toolApproval/piToolGate.ts` |
| Shared or global dependency installs and managed dependency changes | `toolApproval/dependencyGuard.ts` | `runtime/claudeCode/guardRules.ts` | `toolApproval/piToolGate.ts` |
| User SQLite writes | `toolApproval/userDataSqliteGuard.ts` | `runtime/claudeCode/guardRules.ts` | `toolApproval/piToolGate.ts` |

### Built-in Agents in channels

`builtinAgentCapabilities.ts` declares which Cherry-owned tools each built-in Agent gets in a
channel-linked session. Cherry Assistant and Cherry Support get the same five app tools there.
Support also keeps the host file tools (`read_file`, `save_attachment`, `move_to_trash`). The
Assistant does not get them, nor the tools that create or update Agents.

Nobody can answer an approval during a channel turn. With the default choice for each tool, or with
Auto Approve turned on for it, a call ends like this:

| Tool | Default choice in Default, Accept Edits or Auto | Auto Approve on in the same modes | Full Access |
|---|---|---|---|
| `product_info`, `navigate` | Runs | Runs | Runs |
| `diagnose`, `apply_setting` | Denied | Runs | Runs |
| `prepare_diagnostic_report` | Denied | Denied | Denied |

The first two rows are the ordinary MCP decision. Turning Auto Approve off for `product_info` or
`navigate` denies them as well, outside Full Access. The last row comes from the
`support-diagnostic-draft` rule in `builtinAgentGuardRules.ts`, because a channel cannot show the
report for review. Plan mode denies all five, whatever the tool choices are. Auto Approve is stored
per tool, not per Agent, so one choice covers both Agents and their desktop sessions.

A channel turn uses the mode stored on the channel, or the Agent's mode when the channel stores
none. `AgentChannelService` stores `default` (Ask Before Acting) in the same write that binds a
channel to Cherry Assistant, if the channel has no mode or one the Assistant's runtime cannot run.
Later edits that keep the Agent never apply it again, so choosing **Inherit from Agent** on a bound
channel stays null. Channels of other Agents store no default.

### External autonomous CLI boundary

External CLI runtimes execute native tools inside third-party processes rather than inside
Cherry Studio. Cherry Studio does not intercept their internal tool dispatch; it shares
path containment and permission-prompt relay where the protocol exposes them.

| Runtime | Boundary |
|---|---|
| Local Claude Code | Relays permission prompts and denial reasons; tool execution stays inside the user's Claude CLI. |
| Codex | Relays permission prompts; tool execution stays inside the Codex process. |
| Cursor | Relays permission prompts; tool execution stays inside the Cursor CLI. |
| ACP | Applies host-managed permission modes and client FS/terminal path checks via `toolApproval/pathContainment.ts` (`isPathWithinRootSync`); injected `automation` MCP calls stay behind the shared leased browser bridge. |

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
