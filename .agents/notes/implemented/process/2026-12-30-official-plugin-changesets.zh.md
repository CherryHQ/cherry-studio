# Agent Note: 合并 Changesets 版本 PR 后发布官方插件

Status: implemented

[English](2026-12-30-official-plugin-changesets.md) | 中文

## 问题

Git 和 GitHub 发布 1.1.0 时，私有工作区的版本仍是 0.0.1。[#31234](https://github.com/CherryHQ/cherry-studio/pull/31234) 的 GitHub 概览改动合入 main 后没有对应的待发布记录。维护者需要逐个触发发布，分别审批 npm 和目录作业。[发布 Git 时](https://github.com/CherryHQ/cherry-studio/actions/runs/52765765294)，npm 接受归档数分钟后，公开地址才可访问。强制再次下载会推迟上架，还可能在版本已无法覆盖时导致发布流程失败。

## 决策

沿用现有的 Changesets 版本 PR，由合并这个 PR 的人决定发版。作者在 changeset 中指定插件私有工作区，选择语义化版本增量并填写中英文说明。凡是改动插件运行代码或构建入口的 PR，都须为该插件附上 changeset。仅修改测试或文档时无需发版。版本 PR 同步更新工作区版本、`plugin.json` 和两份版本历史。仅升级明确指定的插件。普通工作区仍走原有发布流程。官方插件只将经评审的归档发布到 npm。

当本仓库的 `changeset-release/main` PR 合入受保护的 `main` 时，根据这次合并选出升版的插件，从该合并提交构建。校验公开 Schema、目录检查点和宿主固定的公钥。在没有发布凭据的环境中独立构建两次。仅当产物相同时，附带来源证明发布同一份归档，随后将它的摘要和长度签入最新目录。目录更新串行执行。npm 发布成功后无需立即从公网下载。重试遇到已发布的版本时，只有字节一致才能复用。npm 步骤失败时不更新市场。重跑已完成的发布不会增加签名目录序号。

Schema 写入和手动目录操作须通过 `official-plugin-npm` 前置审批。签名使用 `official-plugin-catalog`。两个环境都只允许从受保护的 `main` 部署。待两个工作流都合入且旧任务都已结束后，按[切换步骤](../../../../docs/dev/references/plugin/publishing.md#configure-release-access)仅移除目录环境的指定审批人。本决策取代[分发契约](../architecture/2026-12-18-official-plugin-distribution-and-server.md)和 [npm 授权决策](../bug-fix/2026-12-30-official-plugin-npm-auth.md)中的手动触发、常规审批和发布后回读要求。源码、凭据范围、签名、安装和执行规则继续生效。[后续提案](../../proposed/process/2026-12-31-automatic-plugin-schemas.md)计划自动发布常规 Schema。

## 考虑过的替代方案

直接发布私有工作区会把源码包发到 npm，缺少官方归档的目录结构。在演练中，给所有私有依赖开启版本管理也会导致无关软件包升版。保留手动触发则需要在评审通过后再次决定是否发布。

## 后果

[更新交付提案](../../proposed/architecture/2026-12-31-official-plugin-update-delivery.md)将 Worker 纳入插件包评审。新签发的审批记录只包含 `live` 决策，自动判定资格仍处于提案阶段。版本 PR、可复现构建、npm 发布和受保护的维护流程继续生效。

市场条目可能比 npm 镜像提前几分钟可见。安装器仍校验签名中的完整性和长度。若推送触发的任务失败，等镜像同步后重跑同一提交。若部署环境拒绝了旧的 PR 任务，请[从 main 补签目录](../bug-fix/2026-12-31-official-plugin-main-deployment.md)。新归档的热切换资格仍需单独评审。回滚任一工作流前，先恢复目录环境的审批。

## 验证

- AC1 — `bash scripts/official-plugins/changesets.test.sh` 验证缺少本次发布记录、仅有继承记录或缺少翻译时均会报错。普通包和插件可同时升版，未选中的私有依赖方保持原版本。
- AC2 — Git 测试仓库覆盖合并后选出零个、一个和两个插件的情况。用 GitHub Actions 表达式库验证工作流会排除来自派生仓库、未合并、分支不符及提交不符的事件。
- AC3 — `publish.test.sh` 在本地分发仓库中模拟 npm 拒绝、镜像延迟、已有版本内容冲突和相同内容重试。只有接受的归档才能上架。
- AC4 — `actionlint` 和工作流条件检查覆盖自动发布、维护审批被拒及 Schema 审批。部署环境的切换单独执行。
