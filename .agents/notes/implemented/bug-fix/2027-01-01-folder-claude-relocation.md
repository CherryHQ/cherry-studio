# Agent Note: Retain folder Claude continuation after profile relocation

Status: implemented

English | [中文](2027-01-01-folder-claude-relocation.zh.md)

## Problem

After a profile copy, an existing user workspace keeps its project directory and copied Claude history, but its SQLite contexts and fork checkpoints still identify the old app-owned Claude configuration. Native resume requires an exact configuration-directory match, so the original thread cannot be selected. System workspace relocation already updates those fields, but skips user workspaces. This is the regression in [#31563](https://github.com/CherryHQ/cherry-studio/issues/31563).

## Decision

Before relocating system workspaces, startup derives exact previous Agent data roots from validated stale system workspace layouts. For user workspaces, it validates the corresponding copied Claude sessions and checkpoint boundaries through the existing runtime relocation driver with the project directory unchanged. Native-file staging is forbidden. Context configuration and fork checkpoints commit together in the existing SQLite write transaction; other metadata and external configurations stay intact.

Relocation history also carries each Claude context's captured configuration directory for folder validation. Only contexts associated with validated messages are updated; contexts without associated messages remain unchanged. Existing system workspace ownership checks are preserved.

## Alternatives considered

Rebinding every configuration ending in `Data/Agents/.claude` could claim an unrelated external configuration. Relaxing configuration equality during resume would join isolated backends. A new persistent relocation marker could provide broader source-root provenance, but is outside this repair.

## Consequences

This is a partial repair: profiles without a stale system workspace, including profiles whose system paths were already relocated by an earlier launch, do not provide source-root provenance and remain unchanged. If folder validation fails while system relocation succeeds, a later launch cannot retry that folder automatically because the old root evidence is gone. Missing, corrupt, ambiguous or conflicting copied history leaves the folder metadata unchanged and protects the affected sessions from startup recovery for that attempt; independent system workspace relocation proceeds. On a later unprotected startup, existing crash recovery may terminalize legacy pending messages and reclaim their contexts; changing that behavior is outside this completed-session repair. Successful repeated startup is idempotent. External project directories and native files are never changed by the folder pass.

## Verification

- Regression — `pnpm test:main src/main/ai/agentSession/__tests__/relocateSystemWorkspaces.test.ts` covers copied folder continuation with and without fork checkpoints, a system control, disconnected old data, copied SQLite reopen, external configuration isolation, missing/corrupt/ambiguous history and transaction rollback. Production resume selection fails before the fix; deliberate omission of folder context rebinding also fails before restoration. These checks use real SQLite and SDK project-key discovery, without connecting a live model.
