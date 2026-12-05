# Agent Note: 已保存模型被删除时结算不可恢复的 Pi Durable 轮次

Status: implemented

[English](2026-12-05-pi-durable-deleted-model-recovery.md) | 中文

## Problem

此前 Pi Durable 恢复流程会在调用 `Harness.resume()` 前，为每个包含未完成工作的存储根会话构造完整的可执行桌面宿主和 `ModelRuntime`。当某轮次中断后其已保存的模型、提供商或所属智能体被永久删除或不兼容时，桌面准备阶段会在原生恢复执行前直接抛错。这导致轮次无法正常进入终态，`needsRecoveryCheck` 保持开启、产品回复持续卡在 `pending`，用户在切换新模型后重新打开会话时，要么反复触发旧模型缺失错误，要么存在用错误模型静默续跑中断轮次的风险。

## Decision

在准备桌面宿主前按根会话的可执行性分区恢复：

- 通过 `@earendil-works/pi-durable` 补丁扩展 `GenerationTask`、`CompactionTask`、`Harness` 与调度器：在中断或重试恢复期间若模型缺失，通过 `failNoModel()` 快速失败并在 `SubmissionRecord` 上保留 `detail`；同时为 `Harness.abortTask()` 增加可选的 `abortFailure`，使宿主中止任务时记录 `unanswered / no_model` 与 `detail`，且不触发未开始或已中断的工具处理器。
- 让 `readDurableWork()` 忽略休眠的 `queued` 后续输入，追踪按线程区分的 `threadModelRefs`，并在 `@cherrystudio/agent-runtime-pi-durable` 的 `behavior/harness.ts` 中于 `bind()` 阶段安全中止不可恢复的子智能体而不拖垮父根会话。
- 在 `nativeSubmission.ts` 中将原生 `no_model` 结果映射为不可重试的 `model_not_found`（`providerErrorCategory: 'model'`）。
- 在 `DurableBackend` 中检查每个待恢复根会话的可执行性（`inspectDurableRootExecutability` 与 `PiBehaviorHost` 子智能体校验）。不可恢复的根会话无需构造完整桌面宿主或执行工具：先解除行为目标武装、以 `no_model` 中止子树任务（保留已输出的部分回复、已提交的工具结果与 `pi.inbox` 排队后续输入）、冲刷未确认的子线程归档、清理 `recoveryIndex` 状态、将产品 `pending` 回复更新为 `error`，并在无剩余活跃任务时清除 `needsRecoveryCheck`。切换模型打开会话时，会先结算不可恢复的旧轮次，再用新模型建立连接。

## Alternatives considered

- 在恢复期间于 `ModelRuntime` 中用其他模型替身构造执行宿主，使 `Harness.resume()` 继续运行——已否决，因为这会导致用户原中断轮次或待执行工具在未授权的模型上静默续跑。
- 仅在主进程数据库侧强制把回复改为失败或直接清除 `needsRecoveryCheck`——已否决，因为这会丢弃已提交对话历史、部分回复和排队后续输入，也会使原生 SQLite 中的任务和提交记录长期处于非终态。

## Consequences

- 原模型或提供商被删除后，中断轮次会在下次恢复或重开会话时确定性地结算为 `model_not_found`，同时完整保留历史消息、部分回复、已提交工具结果与排队后续输入。
- 共享同一个原生存储中的健康兄弟根会话仍按原样恢复；子智能体模型被删除时仅该子智能体快速失败为 `no_model`，不影响父根会话继续完成。
- 瞬时不可写场景（如 `blockedSessions`、`!canWrite()`、SQLite 读取失败）不会误判为永久终态；仅永久性元数据缺失（`NOT_FOUND`、智能体已删除或与 Pi 不兼容）才会执行终态结算。

## Verification

- Regression — `packages/agent-runtime-pi-durable/tests/unresumableModelRecovery.test.ts`：覆盖 `prepare`、`request`、`retry`、`tools`、`yield` 各阶段下的 `abortTask(..., no_model)`、`failNoModel` 快速失败与 `detail` 保留、`readDurableWork()` 忽略休眠 `queued`，以及子智能体 `{ unavailableModel }` 的隔离结算。
- Regression — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`：覆盖删除模型后的崩溃恢复（`pending` 转 `error` `model_not_found`）、恢复前后切换新模型、排队后续输入保留、共享存储多根隔离、子智能体缺失模型隔离、`/goal` 清理以及瞬时写入保护。
- Regression — `src/main/ai/runtime/piDurable/DurableBackend.retired.test.ts`、`src/main/ai/runtime/piDurable/PiDurableRuntimeDriver.test.ts`、`src/main/ai/runtime/pi/piBehaviorHost.test.ts`：验证已退役后端回收、有效模型预检与子智能体目录回退均保持正常。
