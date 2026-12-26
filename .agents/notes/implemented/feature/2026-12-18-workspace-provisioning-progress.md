# Agent Note: First-turn workspace provisioning in the transcript

Status: implemented

English | [中文](2026-12-18-workspace-provisioning-progress.zh.md)

## Problem

The composer awaits environment creation before the first message appears. Large checkouts leave the user unsure whether Send worked. A failed creation loses the visible progress and a toast offers no recovery.

## Decision

Accept one submission per session immediately. Capture its parts, attachments, context and destination once. Show the pending user turn above a collapsed host activity row while the editor accepts a new draft. Keep pending content recoverable until handoff. Replace the preview when the real turn appears. Keep completed activity in memory for this session only, outside model history and message branches.

The host owns layout, submission, cancellation and environment binding. A provisioner supplies localized labels and ordered stage events through the existing plugin namespace. Repeated events update the current stage. Advance only on observed events. Render a determinate ring for valid counts and an indeterminate ring otherwise. Expanded details may include bounded, sanitized diagnostics. Missing labels or an unavailable plugin fall back to host text.

Only dispatch after binding succeeds or the user explicitly chooses the original workspace and the host verifies it. Abort requests wait for a terminal result. The provider cleans partial resources and the host invokes rollback on binding failure. Surface cleanup failures. A late success after cancellation must never trigger dispatch. Keep runtime failures on the existing resend path.

## Alternatives considered

Composer-only progress hides the accepted turn. Plugin-rendered cards lose recovery controls when the plugin unloads. Persisting synthetic assistant messages would leak infrastructure into conversation history.

## Consequences

Late events can target a newer attempt. Match session and operation IDs and reject stale callbacks. A plugin may omit counts or fail to clean up. Show uncertainty and report remaining resources without exposing raw command output.

## Verification

- AC1 — `src/renderer/services/AgentWorkspaceProvisioningService.ts`, `src/renderer/pages/agents/AgentChat.tsx`, `src/renderer/pages/agents/components/WorkspaceProvisioningCard.tsx`, `src/renderer/pages/agents/components/__tests__/WorkspaceProvisioningCard.test.tsx`, and `src/renderer/pages/agents/__tests__/AgentChatProvisioning.test.tsx` verify immediate pending user-turn display, collapsed progress ring, step expansion, usable draft editor, and single in-flight submission gating.
- AC2 — `plugins/vcs/src/server/worktreeProvisioner.ts`, `plugins/vcs/src/server/__tests__/worktreeProvisioner.test.ts`, `src/main/ai/agents/WorkspaceEnvironmentService.ts`, `src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts`, `src/renderer/pages/agents/components/__tests__/AgentSessionMessages.test.tsx`, and `src/renderer/pages/agents/__tests__/AgentChatProvisioning.test.tsx` verify localized stages, determinate/indeterminate rings, completion collapse, and single dispatch in the bound directory across session switches.
- AC3 — `src/renderer/pages/agents/components/WorkspaceProvisioningCard.tsx`, `src/renderer/pages/agents/components/__tests__/WorkspaceProvisioningCard.test.tsx`, and `src/renderer/pages/agents/__tests__/AgentChatProvisioning.test.tsx` verify automatic error expansion on failure or unloaded provider, in-place retry, explicit original-workspace continuation, preserved attachments, and zero silent fallback.
- AC4 — `src/renderer/services/AgentWorkspaceProvisioningService.ts`, `src/renderer/pages/agents/__tests__/AgentChatProvisioning.test.tsx`, and `src/renderer/pages/agents/__tests__/AgentChatSettingsPanel.test.tsx` verify cancellation/completion races, cleanup rollback, no unintended dispatch, recovery of original submission without overwriting newer edits, and no auto-send on restart.
- AC5 — `src/renderer/pages/agents/__tests__/AgentChatProvisioning.test.tsx` and `src/renderer/pages/agents/components/__tests__/AgentSessionMessages.test.tsx` verify runtime resend after binding without creating a second environment and keep provisioning activity out of model input.
