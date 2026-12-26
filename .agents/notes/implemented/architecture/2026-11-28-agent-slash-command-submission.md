# Agent Note: Keep Agent slash commands out of Cherry conversation history

Status: implemented

English | [中文](2026-11-28-agent-slash-command-submission.zh.md)

## Problem

The Agent composer sends most slash commands as ordinary chat input. Main reserves a user message and an assistant reply before the runtime can say what the command did, and the composer remembers the command for ArrowUp. The existing direct compaction route avoids those writes. The runtime's `locally-handled` receipt arrives too late to apply this policy consistently.

## Decision

Use the current session's command catalog to recognize slash invocations from the Agent composer. Use the same lookup for typed and Quick Panel commands. Keep unrecognized text and paths on the normal message route. Revalidate the command and selected session context in Main before execution. If a recognized command becomes unavailable, report failure and keep the draft.

Dispatch before ordinary message admission and before recording input history. The command text stays out of Cherry user messages, input recall, and conversation reference history. Use a command request identity to correlate execution and any native echo. Retain the existing message tree for real replies.

The concrete runtime owns execution. Pi and Pi Durable retain their goal behavior, Codex uses its native controls or turns, and Claude and ACP may transport the command through native user input. Opening that transport is insufficient evidence of model execution. The same command can have different outcomes depending on its arguments or runtime state, so use actual execution evidence instead of a static loop flag. Keep the existing [goal policy](../feature/2026-10-11-agent-runtime-goal.md) and [native compaction contract](../simplification/2026-11-12-native-agent-compaction.md).

A recognized `/plan` followed by a task enters ordinary message admission and keeps the original input. Bare `/plan` and declared control arguments such as Codex `/plan off` use command dispatch. The composer localizes the planning action's label while inserting the native command. An empty session rejects `/compact` with feedback and keeps the draft.

Return local command results through feedback. When a command starts model work, preserve its real reply and run lifecycle on the selected branch without adding a user message for the invocation. Reopening the session preserves the reply and excludes native command echo from Cherry projection. Native transcript retention follows the harness protocol.

Retain confirmed native context transitions, including consecutive resets at the same conversation position. A context boundary can carry native binding identity without storing the command text or fabricating a reply.

Use the Agent composer's existing Quick Panel to complete command names at the start of a draft. A command can advertise a structured `subcommands` list in the session catalog. Use those entries to complete the first argument after an exact command, and end subcommand completion when the user begins typing free-form arguments. The runtime that owns a command supplies its candidates. Pi and Pi Durable expose the goal actions they parse, Codex exposes its own goal actions and `/plan off`, and native catalogs without structured candidates still complete the command name.

Tab, Enter on a highlighted candidate, and clicking a candidate insert its text in the draft. The user submits through the existing send action. Completion replaces the active token, preserves text and attachments outside it, and follows existing IME and dismiss behavior.

Opening or reactivating an ordinary interactive ACP, Claude Agent, local Claude Code, or Codex conversation refreshes its live command catalog through the existing connection path. Main reuses an available connection or joins the in-flight open or restore. Claude reads the SDK catalog, and an active Codex connection requests a new Skill listing. A historical, archived, or inactive view does not start a runtime to read commands. Pi and Pi Durable read their builtin catalog.

Pi and Pi Durable also offer `/skill:<name>` from the managed and workspace Skill sources available to the session. Their existing Skill selection rules determine eligibility. Cursor offers the same syntax for user and project Skill folders that Cursor documents. Cherry reads the Skill descriptor for the candidate name and description, and asks the Cursor agent to read the selected descriptor using its existing tool permissions. The Cursor SDK does not expose native Skill discovery or invocation. Native ACP catalogs continue to come from the harness.

Submitting `/skill:<name>` creates an ordinary user message and records its text in input recall. At model submission, Pi, Pi Durable and Cursor resolve the Skill against the current session and pass the descriptor reference and arguments to the model. An unavailable Skill is sent as the original user text.

Antigravity publishes both Skills and controls as `/<name>` in the same ACP catalog. Its adapter keeps verified native controls on the command route and marks the remaining entries for ordinary message admission. Main checks the live entry and connection before returning that routing decision. Cherry saves the original input and sends it to Antigravity for native expansion.

Runtime catalogs identify Skill entries from harness metadata, dedicated Skill catalogs, or a reserved native syntax. Selecting a Skill in the Quick Panel uses the Skill icon and inserts a token with its native invocation as prompt text. The draft retains the Skill identity without binding a Cherry-managed Skill. Main admits confirmed Skills as ordinary user messages. Entries without a Skill identity continue through command dispatch. Each local preset declares its Skill source and invocation form, or records why its catalog is unavailable. OpenCode and Amp offer `/skill:<name>` from their native Skill catalogs and route the selected name through the runtime's Skill tool in the normal prompt turn.

Runtime packages declare how to discover and execute their commands through the common runtime contract. The packages supply native command metadata and declare offline lookup, live push, or live query as applicable. Pi and Pi Durable share metadata with the goal parser, and generic ACP adapters share the protocol's command push. Main resolves the active connection, branch, and authorized Skill sources. Offline readers receive explicit workspace and Skill inputs. Native pushes and query results update the current connection's catalog. The Composer and Channel help can read the published snapshot without opening a runtime.

The Composer retains the identity of a selected or recognized command in its draft. An outdated catalog or a removed command leaves that draft available. Main verifies command identity, session and current branch or connection before dispatch.

Main coordinates one execution entry point. A runtime receipt confirms that the command was handled locally or that the runtime accepted it. Actual model replies and run completion continue through runtime events. Skill source resolution is shared between the Pi connections and their catalog. Cursor owns its compatibility discovery.

## Alternatives considered

- Filter command text only in the renderer. This leaves command rows in the product tree and input history and can change which input a later replay treats as conversation.
- Assign each command a static loop flag. The flag cannot describe argument-dependent commands such as Codex `/plan` or prove what a dynamically discovered command did.
- Extract subcommands from the native argument-hint string. Hints can describe arbitrary text or runtime-specific syntax, so parsing them can suggest invocations the runtime never advertised.

## Verification

- AC1 — Recognized slash commands bypassing user-message admission and ArrowUp recall while unknown slash text submits as ordinary chat is implemented in `src/shared/ai/agentSessionSlashCommands.ts` and `src/renderer/components/composer/variants/AgentComposer.tsx`, and verified in `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` and `src/renderer/components/composer/tools/__tests__/slashCommandsTool.test.tsx`.
- AC2 — Pi/Pi Durable goal controls, `/clear`/`/compact`, and Codex control commands executing locally without synthetic conversation replies are implemented in `src/main/ai/runtime/piDurable/piCommandCatalog.test.ts` and `src/main/ai/runtime/taskCompaction.ts`, and verified in `src/main/ai/runtime/piDurable/piCommandCatalog.test.ts` and `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts`.
- AC3 — Claude and ACP native command routing preserving real replies on reopen while excluding command echo from Cherry history is verified in `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts` and `src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts`.
- AC4 — Main-side revalidation of command identity, session, and branch preserving the draft on rejection is implemented in `src/main/ai/agentSession/AgentSessionRuntimeService.ts` and verified in `src/renderer/hooks/agent/__tests__/useAgentSessionSlashCommands.test.ts` and `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts`.
- AC5 — Consecutive native resets preserving the latest context binding without intervening user messages are verified in `src/main/ai/runtime/claudeCode/__tests__/desktopRuntime.integration.test.ts` and `src/main/ai/agentSession/__tests__/threadOwnershipCutover.test.ts`.
- AC6 — Quick Panel command prefix completion replacing only the active token while preserving surrounding text/attachments is implemented in `src/renderer/components/composer/tools/definitions/slashCommandsTool.tsx` and verified in `src/renderer/components/composer/tools/definitions/__tests__/slashCommandsTool.test.tsx`.
- AC7 — Structured `subcommands` completion (including runtime-specific `/goal` candidates excluding Pi-only subcommands on Codex) is implemented in `src/renderer/components/composer/tools/definitions/agentSlashCommands.ts` and verified in `src/renderer/components/composer/tools/definitions/__tests__/slashCommandsTool.test.tsx` and `src/main/ai/runtime/piDurable/piCommandCatalog.test.ts`.
- AC8 — Suppressing subcommand completion on unknown slash text, subsequent arguments, or unstructured commands with Escape preserving drafts is verified in `src/renderer/components/composer/tools/definitions/__tests__/slashCommandsTool.test.tsx`.
- AC9 — Refreshing live command/Skill catalogs on active Claude/Codex conversations without opening runtimes on historical/inactive views is implemented in `src/renderer/hooks/agent/useAgentSessionSlashCommands.ts` and verified in `src/renderer/hooks/agent/__tests__/useAgentSessionSlashCommands.test.ts`.
- AC10 — `/skill:<name>` completion for Pi Durable and Cursor, ordinary user-message admission, descriptor resolution, and fallback to original text are implemented in `src/main/ai/runtime/skillCommands.ts` and verified in `src/main/ai/runtime/__tests__/skillCommands.test.ts` and `src/main/ai/runtime/piDurable/piCommandCatalog.test.ts`.
- AC11 — Snapshot reads (including Channel help) leaving idle runtimes closed and discarding late retired-connection refreshes are verified in `src/main/ai/channels/__tests__/channelCommands.test.ts` and `src/renderer/hooks/agent/__tests__/useAgentSessionSlashCommands.test.ts`.
- AC12 — Retaining selected/recognized command identity across catalog updates so unavailable commands keep drafts instead of falling through to chat is verified in `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` and `src/renderer/components/composer/variants/__tests__/agentComposerTokens.test.ts`.
- AC13 — Skill reply ordinary settlement preserving output-limit errors and separate queued follow-up replies is verified in `src/main/ai/runtime/__tests__/skillCommands.test.ts` and `packages/agent-runtime-pi-durable/tests/followups.test.ts`.
- AC14 — Package-exported runtime command discovery/dispatch consumed by Main with host-supplied inputs is implemented in `packages/agent-runtime-claude-code/src/commands.ts` and `packages/agent-runtime-amp-acp/src/adapter.ts`, and verified in `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts` and `tests/e2e/smoke/agentSlashCommandLocalization.test.ts`.
- AC15 — Antigravity ACP Skill routing as ordinary user messages while keeping verified controls like `/compact` on command dispatch is implemented in `src/main/ai/runtime/acp/` and verified in `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts`.
- AC16 — Removable Skill token insertion via Tab/Enter/click retaining invocation/arguments across remounts is implemented in `src/renderer/components/composer/variants/agentComposerTokens.ts` and `src/renderer/utils/composerTokenPolicy.ts`, and verified in `src/renderer/components/composer/variants/__tests__/agentComposerTokens.test.ts`.
- AC17 — Harness-specific Skill markers surviving catalog refresh, exact-name precedence over aliases, ZCode `/$name`, and Codex typed Skill inputs are verified in `src/main/ai/runtime/acp/__tests__/acpCommandRouting.test.ts`, `src/main/ai/runtime/__tests__/skillCommands.test.ts`, and `src/shared/data/presets/localAgents.ts`.

## Consequences

Ordinary run admission and native input recovery currently link to a saved user message. Command execution must preserve reply ownership, cancellation, branch targeting, and recovery without requiring that message. Native transport acceptance can precede placement. Preserve uncertainty and avoid automatically repeating commands when a connection closes mid-dispatch.

Some subcommands are valid only in particular runtime states. Candidate availability describes the supported syntax. Execution still validates the current state.
