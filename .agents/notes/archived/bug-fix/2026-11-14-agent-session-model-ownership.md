# Agent Note: Session-owned model selection

Status: implemented

English | [中文](2026-11-14-agent-session-model-ownership.zh.md)

## Problem

The conversation model picker changed the shared Agent model. Selecting a model in one conversation therefore changed sibling sessions and the default used by scheduled work. Moving only the picker write would leave prompt variables, tools, runtime validation and connection construction reading different model owners, especially after an edit during an active turn.

## Decision

An interactive conversation persists its selection in `agent_session.model`. Its effective model is `session.model ?? agent.model`; an unselected session follows the Agent default. Cross-session deliveries use the target session’s effective model while retaining headless execution. Claude Code retains the configured Plan and Small aliases when that captured primary still matches the target session's effective model; scheduled headless turns compare against the Agent default instead. Scheduled and other headless turns use the Agent default. The Agent remains the owner of its default and other cognitive configuration.

In the desktop conversation top bar, choosing a Cherry-managed model also updates the Agent default. Both writes commit together and require the conversation to still belong to the selected Agent. The profile pane writes the conversation override. Other conversations with an override retain their selection.

Turn preparation captures the effective model. Runtime connection construction, prompt variables and model-dependent tools use that captured selection so a later edit cannot redirect an admitted turn. Durable recovery preserves a historical saved request's model before considering current session or Agent defaults. Current runtime behavior is documented in [Agent Session Runtime](../../../../docs/dev/references/ai/agent-session-runtime.md) and [Agent Prompt Layers](../../../../docs/dev/references/ai/agent-prompt-layers.md).

## Alternatives considered

- Keep Agent-level selection and warn before switching: confirmation does not remove the shared-state mutation or protect sibling conversations and scheduled work.
- Store the selection only in a renderer cache: the choice would not have a durable session owner across windows, restarts, forks and runtime recovery.
- Re-resolve the current selection in every consumer: a mid-turn edit could mix the captured request with another model's prompt or tools.

## Consequences

The additive nullable foreign key leaves existing sessions following their Agent default. Deleting a selected model clears the override through `ON DELETE SET NULL`; deletion notifications refresh affected mounted sessions. Forks inherit the override and reject a source-model change before committing. Reassignment across runtime types clears an inherited override atomically; orphan reassignment to Pi also clears an incompatible inherited override. Same-runtime reassignment keeps the override.

The Agent default and conversation override remain separately stored. A captured turn and a historical saved request can intentionally retain an older model selection after the session is edited.

## Verification

- Regression — The focused Main run included `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.test.ts` and `src/main/ai/runtime/claudeCode/__tests__/buildMcpServers.test.ts`: Durable prompts and `create_agent` use the captured model, peer recovery preserves saved request selections, and MCP routing uses the effective connection model.
- Regression — The focused renderer run included `src/renderer/windows/selection/agent/components/__tests__/SelectionAgentConversation.test.tsx`, `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` and `src/renderer/pages/agents/__tests__/useAgentConversationBootstrap.test.ts`: selection-window conversations and the composer use the session model, and bootstrap resolves the session override before the Agent default.
- Regression — `agentSessionWarmup.test.ts` covers four distinct Agent, Session, Plan and Small models for headless delivery, matching build/reconcile signatures, disabled prompt suggestions and stale-capture pinning. `AgentSessionRuntimeService.test.ts` covers delivery model policy through connection creation, reconciliation and queued input.
- Regression — `AgentChatContextProvider.test.ts` covers the target session override with and without an Agent default, inheritance when no session model is set, and the Agent default for scheduled runs.
- Regression — `pnpm typecheck:node` and `pnpm typecheck:web` passed.
- Regression — Desktop Electron with a loopback provider verified the top bar’s immediate and confirmed model changes, cancellation, inheritance in a new conversation, and preservation of another conversation’s override.

The original session ownership repair was verified with the local suites above. The later top-bar update adds Electron coverage with a loopback provider.
