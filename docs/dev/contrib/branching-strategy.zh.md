---
description: 面向 main 分支的贡献分支模型、Pull Request 指南及版本标签管理
---

# 🌿 分支策略

[English](branching-strategy.md) | 中文

Cherry Studio 采用结构化的分支策略，以保证代码质量并简化开发流程。

> **当前模型。** `main` 是所有活跃开发的默认分支——功能开发、重构、优化和缺陷修复均提交至此。

## 主要分支

- `main`：主开发分支

  - 包含最新的开发代码
  - 不允许直接提交——变更必须通过 Pull Request 合入
  - 代码可能包含开发中的功能，未必完全稳定

- `release/*`：发布分支
  - 由 **Pre Release** 工作流基于当前精确的 `main` 头节点创建；常规流程中请勿手动创建
  - 包含已准备好发布的稳定代码
  - 仅接受经过评审的 hotfix 反向移植和发布元数据更新；文档变更继续通过 `main` 进行
  - 在生产部署前经过充分测试

关于 Test Plan 中使用的 `testplan` 分支详情，请参阅 [Test Plan](./test-plan.md)。

## 贡献分支

向 Cherry Studio 贡献代码时，请遵循以下规范：

1. **功能分支（Feature Branches）：**

   - 从 `main` 分支创建
   - 命名格式：`feature/issue-number-brief-description`
   - 向 `main` 提交 PR

2. **缺陷修复分支（Bug Fix Branches）：**

   - 从 `main` 分支创建
   - 命名格式：`fix/issue-number-brief-description`
   - 向 `main` 提交 PR

3. **文档分支（Documentation Branches）：**

   - 从 `main` 分支创建
   - 命名格式：`docs/brief-description`
   - 向 `main` 提交 PR

4. **热修复分支（Hotfix Branches）：**

   - 从 `main` 分支创建
   - 命名格式：`hotfix/issue-number-brief-description`
   - 使用 `hotfix: <description>` 或 `hotfix(<kebab-case-scope>): <description>` 格式的 PR 标题
   - CI 会根据精确的标题语法同步必需的 `hotfix` 标签；对于面向用户的修复，请在 PR 模板的 `release-note` 围栏内分别填写恰好一行英文和一行中文的发布说明，否则填写 `NONE`
   - 向 `main` 提交 PR

5. **发布分支（Release Branches）：**
   - 仅由 **Pre Release** 基于已验证的精确 `main` 头节点创建
   - 命名格式：`release/v<semantic-version>`
   - 用于版本发布前的最终准备工作
   - 仅接受经过评审的 hotfix 反向移植和发布元数据更新；文档变更继续通过 `main` 进行
   - 从此分支构建并打发布标签，绝不能从 `main` 执行
   - 满足精确 hotfix 标题格式的开启中 PR 会自动添加 `hotfix` 标签；合并后，只要最高语义化版本的发布分支比所有已发布版本更新，即使其草稿尚未创建，也会生成反向移植 PR，且提供的任何双语说明都会经过校验并应用
   - 仅在反向移植 PR 的 PR CI 通过后再合并该 PR，等待所产生发布分支头节点的 push CI 通过，然后重新构建草稿发布
   - 解决自动报告的任何反向移植失败时，切勿将整个 `main` 合并到发布分支中
   - 发布 GitHub Release 时，会将发布元数据增量应用到最新 `main` 并开启一个仅含元数据的同步 PR
   - 使用精确标题 `chore(release): sync v<version> metadata`（仅可附带 GitHub 可选的 PR 编号后缀）压缩合并（squash）该元数据 PR，并在 squash 提交正文中单独保留一行 `release-metadata-boundary: v<version>`
   - 按照[发布工作流操作手册](./release-workflow.md)准备、构建、热修复、发布并同步版本

## 工作流示意图

![](https://github.com/user-attachments/assets/61db64a2-fab1-4a16-8253-0c64c9df1a63)

## Pull Request 指南

- 活跃开发（功能开发、重构、优化和缺陷修复）均合入 `main`
- 提交前确保你的分支已同步最新 `main` 变更
- 在 PR 描述中包含相关的 Issue 编号
- 确保所有测试通过且代码符合我们的质量标准
- 在 PR 描述中链接所测提交对应的[验证 PR Artifact](../../../.agents/skills/verification/SKILL.md#publish-pr-verification)。对于用户可见变更，请附上变更前后的截图或视频；对于性能改进，请附上性能测量数据。

## 版本标签管理

- 主版本发布：v1.0.0、v2.0.0 等
- 功能版本发布：v1.1.0、v1.2.0 等
- 补丁版本发布：v1.0.1、v1.0.2 等
- 在草稿处于活跃状态期间合并的修复，沿用该草稿现有的版本标签。正式发布后，后续修复应以更高的下一个语义化版本发布，通常为下一个补丁版本（例如在 `v1.0.1` 之后发布 `v1.0.2`）；切勿单独创建 `v1.0.1-hotfix` 标签。
