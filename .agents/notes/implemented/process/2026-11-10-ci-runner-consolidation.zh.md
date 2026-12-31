# Agent Note: 九台 runner 的 CI 执行策略

Status: implemented

[English](2026-11-10-ci-runner-consolidation.md) | 中文

## Problem

完整 CI 计划会分配十二台重任务 runner。main/preload 的三个分片和 renderer 的五个分片重复准备依赖，并占用其他运行需要的并发容量。五台方案的一轮测试中，合并的 main/packages 耗时 12 分 21 秒；更早一轮完整测试中，未分片的 renderer 耗时 23 分 53 秒。八台方案中，未分片的 main/preload 仍超过十分钟。当前目标是在节约二十台共享 runner 容量的同时，将执行时间控制在约十分钟。

## Decision

同仓库开发 PR 仅改动渲染层页面、组件或钩子及配套翻译和文档时，作者在创建或更新 PR 前按[贡献指南](../../../../CONTRIBUTING.md)对实际父分支运行本地测试。评审者核查最新提交的证据。这样可以减少排队，但本地结果无法证明合并后的集成行为。fork、发布目标和跨范围变更仍按原计划测试。开发分支手动 CI 默认按合并基点做增量验证，可选择全量。独立的渲染层汇总任务在 PR 和手动增量运行中跳过，通用门禁仍检查渲染层结果。

使用七个 Linux job：基础检查、两个 main/preload 分片、package 测试，以及三个 renderer 分片。完整 CI 计划还包括三个轻量的分类与汇总 job，以及 Linux、Windows Server 和 Windows 11 上的[必需 Sandbox 矩阵](../../implemented/testing/2026-10-19-sandbox-windows-ci.md)。packages 不分片；main/preload 和 renderer 使用 Vitest 内置分片，并关闭 fail-fast。

独立运行选中的 main/preload 和 package 测试组，彼此无需等待，也不会因另一组失败而被跳过。依赖安装成功后，标记该 job 的 workspace 导出已准备完成，验证流程据此跳过重复的 postinstall 构建。本地未准备环境的验证和原生 SQLite 准备保留现有行为。

在分配重任务 runner 前，先在分类 job 中检查工作流语法和格式。从仓库 manifest 获取精确的格式化工具版本，不安装 workspace 依赖。计划生成或预检失败仍会让必需门禁失败。保留只读耗时采集脚本供按需分析；CI Performance 的自动执行通过仓库 Actions 设置停用。

PR 和 `main` 推送执行计划选中的静态检查和仓库校验。需云端测试的 PR 选中 lint 时，增量 Vitest 测试与静态检查并行。[验证流程](../../../../scripts/validation/README.md#ci)根据合并提交与其第一父提交之间的 diff 决定分片数。各分片自行准备 workspace，`general-test` 要求整个矩阵通过。北京时间 02:17 的 Nightly CI、手动全量运行和每次 `release/v*` 推送都运行所有 Linux 测试项目。通用原生契约按需在本地 macOS 或 Windows 上运行 `pnpm check --all --group platform`。发布门禁要求对应发布分支及提交的推送 CI 通过。保留测试清单、worker 限制，以及 `basic-checks`、`general-test`、`render-test` 门禁。跳过全量测试任务时，后两个门禁仍验证计划。

GitHub 可以替换 `main` 推送并发组中的待运行任务。[累计静态检查计划](../../../../scripts/validation/README.md#ci)以已验证通过的祖先提交为基准，后续仅修改文档的推送仍会检查被替换推送中保留的源码改动。首次运行以及无法确认可信基准的运行会执行全量静态检查。

上游仓库的定时 CI 失败并发现代码回归时，使用 [Nightly CI Repair](../../../../.github/workflows/nightly-ci-repair.yml) 修复。Claude 以只读仓库权限读取准确的失败提交和对应运行尝试的日志。Claude 报告针对性检查通过，且 `main` 仍指向失败的提交时，由独立任务发布补丁。发布任务拒绝修改 GitHub 自动化配置的补丁，并创建带签名提交的 PR 供审核。

将生成的文档来源索引视为文档。本地计划继续为原生、混合和基础设施改动判断平台验证范围。托管平台验证选择 Sandbox 矩阵并由必需门禁校验。

本决策仅取代[验证提案](../../implemented/process/2026-10-01-ci-and-local-validation.md)中 main/renderer 的初始分片基线。

## Alternatives considered

- 保留五台或八台重任务 runner：环境准备较少，但合并的 main/packages、renderer 或未分片的 main/preload 仍超过执行时间目标。
- 使用七台重任务 runner，将 renderer 分成两片：根据未分片的实测耗时，预计难以为十分钟目标留足余量。
- 保留十二台重任务 runner：单个测试 job 更短，但会额外重复三次环境准备。
- 只要 package 改动就跳过原生 job：无法区分可移植协议与文件系统或原生适配器。仅豁免已检查的三个可移植源码目录，其配置及原生消费者仍采用保守选择。

## Consequences

完整 CI 中，每个 Linux job 复用已成功完成的 workspace 准备。完整运行移除通用 macOS job，Windows Server 仅运行 Sandbox 契约。预检通过前不会分配测试 runner。分片数量是用于验证目标的初始分配，不代表已实测保证十分钟。托管 CI 的耗时测量必须区分排队时间、缓存状态、准备和测试执行。

## Verification

- Regression — `scripts/__tests__/validationWorkflow.test.ts` 约束七台通用 Linux runner 并保留 Sandbox 矩阵，确保 package 测试组完整运行、两个 main/preload 分片和三个 renderer 分片均被覆盖、汇总门禁正确处理失败、预检失败被正确处理，并且仅在依赖安装成功后写入准备标记。
- Regression — `scripts/__tests__/validationPlan.test.ts` 确保已准备和未准备的 workspace 都完整执行选中的测试组，并保留原生 ABI 准备。
- Regression — `scripts/__tests__/validationPlan.test.ts` 和 `scripts/__tests__/validationWorkflow.test.ts` 复现文档索引回退问题，并验证可移植改动保留 Linux 消费者覆盖，本地计划仍能识别原生范围，缺失 Linux job 会导致必需门禁失败。
- Regression — `scripts/__tests__/validationWorkflow.test.ts` 验证 PR 中较早提交的源码改动仍会触发静态检查，main 推送缺少比较基准时回退到全量静态检查，以及每次发布分支推送、Nightly 和手动全量运行均覆盖所有 Linux 测试项目。
- Regression — `scripts/__tests__/validationWorkflow.test.ts` 在浅克隆中回放三次主干推送。最后一次只修改文档的推送仍会选中之前的源码改动，被取消、来自旧策略、不完整或不属于当前历史的基准会回退到全量静态检查。
- Regression — `scripts/__tests__/validationWorkflow.test.ts` 用真实的 Git diff 验证两处分片阈值，并确认需要云端测试的 PR 会因增量测试未通过或缺失而被拦截。
- Regression — `scripts/__tests__/release-workflow.test.ts` 验证即使提交 SHA 相同，`main` 上的成功运行也无法满足发布门禁。
- Regression — `scripts/__tests__/validationWorkflow.test.ts` 验证修复流程的触发条件，并在临时 Git 仓库中应用补丁，确保发布任务会阻止基准过期或修改 GitHub 工作流的补丁。
