# Agent Note: 避免 Agent 上下文被缓慢的 GitHub 状态查询阻塞

Status: implemented

[English](2026-12-25-github-agent-context-cache.md) | 中文

## Problem

`collectAgentPluginContext` 对所有 `agent.context.provide` handler 最多等待 1500 ms。GitHub 插件 provider 在每次构建 prompt 时都会同步调用 `adapter.getWorkspaceStatus(workspacePath)`。在这台机器上，该查询会顺序执行 `gh auth status`（约 1.22 s）和 `gh pr view ... --json ...`（约 1.40 s），在 provider 返回前就超过了 1500 ms 预算。adapter 的 workspace status 缓存也只有 5 s（`AUTH_CACHE_TTL_MS` 为 15 s），而 Agent turn 间隔通常为几秒，因此查询经常处于冷启动状态。结果每个 Agent turn 都会记录 `Agent context from plugin "builtin.github" timed out` 并返回 `null`，当前 PR 摘要没有进入 prompt。

## Decision

让 GitHub Agent context provider 采用 cache-first 和 stale-while-revalidate：

- 按 workspace 和设置身份（`githubHost` 与 `ghExecutablePath`）缓存规范化后的 `AgentContextItem`，fresh 时间 60 s，stale 时间最多 10 分钟。
- fresh 缓存立即返回。stale 缓存立即返回并启动一个去重的后台刷新；首次无缓存查询最多等待 400 ms 以兼顾快速本地结果，之后返回 `null`，刷新继续异步执行。
- 后台刷新将 hook signal（携带插件激活生命周期）与独立的 30 s 超时组合使用。由于 provider 在短预算内返回，hook deadline 会在刷新完成前被清除；刷新不会因 prompt 完成而取消，但插件停用时仍会中止。
- provider 缓存 key 包含 adapter 缓存身份（`getCacheIdentity`），在账号切换、清空缓存和 adapter mutation 时变化，避免跨账号或 Clear Cache 后复用旧 PR 摘要。
- 当刷新返回 `prError` 时，保留之前可用的摘要，而不是缓存 `null` 条目。
- 将 adapter 的 workspace status 和 auth 缓存 TTL 提升到 30 s，减少后台刷新期间的重复 `gh` 调用。

## Alternatives considered

- 提高 `PLUGIN_CONTEXT_TIMEOUT_MS`：仍然会让每个 Agent turn 被 `gh` 延迟阻塞，慢网络下仍可能超时。
- 只提高 adapter TTL：冷启动查询仍会超过 1500 ms 并被 hook 超时丢弃。
- 增加 per-plugin 超时：只会延迟 prompt 构建，不能避免重复网络开销。
- 关闭 GitHub context 注入：直接移除功能，而不是修复延迟。

## Consequences

新 workspace 的第一个 turn 可能在后台刷新完成前没有 PR 摘要，后续 turn 会使用缓存。刷新失败时，之前加载的 PR 摘要最多可以在 stale 窗口内保留 10 分钟。缓存按 provider 实例、设置身份和 adapter 缓存身份隔离，因此修改 host 或 `gh` 可执行文件路径、切换账号、清空缓存或 adapter mutation 都会使旧数据失效。

## Verification

- Regression — `agentContext.test.ts`：首次慢查询在短预算内返回 `null`，下一 turn 直接拿到缓存 PR 摘要且不再次调用 `getWorkspaceStatus`。
- Regression — `agentContext.test.ts`：stale 条目立即返回，同时只运行一次后台刷新，刷新完成后返回新条目。
- Regression — `agentContext.test.ts`：覆盖缓存身份变化、设置变化、`prError` 保留旧摘要以及 hook signal 中止传播。
- Regression — `agentContext.test.ts`：禁用 `agentInjectContext` 时完全跳过查询。
- Regression — `githubAdapter.test.ts`：host Clear Cache 和账号切换会使 provider 缓存失效；现有 PR context、auth 缓存和 workspace status 行为保持通过。
