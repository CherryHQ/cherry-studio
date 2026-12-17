# Agent Note: New Agents inherit the newest sibling USER.md profile

Status: implemented

English | [中文](2026-12-17-agent-user-profile-inheritance.zh.md)

## Problem

Every new Agent's first conversation ran the same bootstrap user questions (preferred name/address, timezone, working hours, language, communication preferences) from scratch, even when another Agent had already completed bootstrap. Repeated answers could also diverge between Agents. The canonical shared-memory store proposed in [shared memory](../../proposed/feature/2026-10-29-shared-memory.md) does not exist yet, so there was no user-level source for creation to consume.

## Decision

Desktop Agent creation (`ai.agent.create` non-local path, the only entry point that opts in — model-tool creation does not) resolves one inheritance source: the newest `USER.md` among still-active sibling Agents (the database allowlist excludes trashed/deleted Agents whose directories linger) under the Agents data root whose `USER.md` is a real, non-symlink file with substantive (non-template) content. Dot-directories, the `system` workspace root, the new Agent, and built-in-role Agents are excluded; profiles over 1 MB are skipped, and candidates are ordered by metadata and read newest-first until the first substantive profile. Agents created with channels are never seeded. The content is seeded into the new Agent's `USER.md` and the source id is recorded in `shared_user_profile_source_agent_id` only when the seed write actually lands. Resolution and seeding are best-effort — failure creates the Agent unseeded and records no source. The recorded source is creation-only provenance: it is `z.never()` in the update DTO and rejected/skipped by `AgentService` on PATCH, so it cannot be repointed at an unrelated Agent.

Bootstrap prompt construction treats a substantive own `USER.md` as the inherited profile in desktop sessions: the user-profile step becomes a brief summary confirmation with questions only about gaps (persona/tone discovery still runs), while Agents without one keep the original item-by-item questions. Channel-linked sessions receive no inherited-profile at all — no confirmation summary is ever instructed for external delivery, and no write-back source is named. Corrections apply to the new Agent only by default; the prompt names the recorded source `USER.md` as a write-back target only when the user explicitly asks to update other Agents, and never in channel-linked sessions.

## Alternatives considered

- Consuming the canonical shared-memory store from the proposed [shared memory](../../proposed/feature/2026-10-29-shared-memory.md) Spec (and #15669): rejected for this slice because the store does not exist on `main`; this inheritance is interim and should be superseded when that Spec lands.
- Prefilling fields in the creation wizard: rejected because the questions live in the bootstrap conversation, not the wizard form, and a wizard-only change would still re-ask in chat.
- Always writing confirmations back to the source: rejected because one Agent's setup would silently pollute the profile other Agents inherit; write-back requires an explicit in-conversation opt-in.

## Consequences

Inheritance is newest-wins with no merge: diverged sibling profiles keep differing after creation, and later Agents inherit from the most recently modified `USER.md`. Agents created through DataApi, import, the local-agent path, or a model tool are not seeded, and neither are Agents created with channels. The recorded source id is written only by main-process creation and cannot be changed by a configuration PATCH.

## Verification

- AC1 — A new Agent inherits the newest substantive sibling `USER.md` and records its source: `sharedUserProfile.test.ts` (newest wins, case-insensitive name, empty/template/dot-dir/`system`/excluded/oversized/symlink skip, active-Agent allowlist), `createAgent.test.ts` (desktop opt-in only, active/non-builtin eligibility, no seeding with channels, no provenance when the seed write fails, source configuration key, non-fatal failures), `agentDataDirectory.test.ts` (seeded `USER.md`, empty `SOUL.md`, landed/failed seed reporting), `AgentService.test.ts` + `agents.test.ts` (source recorded at creation, rejected in update patches).
- AC2 — First-conversation desktop bootstrap confirms an inherited profile instead of re-asking, and keeps the original Q&A without one: `bootstrap.test.ts` (confirm wording, retained persona discovery and `complete_bootstrap`, config-tool mention count) and `promptContext.test.ts` (substantive vs template `USER.md`, legacy profile without source, completed bootstrap untouched).
- AC3 — Corrections default to the new Agent only, with opt-in write-back named only for desktop sessions: `bootstrap.test.ts` (default-local and opt-in wording) and `promptContext.test.ts` / `buildAgentPrompt.test.ts` (source path and confirmation present on desktop, both absent for channel-linked sessions, source absent when the source file is gone).
- AC4 — Types, lint, formatting, and docs gates pass for the touched scope: `pnpm typecheck:node`, `pnpm typecheck:web`, scoped `oxlint`/`oxfmt`, `pnpm docs:check`.
