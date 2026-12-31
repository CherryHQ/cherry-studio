# Agent Note: 从 main 为官方插件发布签名

Status: implemented

[English](2026-12-31-official-plugin-main-deployment.md) | 中文

## 问题

[#31350](https://github.com/CherryHQ/cherry-studio/pull/31350) 合并后，npm 接受了 GitHub 1.1.1。[签名作业](https://github.com/CherryHQ/cherry-studio/actions/runs/52907673119/job/163798464740)通过了工作流的主分支条件，但 GitHub 在部署时检查的是 `refs/pull/31350/merge`，因此拒绝部署。

## 决策

从受保护的 `main` 分支推送触发发布。为落实 [Changesets 发布决策](../process/2026-12-30-official-plugin-changesets.md)，核对推送的 SHA 是否与本仓库 `changeset-release/main` PR 合入本仓库 `main` 的提交完全相同。

若发布中断，通过人工审批后[从 main 补签](../../../../docs/dev/references/plugin/publishing.md#release-order)。先核实原版本 PR 和合并提交在主分支上的历史，再在没有发布凭据的环境中构建该提交。当前工作流核对清单，逐字节比对重建产物与 npm 归档，随后把原始源码 SHA 签入目录。

## 考虑过的替代方案

允许 PR 引用进入签名环境会扩大访问范围。重跑原任务仍会使用被拒绝的部署引用。

## 后果

查询失败时停止发布。补签无法创建 npm 版本或授予执行权限。常规发版仍只需合并已评审的版本 PR。

## 验证

- 回归 — `publish.test.sh` 核对合并身份，拒绝无关历史，并验证 npm 归档缺失或内容不同时停止补签。归档相同的重试保留原签名目录。
