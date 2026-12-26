# Agent Note: 在两个评审入口查看 GitHub PR 产物

Status: implemented

[English](2026-12-26-github-pr-artifacts.md) | 中文

## Problem

评审者原先需要离开 PR 收件箱或工作区面板，才能阅读附在 PR 上的验证报告。检查日志只能覆盖评审的另一个环节。

## Decision

两个 GitHub.com 入口都只在“产物”标签激活时加载报告。GitHub 插件通过已登录的 CLI 读取 PR 产物接口的全部分页。即使远端有新的推送，插件也会按评审界面所显示的头提交查询。提交未知时使用 GitHub 当前的头提交。GitHub 优先选择匹配的版本，找不到时回退到未关联提交的版本。报告旁显示提交关联信息。

Markdown 沿用 PR 评论的渲染方式。HTML 在禁用脚本并设置严格内容安全策略的沙箱中预览。用户也可以查看源码或在 GitHub 上打开报告。

## Alternatives considered

要求安装发布扩展会给阅读者增加依赖。随 PR 详情一起加载报告会让日常评审依赖预览阶段的 API。

## Consequences

静态预览不支持交互式 HTML 和远程资源。请求失败时可以单独重试。切换 PR 后，忽略上一个目标尚未返回的请求结果。

## Verification

- AC1 — `githubAdapter.test.ts` 验证分页结果、提交关联和仓库校验。
- AC2 — `GitHubInboxAndIssues.test.tsx` 验证按需加载、重试、源码视图、HTML 限制、报告链接和切换 PR 后迟到的响应。
- AC3 — 在 Electron 的 Review PR 中选择带有验证报告的 GitHub.com PR，打开“产物”，对照“源码”核对标题和提交。
