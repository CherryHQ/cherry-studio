# Agent Note: Multiple local Agents per preset

Status: proposed

English | [中文](2026-12-27-local-agent-instances.zh.md)

## Problem

The create command derives one ID per preset and the directory shows only the first match. Adding a work account could overwrite a personal Agent or restore one from the archive.

## Proposal

Keep the idempotent enable command for existing callers. Explicit instance creation allocates a new Agent and provider with no copied credentials. Use the Agent ID for navigation, ordering and session ownership, and the provider ID for authentication. Preserve preset links and installation management. Keep the existing [launch-time model binding](../../implemented/architecture/2026-11-27-local-agent-launch-model-binding.md).

## Alternatives considered

Cloning a provider binding would share mutable credentials. Changing all enable requests to create new Agents would duplicate concurrent requests.

## Acceptance criteria

- AC1 — Creating, editing, archiving and restoring a second Agent leaves the first provider and sessions intact (verification: unit)
- AC2 — Switching siblings shows the selected name, launch settings and models, and legacy links still work (verification: renderer)
- AC3 — Identical launches use separate processes across Agents and auth failures leave sibling quota intact (verification: unit)
- AC4 — Usage distinguishes enabled instances by name and account when available (verification: renderer)

## Risks

Two external CLIs using the same native credential store can still see the same login. Configure distinct CLI homes or credentials before signing in. Preset installation and managed services remain shared.
