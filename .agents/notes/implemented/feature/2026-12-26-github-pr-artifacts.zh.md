# Agent Note: 在两个评审入口查看 GitHub PR 产物

Status: implemented

[English](2026-12-26-github-pr-artifacts.md) | 中文

当前的[制品页签](../../../../plugins/github/src/ui/GitHubPrArtifactsTab.tsx)运行在 GitHub 的隔离 WebView 内。[页面契约](../../../../plugins/github/src/server/pageContract.ts)提供制品读取操作。凭据留在服务端。

[SDK 查询提案](../../proposed/architecture/2026-12-30-github-server-queries.md)计划在验证通过后将完整报告列表从 `ctx.cache` 迁到 `ctx.query`。下文的凭据与版本检查、按需加载、保留上限和部分失败处理规则继续适用。

## Problem

评审者原先需要离开 PR 收件箱或工作区面板，才能阅读附在 PR 上的验证报告。检查日志只能覆盖评审的另一个环节。

## Decision

两个 GitHub.com 入口都只在“产物”标签激活时加载报告。GitHub 插件通过已登录的 CLI 读取 PR 产物接口的全部分页，同时查询评审界面所显示提交的版本，以及每份产物最新保留的版本。匹配当前评审提交的报告优先显示，其余产物各显示一次。关联其他提交的报告会标明“其他提交”和 SHA。评审提交未知时，插件使用 GitHub 当前的头提交选择版本。

Markdown 沿用 PR 评论的渲染方式。HTML 在禁用脚本并设置严格内容安全策略的沙箱中预览。用户也可以查看源码或在 GitHub 上打开报告。

插件 Server 在 `ctx.cache` 中最多缓存十份完整的报告列表，包括空结果。隔离页面共用这些结果和进行中的请求。部分查询失败时不写入缓存。两个入口都在展示缓存前，通过本地 GitHub CLI 核对当前凭据，并按凭据、主机、仓库、PR 编号和头提交 SHA 区分缓存。凭据只保留在服务端。两分钟内返回时复用已有列表或共用尚未结束的请求。两分钟后重新请求，已挂载的页签仅保留当前凭据和提交对应的视图。由于同一提交也能补发报告，用户可随时手动刷新。提交未知时跳过缓存。

## Alternatives considered

要求安装发布扩展会给阅读者增加依赖。随 PR 详情一起加载报告会让日常评审依赖预览阶段的 API。

## Consequences

静态预览不支持交互式 HTML 和远程资源。任一路查询失败时，仍可查看已取得的报告并重试。部分结果可以补充当前显示的列表，但不会覆盖完整缓存。当前提交查询失败时，无法断定该提交没有报告。刷新失败时，原有列表和提交信息仍可见。

账号重置时，收件箱关闭旧账号的 PR 标签，已打开的工作区面板先重新获取详情，再加载报告。离开产物页会取消提交 SHA 未知的请求。SHA 已知的请求可以继续完成，供之后访问复用。迟到的响应不会替换新目标的报告。

## Verification

- AC1 — `githubAdapter.test.ts` 验证分页结果、提交关联和仓库校验。
- AC2 — `GitHubInboxAndIssues.test.tsx` 验证按需加载、重试、源码视图、HTML 限制、报告链接和切换 PR 后迟到的响应。
- AC3 — 在 Electron 的 Review PR 中选择带有验证报告的 GitHub.com PR，打开“产物”，对照“源码”核对标题和提交。
- AC4 — `GitHubPrRightPanel.test.tsx` 验证缓存复用、切换提交或账号、取消请求、部分结果和后台刷新失败后的重试。
