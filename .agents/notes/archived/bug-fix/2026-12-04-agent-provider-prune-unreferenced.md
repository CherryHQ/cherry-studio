# Agent Note: Delete local Agent connections that nothing references

Status: implemented

English | [中文](2026-12-04-agent-provider-prune-unreferenced.zh.md)

## Problem

Changing a local Agent's launch target or environment inserts a new `agent_provider` row and moves `agent_provider_binding` to it; deleting the Agent removes only the binding. Nothing ever deleted the replaced rows, so every edit left a stale connection behind, and each one kept its encrypted credential environment after the user had replaced or deleted it. A replaced row cannot simply be deleted on the spot: a resumable `agent_session_context` keeps its own `local_provider_id` (an `ON DELETE RESTRICT` foreign key) so that resuming reuses the connection it started on.

## Decision

`AgentProviderService.pruneUnreferencedTx` deletes every `agent_provider` row that no `agent_provider_binding` and no `agent_session_context` references. It runs inside the same write transaction when `setBindingTx` moves an Agent to a different provider and when `AgentService.deleteAgentTx` deletes an Agent row, so the edit and the cleanup commit or roll back together.

## Alternatives considered

- Delete the previous provider directly in `setBindingTx`. This fails on the foreign key, or breaks resume, whenever a session context still uses that connection.
- Update the provider row in place instead of inserting a new one. A new provider ID on a changed launch target is what tells a session to open a fresh context instead of resuming a thread started under different settings.
- Cascade deletes from `agent_provider` to `agent_session_context`. That silently drops resumable threads when the user edits an Agent.
- Backfill-delete rows that already accumulated with a migration or startup task. Not done here: existing rows are collected the next time their Agent is rebound or deleted.

## Consequences

A connection lives exactly as long as an Agent binding or a session context references it. Rows held only by a session context are collected on the next rebind or Agent deletion, not when that session is deleted. Databases that accumulated stale rows before this change shed them gradually rather than at once.

## Verification

- Regression — `pnpm test:main src/main/data/services/__tests__/LocalAgent.test.ts`: a replaced connection is deleted with its environment, a connection still referenced by a session context survives both a rebind and permanent Agent deletion, and `foreign_key_check` stays empty; the test fails when the two prune calls are removed.
