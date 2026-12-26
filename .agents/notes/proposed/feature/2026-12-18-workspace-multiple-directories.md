# Agent Note: Additional material directories for Workspaces

Status: proposed

English | [中文](2026-12-18-workspace-multiple-directories.zh.md)

## Problem

A user Workspace has one primary directory. To use a file elsewhere, a user generally switches Workspaces or uploads a separate copy. A saved copy suits a fixed input. A recurring check may need the current contents of one selected file. Ordinary Workspaces and Workspaces enabled as Personal Assistant projects need the same way to select such material. [Personal Assistant proposal](https://github.com/CherryHQ/cherry-studio/pull/28345)

## Proposal

### One working directory per session

The existing Project Settings dialog lists the primary directory and lets users add or remove optional material directories on an existing user Workspace. This works for Workspaces created from an empty project, a local folder, Git, or GitHub, including Workspaces with no Personal Assistant project. The same Workspace record serves both entry points. System Workspaces keep their current access boundary. [Create Project and Project Settings](https://github.com/CherryHQ/cherry-studio/pull/28553) · [Workspace service](../../../../src/main/data/services/AgentWorkspaceService.ts)

The primary directory remains `AgentWorkspaceEntity.path`. A session uses its verified bound Environment, such as a Git worktree, when present. A session without a bound Environment uses the primary directory. A missing or released explicit Environment blocks execution, even if its files still exist. A missing required primary directory also blocks execution. An unavailable material directory blocks only operations that need it. Adding or removing material leaves session bindings, the working directory, history, provisioning, and release behavior unchanged. [Working directory resolver](../../../../src/shared/data/api/schemas/agentSessions.ts#L65) · [Workspace Environments](../architecture/2026-12-03-plugin-derived-workspaces.md)

### Directory relationships and file authorization

`AgentWorkspaceService` owns one authoritative collection for each Workspace. Main verifies that each selected directory exists, resolves its canonical location, and records the directory relationship and its filesystem identity. Concurrent additions of the same canonical directory and filesystem identity resolve to one active relationship. An alias of the primary directory is rejected. If the object at a registered path changes, the user removes the stale relationship and registers the replacement. Removing a relationship leaves its files intact and retires its identity. Adding the same location later creates a fresh relationship. Existing Workspaces start with an empty collection. Material registration leaves filesystem ownership with the user.

An authorized desktop user selects an individual file from a registered directory for an identified input, recipient, and purpose. When the user authorizes recurring use, the scope names that plan. Main issues an opaque reference to that file in the specific directory relationship. A trusted picker verifies the final selection even when the native dialog leaves its starting directory. Authorized browsing and search help users select a file. The scope of model and tool access comes from the resulting file grant. Directory registration and UI selection state confer zero runtime roots, including through Shell, Pi, Claude, ACP, MCP, channels, plugins, forks, or child sessions. Existing grants continue to apply on their original terms.

A live reference reads the current ordinary file at the authorized relative path under the verified directory. That includes an editor replacing a regular file at the same path during a normal save. A file moved to a different path requires a fresh selection. A managed upload continues to use its saved bytes. Public messages show an authorized filename and an opaque reference. Main keeps the underlying path private and rechecks relationship identity, recipient, authorized use, and containment on each direct read or handoff, including retries and recurring work.

Removal or revocation stops further release of bytes through the affected grant. Main validates the opened file and relationship again before releasing bytes. Main orders the final grant check and byte release with revocation, so a revocation after the check and before release still blocks the bytes. A changed directory identity, an escaping symbolic link or junction, a file with multiple hard links, or an unverifiable path or handle causes that read to fail closed. A replaced directory requires a fresh relationship and file selection even when its path string is unchanged. Another directory relationship that happens to cover the same file cannot restore an old reference. Independent managed uploads and previously published copies retain their own access and retention rules.

### Reuse decisions before implementation

[#21520](https://github.com/CherryHQ/cherry-studio/pull/21520) provides candidate directory-list, file-tree, search, normalization, and edit interactions. Adapt suitable parts to the existing dialog and Workspace service. Its path-only `additionalDirectories` identifies locations but carries no relationship identity. The shared representation must also identify the exact relationship across removal, re-addition, and restart. Review its runtime-root propagation and primary-directory switching separately. M4B uses the material file grant for reads. Changing the primary directory would require its own contract for existing sessions and worktrees.

Use one directory collection owned by `AgentWorkspaceService`. Each entry needs a stable association ID, a canonical path, a directory identity, and the access the user actually selected. A material-only entry must stay out of the runtime-root list. An existing registration that already grants a runtime access keeps that scope. Removing a file grant cannot remove a separately authorized runtime root.

If [the directory change under review](https://github.com/CherryHQ/cherry-studio/pull/21520) lands first, extend or migrate its records in one transaction. Assign an ID to each existing entry once, preserve its access semantics, and require a new file selection for a live reference. A path-only API can read the matching entries from that collection. Until the directory data model is settled, keep this proposal independent and avoid a competing migration. Regenerate any unpublished migration from the merge base. Verify the upgrade on a populated database and exercise path and identity checks on each supported platform.

This proposal can ship independently of the Personal Assistant and Projects entry. It covers local material selection and excludes indexing, automatic scans, and a new provisioning workflow.

## Alternatives considered

- Treat every additional directory as a runtime root. That changes access for tools and runtimes beyond the user's individual material selection.
- Copy every selected file to managed storage. This works for fixed evidence. Current-value checks require a live reference or a new upload each time.
- Identify a relationship by directory path alone. Removing and re-adding the same path could revive a revoked reference.
- Add a separate directory implementation for Personal Assistant projects. Ordinary and project entry points would have to reconcile duplicate lists, ownership, and revocation rules.

## Acceptance criteria

- AC1 — On an ordinary user Workspace and one with a Personal Assistant project, add two directories through the same Workspace settings flow, restart, list both, and remove one. Both entry points still open their original Workspace and existing files remain on disk. System Workspaces reject the management call. (verification: Electron and Main integration — Workspace owner)
- AC2 — Upgrade a populated database that has only primary directories and verify existing messages, Workspace metadata, and session bindings. New collections start empty. Concurrent registration of canonical aliases returns one relationship, and an alias of the primary directory is rejected. When an upstream list has already shipped, exercise the agreed migration and verify one list that preserves each prior entry and its scope. (verification: SQLite and real filesystem — Workspace owner)
- AC3 — A normal session runs in its primary directory and an isolated session runs in its bound worktree before and after a material change. A released or missing explicit Environment and an unavailable required primary directory block the affected session. An unavailable material directory blocks its read while an unrelated turn still runs. (verification: Electron and real Git worktree — runtime owner)
- AC4 — Select between same-named files from two directories and send the authorized file to its intended recipient. A recurring read of the live reference sees current contents after a normal atomic save at the selected path and a managed upload keeps its saved bytes. The grant rejects a wrong recipient, sibling file, or unrelated Workspace. Compare runtime roots before and after registration and verify that MCP, Shell, channels, and child sessions gain no access. (verification: Electron and Main integration — file authorization owner)
- AC5 — Remove and re-add a directory, revoke one grant, move a file to another path, replace a directory at the same path, and retry stale references after restart. An overlapping registered directory supplies no fallback. Revocation during a held read prevents release of its bytes. Independent authorized uploads and published copies retain their existing behavior. (verification: real filesystem and Main integration — file authorization owner)
- AC6 — In a native picker, navigate outside the selected directory, then attempt a link escape, a file with multiple hard links, and a path change during an open read. Denials release no bytes and public errors omit the private path. Exercise junctions and applicable link behavior on supported platforms before enabling live reads. (verification: native picker and platform filesystem tests — file authorization owner)

## Risks

The directory picker may reach outside the registered location, and a filesystem can change the path after selection or while a read is in progress. Verify the evidence each platform actually supplies and report unavailable material when that evidence is insufficient. Align directory editing and migration with #21520 before implementation. A live reference intentionally follows contents at the authorized path. A saved upload is the available choice for content that must stay fixed.
