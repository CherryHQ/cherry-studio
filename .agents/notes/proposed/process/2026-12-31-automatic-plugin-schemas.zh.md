# Agent Note: 从受保护的主分支自动发布官方插件 Schema

Status: proposed

[English](2026-12-31-automatic-plugin-schemas.md) | 中文

## Problem

[#31342](https://github.com/CherryHQ/cherry-studio/pull/31342) 合入后，`distribution.json` 已指定 `schema-v1.3.0`，分发仓库却只发布到 `schema-v1.2.0`。CI 生成了构建产物，还要有人手动触发并批准另一个工作流，标签才会公开。所有官方插件共用发布前检查，因此即使某个插件的清单仍引用旧版本，也会被阻塞。

## Proposal

以评审通过的 [distribution.json](../../../../packages/agent-plugin-format/src/distribution.json) 中的 `schemaTag` 决定发布版本。在原有发布队列内，受保护的 `main` 更新分发配置或发布工作流时自动检查并补齐标签，发布插件版本前也做同样的检查，覆盖首次上线和漏跑。npm 和签名目录仍遵循 [Changesets 发布决策](../../implemented/process/2026-12-30-official-plugin-changesets.md)。

在没有分发凭据的环境生成文件。标签已存在时，比对三份公开的 Schema 后复用。标签缺失时，比对两次构建结果并校验两个示例，将同一份快照交给独立作业。只创建一次标签，匿名回读全部五个文件成功后才能继续发布 npm 包。只有首次创建分发仓库的分支需要审批 Schema 初始化操作。

## Alternatives considered

提醒仍可能被忽略。独立发布任务可能和插件发版抢先后顺序。每次运行都自动升版会让公开地址在未经评审的情况下变化。

## Acceptance criteria

- AC1 — 推送到受保护的主分支即可补齐缺失的 Schema 标签，无需手动操作或给插件升版。仅变更 Schema 不会发布 npm 包或签署目录。(verification: unit)
- AC2 — 插件发布流程在发布 npm 包前补齐漏发的标签。重试时复用内容一致的 Schema，标签不动。同名分支、Schema 内容不同或回读失败都会阻止发布。(verification: unit)
- AC3 — PR 和验证任务保持只读。空仓库初始化和手动目录操作仍需审批。(verification: unit)

## Risks

版本选错后无法覆盖，须评审并发布新标签。公网回读失败时，npm 发布要等重试成功后才能继续。恢复时不得替换已有标签。
