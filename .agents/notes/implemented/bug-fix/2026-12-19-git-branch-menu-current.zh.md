# Agent Note: 外部 checkout 后重新校验当前 Git 分支

Status: implemented

[English](2026-12-19-git-branch-menu-current.md) | 中文

## Problem

在 5 秒新鲜度窗口内重新打开 Git 分支菜单，仍然把缓存写入时的分支标为 `Current`，尽管工作树早已通过外部 `git checkout` 切到别的分支；而菜单保持打开时则完全不会重新校验（#28792）。

## Decision

引用缓存始终返回 `shouldRevalidate`，`readList` 在复用新鲜列表快照前先做一次 O(1) 的 HEAD 探测：HEAD 未变就复用缓存扫描，不再额外执行 `for-each-ref`；HEAD 变了则清空快照并只执行一次重扫，把真实 HEAD 标为 `Current`。`BranchList` 在菜单打开期间每 2.5 秒校验一次 HEAD，并在 `focus`/`visibilitychange` 时校验，只有 HEAD 真的变化才调用 `mutate()`；后台校验不再把行替换成加载态。`pinActiveRef` 默认为 `true`，分支磁贴与 worktree 基准选择器显式退出，使它们固定的行跟随真实 HEAD，而不是打开弹窗那一刻的 HEAD。

## Alternatives considered

- 去掉新鲜度窗口，每次打开都重扫：每次打开都要全量扫描引用，会抵消 #28508 引入的预加载复用。
- 用文件系统 watcher 监听 `.git/HEAD`：结果正确，但要为每个工作区挂一个 watcher，而一次廉价的 `git rev-parse --verify HEAD` 就能回答同一个问题。
- 只在菜单打开时校验：能修好重开的场景，但菜单保持打开的情况仍然是旧的，也就是报告里的第二种情形。

## Consequences

打开的菜单每 2.5 秒轮询一次 HEAD。HEAD 未变时复用缓存列表，#28508 的热路径行为保持不变。后台校验不再把行替换成加载态，菜单打开期间不会闪烁。

## Verification

- Regression — `plugins/vcs/src/server/__tests__/gitRefReader.test.ts`：新鲜度窗口内 HEAD 变化会把新分支标为 `Current`，HEAD 未变时复用缓存扫描且不额外执行 `for-each-ref`。
- Regression — `plugins/vcs/src/ui/__tests__/GitBranchStatusPill.test.tsx`：弹窗保持打开时磁贴跟随 HEAD 变化，不再固定在打开时捕获的分支上。
- Regression — `tests/e2e/smoke/gitBranchMenuCurrent.test.ts`：pre-fix 构建在外部 checkout 后失败（`mainCurrent`），本构建在窗口内重开和保持打开两种场景下都通过。
