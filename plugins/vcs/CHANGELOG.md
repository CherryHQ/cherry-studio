# Git release history

English | [中文](CHANGELOG.zh.md)

## 1.2.4

- Commit file and directory replacements safely using a temporary index without leaving unintended deletions staged, and localize partial-replacement conflicts.
- Keep Linux clone target paths case-sensitive so repositories whose checkout directories differ only by case can be cloned at the same time.

## 1.2.3

- Reuse the shared `WorkspaceProgress` type from `@cherrystudio/plugin-sdk` for `CloneProgressUpdate`.

## 1.2.2

- Prioritize the worktree base branch and the remote default branch (`origin/<default>`) when resolving the default comparison target, falling back to the local default branch only when it is strictly ahead of origin or offline. Allow external plugins to provide a non-manual target branch hint without overriding manual selections.

## 1.2.1

- Require host SDK `^1.1.0` in `plugin.json` for `model.generate` support.

## 1.2.0

- Open the native diff from the Changes row in Overview. Hover or focus to see counts by file type. Review a suggested commit message before committing all local changes, and retry a failed push without committing again. Long worktree names now fit on one line in the sidebar.

## 1.1.0

- Keep the current branch in sync across views after a checkout, including when working offline.
- Use the same repository state for branch controls, the worktree badge and the changes view.

## 1.0.0

- Clone repositories and manage branches and worktrees using the local Git installation.
- Inspect changed files and review the changes made during an agent turn.
