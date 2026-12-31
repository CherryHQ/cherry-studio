# Agent Note: Keep an empty Agent conversation's model selection local

Status: implemented

English | [中文](2026-12-31-empty-agent-session-model.zh.md)

## Problem

The composer model picker sent every selection through `updateAgent` with `modelSessionId`. That operation updates both the Agent default and the current conversation. Picking a model before the first message therefore changed the model inherited by other conversations and scheduled tasks.

## Decision

Until the conversation has loaded messages, the composer picker uses the existing session-only update. The current conversation retains the selected model while the Agent default stays unchanged. A subsequent conversation continues to inherit that default. Conversations with messages retain the existing default-sync behavior. The profile and error-recovery pickers keep their current scope.

## Alternatives considered

PR #25790 intentionally synchronized the Agent default from the conversation picker. A later change removed the confirmation that described that effect. Keeping default sync for an empty conversation would retain the reported surprise. Changing all conversation pickers to session-only would broaden this repair to conversations with history.

## Consequences

This changes the empty-conversation behavior introduced by #25790 and needs maintainer review as described in issue #30354. No stored rows are migrated. A new selection in an empty conversation or while history is loading takes the session-only path. While history is unresolved, the selection also stays local so loading cannot cause a shared default write.

## Verification

- Regression — `pnpm test:renderer src/renderer/pages/agents/__tests__/AgentChatSettingsPanel.test.tsx src/renderer/pages/agents/__tests__/AgentComposerSlot.test.tsx` verifies session-only selection in an empty conversation, default sync with messages, and the existing profile selection path.
- Regression — An isolated Electron replay selects a different composer model, reads the Agent and Session through DataApi, reloads, and creates another conversation. The selected conversation retains its model and the new conversation follows the unchanged Agent default.
