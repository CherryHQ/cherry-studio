# Agent Note: 用令牌授权官方 npm 发布

Status: implemented

[English](2026-12-30-official-plugin-npm-auth.md) | 中文

## 问题

[Git 插件首次发布](https://github.com/CherryHQ/cherry-studio/actions/runs/52674314177)通过了目录公钥校验，但使用可信发布时，npm 注册表未能验证新包发布的身份。目录作业按预期没有运行。

## 决策

合并版本 PR 后自动发布的[提案](../../proposed/process/2026-12-30-official-plugin-changesets.md)会调整发版触发方式、审批和 npm 回读时机。

与普通包发布一样，使用 `NPM_TOKEN` 通过 npm 注册表的身份验证。只在受保护的 `main` 上获批的 `official-plugin-npm` 作业中，将它作为 `NODE_AUTH_TOKEN` 传给发布步骤。这只取代[官方分发决策](../architecture/2026-12-18-official-plugin-distribution-and-server.md)中 npm 注册表身份验证的选择。保留来源证明、归档回读，以及独立的目录审批与签名。令牌范围和访问权限见[发布参考](../../../../docs/dev/references/plugin/publishing.md)。

## 考虑过的替代方案

保留可信发布，先注册每个新包再去 npm 配置，或仅在首次发布时使用令牌。前者无法通过现有配置为新包完成首次发布；后者会为同一个工作流引入两条凭据使用路径。

## 后果

维护者必须限制令牌的权限范围并轮换令牌。令牌过期或没有包写入权限时，npm 发布会停止；它不能授权更新目录或对归档签名。

## 验证

- 回归验证 — 在本地注册表测试环境中，无 `NODE_AUTH_TOKEN` 的 npm 请求被拒绝，使用仅在步骤范围内可用的测试令牌时请求成功。Git 和 GitHub 的归档均通过 `publish.test.sh` 的模拟发布和目录回读检查。正式发布仍需要使用已配置的密钥并通过审批。
