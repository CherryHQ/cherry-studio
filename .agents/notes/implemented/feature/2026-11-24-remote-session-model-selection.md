# Agent Note: Choose a desktop model when starting a remote conversation

Status: implemented

English | [中文](2026-11-24-remote-session-model-selection.zh.md)

## Problem

Desktop lets each interactive Session use its own model. A paired phone can see the Agent's default model but cannot discover the models it could select on that computer or supply a selection when creating a Session.

## Decision

Advertise optional model selection for new remote Sessions. Under the existing Agent grant, let the phone page through models selectable by the chosen Agent on that desktop. The desktop owns provider availability, runtime compatibility and Cherry Cloud access. Return provider and model identities and display names. The phone opens its picker from the draft composer, groups by provider, and offers the Agent default.

An explicit selection travels with `agent.sessions.create`. Validate it against the desktop catalog at creation and save it with the Session in the existing transaction. Omission means the Session follows the Agent default. The phone records the selection with its pending create command for reconnects. The existing [Session model ownership decision](../../archived/bug-fix/2026-11-14-agent-session-model-ownership.md) governs execution.

## Alternatives considered

Exporting provider configuration would require a different grant and would give the phone responsibility for desktop filtering. Sending a model with every message would give the two clients different views of the same Session.

## Verification

- AC1 — `packages/remote-protocol/src/agent/methods.ts`, `packages/remote-protocol/src/agent/resources.ts`, `src/main/services/remoteAccess/localAgentModels.ts`, `src/main/services/remoteAccess/agentQueries.ts`, `src/main/services/remoteAccess/agentHandlers.ts`, and `src/main/services/remoteAccess/__tests__/agent.test.ts` implement and test `agent.models.list` pagination, search, and provider-scoped model identities.
- AC2 — `src/main/services/remoteAccess/agentQueries.ts`, `src/main/data/services/AgentSessionService.ts`, `src/main/data/services/__tests__/AgentSessionService.test.ts`, and `src/main/services/remoteAccess/__tests__/agent.test.ts` validate and persist explicit session model selections on `agent.sessions.create` without affecting sibling sessions or scheduled tasks.
- AC3 — `src/main/services/remoteAccess/agentQueries.ts` and `src/main/services/remoteAccess/__tests__/agent.test.ts` leave the session override empty when `model` is omitted while keeping protocol backward compatibility.
- AC4 — `src/main/services/remoteAccess/localAgentModels.ts`, `src/main/services/remoteAccess/agentQueries.ts`, and `src/main/services/remoteAccess/__tests__/agent.test.ts` reject unavailable models at creation time while preserving idempotent command semantics.

## Consequences

Catalog visibility can change between browsing and sending, especially after a desktop account or entitlement change. Creation must check the current selection before writing the Session. The mobile package consumes the shared wire schemas, so its update must be coordinated with the protocol package release.
