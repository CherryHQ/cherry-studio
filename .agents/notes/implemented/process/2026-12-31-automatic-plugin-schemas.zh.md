# Agent Note: 从受保护的主分支自动发布官方插件 Schema

Status: implemented

[English](2026-12-31-automatic-plugin-schemas.md) | 中文

## Problem

[#31342](https://github.com/CherryHQ/cherry-studio/pull/31342) 合入后，`distribution.json` 已指定 `schema-v1.3.0`，分发仓库却只发布到 `schema-v1.2.0`。CI 生成了构建产物，还要有人手动触发并批准另一个工作流，标签才会公开。所有官方插件共用发布前检查，因此即使某个插件的清单仍引用旧版本，也会被阻塞。

## Decision

以评审通过的 [distribution.json](../../../../packages/agent-plugin-format/src/distribution.json) 中的 `schemaTag` 决定发布版本。在原有发布队列内，受保护的 `main` 更新分发配置或发布工作流时自动检查并补齐标签，发布插件版本前也做同样的检查，覆盖首次上线和漏跑。npm 和签名目录仍遵循 [Changesets 发布决策](2026-12-30-official-plugin-changesets.md)。

在没有分发凭据的环境生成文件。标签已存在时，比对三份公开的 Schema 后复用。标签缺失时，比对两次构建结果并校验两个示例，将同一份快照交给独立作业。只创建一次标签，匿名回读全部五个文件成功后才能继续发布 npm 包。只有首次创建分发仓库的分支需要审批 Schema 初始化操作。

## Alternatives considered

提醒仍可能被忽略。独立发布任务无法保证插件发版时标签已经可用。每次运行都自动升版会让公开地址在未经评审的情况下变化。

## Consequences

版本选错后无法覆盖，须评审并发布新标签。公网回读失败时，npm 发布要等重试成功后才能继续。恢复时不得替换已有标签。

## Verification

- AC1 — `release.test.ts` 校验触发路径和作业依赖。使用临时 Git 仓库执行工作流中的命令，仅变更分发配置时插件列表为空，只增加了一个标签，两个分支均未变化。
- AC2 — `publish.test.sh` 验证漏发后补齐，以及示例变更后复用已有标签。远端不可达、同名分支、契约不同或回读失败均会报错。工作流条件测试确认新标签回读成功前不能发布 npm 包。
- AC3 — `actionlint` 和 GitHub Actions 表达式测试覆盖 PR、只读验证、非受保护分支及审批被拒的情况。本地分发仓库验证空仓库初始化可以在回读失败后重试，但不能用它为已有仓库添加新标签。
