# Agent Note: Generate and restore Agent avatars in conversation

Status: implemented

English | [中文](2026-11-21-agent-avatar-tool.zh.md)

## Problem

An Agent can use `generate_image` with the configured painting model, and the user can upload an image through the Agent editor. Neither entry point lets the user ask an Agent to generate and apply a new avatar to an existing Agent. The current avatar write replaces its managed file reference, so file cleanup may reclaim the old image once nothing else references it.

The Agent creation and avatar framing work provides separate user-driven flows. The [image upload PR](https://github.com/CherryHQ/cherry-studio/pull/23788) establishes the existing avatar binding, the [avatar framing Spec](https://github.com/CherryHQ/cherry-studio/pull/24618) covers manual uploads, and the [history avatar fix](https://github.com/CherryHQ/cherry-studio/pull/24478) establishes live avatar projection in past messages.

## Decision

Workspace exposes `agent_avatar` for interactive calls. The shared Main MCP gate prompts by default. The card shows the action, prompt and any explicit target ID. Full Access or Auto Approve can skip the prompt. Disabled, denied, Plan and unattended calls cannot generate or write avatars.

A self-edit requires self-configuration and uses the trusted session Agent. Only callers with host `update_agent` access can specify another Agent. The guidance asks the model to resolve an exact ID with `agent_list` and clarify ambiguous names. The handler checks session ownership and both mounted and current tool restrictions. The Agent service rejects missing, trashed, protected built-in and disabled local targets before generation and at commit.

The generate action passes the prompt alone to the configured painting pipeline for one image. Its disposable output goes through the existing avatar transcoder and file binding. A transaction stores the current managed image in `agent_avatar_backup` while switching the live slot. A row with a null file ID restores the underlying emoji, colored preset or default. The restore action validates the saved image and consumes the row without needing a painting model. Both operations invalidate the Agent projection after commit.

## Alternatives considered

- Give the existing `generate_image` tool a write option. This would extend the permissions and persistence semantics of a tool shared with ordinary chat image generation.
- Ask the Agent to pass a file ID from one tool to a second write tool. This requires proving the file came from the intended generation and defining its retention when the second call is skipped or fails.
- Save the previous image ID in tool output or ordinary configuration. The file cleanup system needs a live reference to guarantee restoration after cleanup and restart.

## Consequences

Each Agent retains at most one previous image. A later generation replaces the snapshot at commit time. Manual avatar changes invalidate it. The editor keeps an absent avatar unset so viewing a profile cannot accidentally discard a backup. Permanent deletion releases both slots. Failed generation, cancellation, decoding and binding leave committed state intact.

## Verification

- AC1 — Electron with Pi Durable and loopback chat and image providers updated the editor, sidebar, active tab and a previous message after one approved generation.
- AC2 — `agentConfigTools.integration.test.ts` covers target eligibility, host-only restoration, unchanged caller state and revoked permissions. The tool description asks for clarification on ambiguous names.
- AC3 — Electron denied a request without calling the image provider. Workspace tests cover prompt, Auto Approve, Full Access, disabled, Plan and unattended calls. Capability tests cover Claude Code and Pi Durable.
- AC4 — Electron restored the uploaded image after restart with no painting model. `AgentAvatarService.test.ts` checks cleanup exclusion, single use, emoji, colored preset and default.
- AC5 — Service and Workspace tests exercise provider failure, cancellation, revocation, corrupt images, rollback, repeated replacements and explicit edits.
- AC6 — `applyMigrations.populated.test.ts` upgrades a populated database. Avatar service, picker and editor tests cover manual changes, deletion and preservation of the unset fallback.
