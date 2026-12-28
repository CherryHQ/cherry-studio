# Agent Note: Install Git from the official catalog

Status: proposed

English | [中文](2026-12-28-git-official-package.zh.md)

## Problem

A Git fix currently needs a desktop release. Moving the server alone would leave a clone form and branch picker pointing at an absent provider. Removing both registrations would also strand the controls for reviewing an Agent turn and managing existing worktrees.

## Current behavior and evidence

At `f8c0acfa6763`, a fresh packaged profile lists `builtin.vcs` as disabled. The [server bootstrap](https://github.com/CherryHQ/cherry-studio/blob/f8c0acfa6763d7324e78d18b640eb82945a290e4/src/main/services/plugins/registerBuiltinPlugins.ts) supplies a repository path. The [UI bootstrap](https://github.com/CherryHQ/cherry-studio/blob/f8c0acfa6763d7324e78d18b640eb82945a290e4/src/renderer/services/plugins/registerBuiltinUiPlugins.ts) imports the controls, settings and translations. The [GitHub server](../../../../plugins/github/src/server/index.ts) looks up the Git provider on demand. The [release selector](../../../../scripts/official-plugins/target.ts) cannot find a Git manifest. The signed trial catalog offers only GitHub.

## Bounded context and domain model

A **release** identifies reviewed bytes for one plugin, version and host range. A user's **installation** can exist without an active **provider**. A **control** binds a gesture to the active provider in one session. A **worktree** has a durable environment ID, parent repository, path and provisioner state. Closing a control or uninstalling a release does not end that environment.

## Ownership and boundaries

| Owner | Writes | Consumers |
| --- | --- | --- |
| Official distribution | Signed offers, compatibility and revocations | Installer and activation |
| Git package | Repository operations, clone, worktree policy, turn snapshots, settings schema, localized entry declarations and artwork | Host controls, Agent hooks and GitHub |
| Desktop | Validated version control controls, scoped RPC transport, installation state and workspace records | Current window and provisioner |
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

## Proposal

Keep `plugins/vcs` as the source of `cherry.git` and build a server-only `@cherrystudio/official-git` archive. Reuse the [distribution contract](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) and [host publication](../../implemented/architecture/2026-12-28-plugin-host-extensions.md). Advertise SDK 1.3 for hosts that support the version control contract. Preserve the existing [Git operations](../../implemented/feature/2026-12-03-git-github-plugins.md) and [shared diff surface](../../implemented/architecture/2026-12-15-host-diff-surface.md).

The package declares the controls it needs, including IDs, order, labels and visibility. The host binds them to its existing extension points, typed operations and events. The server retains the Git executable, filesystem checks and repository decisions. The package can change its configuration and workflow independently within this contract.

## Compatibility and migration

Replace the built-in Git exception and the planned `builtin.vcs.git` rename. Reassign only environments owned by the previous built-in `builtin.vcs` and provisioner `worktree` to `cherry.git`. Preserve the environment ID, path, state and session links. Leave other owners and plugin-private data alone. Keep the existing repositories and worktrees roots. Users install and enable Git again. No old toggle or shortcut authorizes a new package.

## Acceptance criteria

- AC1 — Two clean builds yield the same verified Git archive with the declared identity, server and logo. A host below the SDK floor cannot select it. (verification: packaged artifact)
- AC2 — Only declared controls appear and bind to their publishing owner. Invalid declarations fail and retirement removes the contributions. (verification: renderer and main)
- AC3 — A fresh desktop bundles neither the Git nor the GitHub implementation. The signed catalog offers Git and GitHub independently. Cancelling, installing disabled and enabling Git have distinct visible outcomes. (verification: packaged Electron)
- AC4 — The installed Git provider supports clone, branch selection, working changes, commit and turn diffs, settings and worktree controls. GitHub resolves it when active and retains remote reads without it. (verification: plugin tests and packaged Electron)
- AC5 — An upgraded worktree keeps its path and state under the new owner. Unrelated rows are unchanged. Clearing or uninstalling Git leaves user files intact. (verification: populated SQLite and lifecycle tests)
- AC6 — Restart restores an authorized enabled Git package offline. A disabled or untrusted package contributes no live operations. (verification: packaged Electron and activation tests)

## Risks

A desktop that drops the built-in before a compatible signed release exists leaves users without Git controls. Gate rollout on availability of the reviewed Git package and a GitHub build that recognizes its identity. This change exercises publication locally. Production publication and desktop release remain separate decisions.
