# Agent Note: Keep routine Agent work available without a responder

Status: implemented

English | [中文](2026-12-21-agent-auto-approval.zh.md)

## Problem

A channel user can attach a file outside the workspace. Pi Durable Auto asked for permission to read it, so the call failed when nobody could answer. Home paths in ordinary shell reads and the built-in image tool also triggered approval. The Session tool handler blocked even public Agent discovery and management of the caller's own delegations.

## Decision

Pi Durable Auto permits native reads outside working roots and built-in image generation. The shared command check dismisses a lone home-path prompt only when the whole invocation is read-only. An active headless turn can list Agents, inspect its own Session's deliveries and cancel delegations it owns. Read-only events cannot cancel work.

## Alternatives considered

Granting only current-turn attachments would leave follow-up reads blocked. Enabling Full Access would also lift unrelated approval requirements. A general headless delegation grant would let an unattended recipient initiate another hop.

## Consequences

Auto can read unrelated files accessible to the process, including private documents. Image generation can incur provider charges without confirmation. Write boundaries, protected SQLite checks and interactive requirements for new delegations remain in effect.

## Verification

- Regression — Tests in `toolDecision.test.ts`, `checkCommand.test.ts`, `piApprovalFacts.test.ts` and `cherryAutonomyTools.test.ts` exercise the decisions with and without a responder. `AgentDelegationService.test.ts` verifies that another Session cannot cancel the owner's request.
