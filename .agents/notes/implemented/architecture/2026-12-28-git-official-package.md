# Agent Note: Install Git from the official catalog

Status: implemented

English | [中文](2026-12-28-git-official-package.zh.md)

The [first-release contract](../simplification/2026-12-28-official-plugin-contract-v1.md) replaces the development SDK floor. Git still owns repository operations and worktree retention.

The [retired built-in migration decision](2026-12-31-retired-builtin-official-migration.md) automatically downloads, verifies, installs and enables `cherry.git` on startup for profiles upgrading from `v2.2.12` with `builtin.vcs` enabled, while keeping manual Discover installation for all other profiles.

## Problem

A fix to the built-in Git provider needed a desktop release. Moving the server alone would leave a clone form and branch picker pointing at an absent provider. Removing both registrations would also strand the controls for reviewing an Agent turn and managing existing worktrees.

## Baseline and evidence

At `f8c0acfa6763`, a fresh packaged profile lists `builtin.vcs` as disabled. The [server bootstrap](https://github.com/CherryHQ/cherry-studio/blob/f8c0acfa6763d7324e78d18b640eb82945a290e4/src/main/services/plugins/registerBuiltinPlugins.ts) supplies a repository path. The [UI bootstrap](https://github.com/CherryHQ/cherry-studio/blob/f8c0acfa6763d7324e78d18b640eb82945a290e4/src/renderer/services/plugins/registerBuiltinUiPlugins.ts) imports the controls, settings and translations. The [GitHub server](../../../../plugins/github/src/server/index.ts) looks up the Git provider on demand. The [release selector](../../../../scripts/official-plugins/target.ts) cannot find a Git manifest. The signed trial catalog offers only GitHub.

## Bounded context and domain model

A **release** identifies reviewed bytes for one plugin, version and host range. A user's **installation** can exist without an active **provider**. A **control** binds a gesture to the active provider in one session. A **worktree** has a durable environment ID, parent repository, path and provisioner state. Closing a control or uninstalling a release does not end that environment.

## Ownership and boundaries

| Owner | Writes | Consumers |
| --- | --- | --- |
| Official distribution | Signed offers, compatibility and revocations | Installer and activation |
| Git package | Repository operations, clone, worktree policy, turn snapshots, settings schema, localized entry declarations and artwork | Host controls, Agent hooks and GitHub |
| Desktop | Native version control UI, scoped RPC transport, installation state and workspace records | Current window and provisioner |
| User | Consent, enablement and checkout contents | Installer and selected Git operations |

## Invariants

1. The desktop can start without either package. Only explicit consent downloads an archive. Installation leaves Git disabled.
2. The active package selects entries through data. A renderer loads no downloaded React module. RPC targets the owner of the current contribution. Provider and UI lifetimes end together.
3. A checkout lives outside disposable plugin storage. A change of provider identity cannot grant consent, transfer settings or delete files.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Catalog[Verify official catalog] -->|Compatible release| Download[User requests download]
  Catalog -->|Unavailable| Retry[Keep local projects available]
  Retry --> Catalog
  Download --> Preview[Verify bytes and show permissions]
  Preview -->|Cancel| Idle[No new installation]
  Preview -->|Confirm| Disabled[Installed disabled]
  Disabled -->|Enable and validate| Active[Publish server and controls]
  Active --> Pick[Select a branch in the session]
  Pick --> RPC[Call the owning provider]
  Active --> Row[Git comparison and actions]
  Row -->|Review| Diff[Native comparison]
  Row -->|Commit| Draft[Editable message from quick model or user]
  Draft -->|Confirm local revision| RPC
  RPC --> Refresh[Refresh branch and changes]
  Active -->|Disable| Disabled
  Active -->|Uninstall| Idle
  Active -->|Restart offline| Resume[Recheck stored trust and archive]
  Resume -->|Authorized| Active
  Resume -->|Invalid| Unavailable[Keep checkout and withhold controls]
```

A stale or missing owner cannot handle the selection. Enabling a verified package restores its controls. GitHub can still read remote reviews while Git is absent. It resolves the repository provider again for operations that require it.

## Falsifiable assumptions and revisit conditions

Another provider implementing the same version control contract should be able to publish a subset of the controls under a different ID. A renderer branch on the package name or a need for plugin JavaScript in the window would invalidate this boundary.

## Alternatives considered

Keeping the built-in as a fallback leaves two sources of commands and couples fixes to the desktop. Moving the full workflow to a WebView duplicates the host diff surface and breaks the inline branch picker. Inferring permission from the old enable flag would start newly downloaded code without review.

## Decision

[Git](../../../../plugins/vcs/plugin.json) ships as `cherry.git` in the server-only `@cherrystudio/official-git` archive. Reuse the [distribution contract](2026-12-18-official-plugin-distribution-and-server.md) and [host publication](2026-12-28-plugin-host-extensions.md). Host SDK 1.0.0 includes version control slots. Preserve the existing [Git operations](../feature/2026-12-03-git-github-plugins.md) and [shared diff surface](2026-12-15-host-diff-surface.md).

The [package](../../../../plugins/vcs/src/server/surfaces.ts) declares controls, order and visibility. Its Server [chooses branch and worktree options](../../../../plugins/vcs/src/server/controls.ts), [checks and runs operations](../../../../plugins/vcs/src/server/actions.ts) and [owns diff scopes](../../../../plugins/vcs/src/server/diffScopes.ts). The [host](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx) provides native branch selection, cloning, settings and diff controls through the [shared contract](../../../../packages/protocol/src/domain/versionControl.ts).

## Compatibility and migration

[Slot interactions](2026-12-31-plugin-slot-interactions.md) combines the former changes section and quick actions in [one Git-owned row](../../../../plugins/vcs/src/server/changesSummary.tsx). The comparison base and totals match the native diff viewer. Choosing a commit action asks the quick model for a draft using only relative paths, change types and line counts for local edits. Git rechecks the checkout on confirmation and commits all local changes. A failed push preserves the revision for a push-only retry. Installation, worktree ownership and other placements keep their contracts.

This decision retires the built-in Git exception and the proposed `builtin.vcs.git` rename. [Migration 0068](../../../../migrations/sqlite-drizzle/0068_official_git_worktrees.sql) reassigns only `builtin.vcs` environments with the `worktree` provisioner to `cherry.git`. Conflicting ownership at either ID blocks reassignment. Environment IDs, paths, state, session links, storage roots and private data stay intact. [Pending fork journals](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts) use the same ownership checks for recovery. Activation retries a deferred rollback against the current provider after validating the stored state and directory identity. Users install and enable Git explicitly. No old toggle or shortcut authorizes a new package.

## Consequences

Git and GitHub can update independently. The desktop needs both compatible releases in the signed catalog before rollout. Both packages start at 1.0.0 and require SDK `^1.0.0`. The isolated trial uses the repository version. Public distribution requires a separate release.

## Verification

- AC1 — `reproduce.ts` built identical Git archives twice. The packaged trial loaded the server and icon. `verifyOfficialRelease` accepted both locally signed releases with SDK 1.0.0 and the repository version. It rejected SDK 0.9.0 and 2.0.0.
- AC2 — `SurfacePublication`, `PluginRegistryService` and `PluginHostIntegration` tests reject invalid declarations, bind the declared subset to its owner and withhold controls when the router is retired. The settings help action and branch warning use the same lifetime as the controls.
- AC3 — The [packaged trial](../../../../scripts/official-plugins/trialCheck.mjs) excludes both implementations from the desktop build and verifies separate offers, cancellation, disabled installation and enablement.
- AC4 — After restart, the trial reads the text-only turn and verifies identical Git trees and an empty summary. It switches branches and checks working-tree and commit patches. [Turn snapshot tests](../../../../plugins/vcs/src/server/__tests__/turnSnapshots.test.ts) edit files in a real repository and verify the changed paths. Clone, settings, worktree and GitHub integration tests cover local operations and optional provider lookup. Remote reviews work before installing Git.
- AC5 — `officialGitWorktreesMigration` checks populated, unrelated and conflicting rows. The fork publication suite retries a pending rollback on activation and leaves conflicting or unrelated journals intact. The trial verifies that clearing data keeps Git active and uninstalling removes it from `plugin.list`. Both operations preserve the worktree, untracked file and session.
- AC6 — The trial restores Git offline and checks disabled contributions. `PluginManagerService` tests reject untrusted activations.
