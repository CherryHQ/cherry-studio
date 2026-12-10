# Agent Note: Store Claude Code replay state as per-Session rows

Status: implemented

English | [中文](2026-12-10-claude-code-replay-row-storage.zh.md)

## Problem

The gateway persists provider replay state for every assistant content block of a Claude Code Session, so a tool continuation can restore its signature and stay on its original route. That state was one JSON map, `projectionState.claudeCodeReplay`, on the Session's oldest root `claude-code` context. Each gateway request parsed the whole map and each response rewrote the whole `projection_state`, so the cost of one turn grew with the Session's history. Root and child projection saves rewrote the map as well, and every full-row context read parsed it. Entries were never removed, and a bound entry carries the complete provider metadata.

## Decision

Store one row per block fingerprint in `agent_session_claude_code_replay` (`session_id`, `key`, `state`), deleted with its Session by cascade. A response upserts only its own keys under the unchanged ambiguity rule, and a request selects only the keys its transcript carries. Migration `0053_agent_session_claude_code_replay` moves each map out of the context the service used to read and removes `claudeCodeReplay` from every `projection_state`. Rows are never evicted.

This replaces the `claudeCodeReplay` member of `projectionState` described in the [thread ownership Spec](../../proposed/architecture/2026-12-02-agent-thread-harness-ownership.md).

## Alternatives considered

- Cap or expire entries. An evicted entry whose block is still in the transcript loses its signature, so the continuation is rejected upstream or leaves its original route.
- Prune keys that the current request does not carry. Subagent requests share the Session id with a different transcript and would delete the main thread's entries.
- Keep the JSON map and patch it with `json_set`. SQLite still rewrites the whole value, and every context read still parses it.
- Key the rows by context. The gateway knows only the Session id, and compaction or a fork can carry a block into another context.

## Consequences

Replay rows grow with the conversation, like `agent_session_message`, and leave only when the Session is permanently deleted. A `null` state is still stored, because it is what makes a later bound state for the same key ambiguous. A save for a Session that no longer exists is ignored. `AgentSessionProjectionState` no longer has a `claudeCodeReplay` member.

## Verification

- Regression — `AgentSessionContextService.test.ts` (`Claude Code replay state`): catches reads that leak across Sessions, lost ambiguity or `null` entries, truncated key lookups, saves that touch other rows or the context row, and writes for a deleted Session.
- Regression — `agentSessionClaudeCodeReplayMigration.test.ts`: catches a migration that picks another context than the service did, stores an unquoted `ambiguous` state, or leaves the map in `projection_state`.
- Regression — `anthropicAgent.integration.test.ts`: catches a change in gateway replay or continuation pinning on the new storage.
