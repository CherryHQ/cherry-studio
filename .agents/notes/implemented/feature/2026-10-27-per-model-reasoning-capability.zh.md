# Agent Note: 模型级 reasoning 能力覆盖

Status: implemented

[English](2026-10-27-per-model-reasoning-capability.md) | 中文

## Problem

[Issue #22726](https://github.com/CherryHQ/cherry-studio/issues/22726) 汇集了多类跨模型与执行路径的 reasoning 故障：拒绝 `max`、拒绝 `minimal` 或 `high`、仅接受稀疏档位集合，以及记录到 `low` 后服务端却拒绝 `none`。模型名称、预设绑定或官方 API URL 都不足以单独确定部署实际接受的契约；例如 [GPT-6.1 Sol 文档](https://developers.openai.com/api/docs/models/gpt-6.1-sol) 明确声明支持 `max`，同时另行规定工具调用必须走 Responses。

此前 `user_model.reasoning` 把注册表推断元数据与用户状态混在一起，模型 CRUD 未提供推理能力覆盖，模型读取与请求构造分别解析支持集合，自定义参数与 Gateway 提取也可能静默覆盖生成的 reasoning 字段。

## Decision

### 存储、Schema 与 DataApi 边界

- 通过迁移 `0060_dazzling_quasimodo.sql` 为 `user_model` 新增可空 JSON 列 `reasoning_overrides`（Drizzle 字段 `reasoningOverrides`），已有行保持 `null`，使 `user_model.reasoning` 仅承担推断元数据。
- 在 `src/shared/data/types/reasoningOverrides.ts` 中使用 Zod 4 可辨识联合类型与 `.strictObject()` 派生 TypeScript 类型：仅允许 `openai-chat-completions`、`anthropic-messages` 与 `google-generate-content` 在端点作用域配置各自兼容 `shape`，模型作用域与 `openai-responses`、`ollama-*` 禁止 `shape`；`ConcreteReasoningEffortSchema` 排除 `none`/`auto`；`auto` 仅 `{ mode: 'effort', effort }` 分支携带目标档位；持久化类型不含 `null` 重置标记。
- 在 `src/shared/data/api/schemas/models.ts` 与 `src/main/data/services/ModelService.ts` 实现 `patchReasoningOverrides` 增量补丁（省略表示继承、`null` 表示清除），在同步 `withWriteTx` 内基于最新行合并并校验所有已启用端点。
- 目录刷新、reconcile 与默认设置迁移时完整保留显式覆盖（`ModelService`、`src/renderer/utils/model/reconcile.ts`、`AgentService`）；当模型或端点变更导致已有覆盖不兼容时，保留原值并通过 `reasoningConfigurationError` 暴露错误。

### 解析、序列化与运行时路由

- 在 `src/main/data/services/utils/modelReasoning.ts` 实现覆盖解析并接入 `ProviderRegistryService.resolveReasoningProfile`（已列入 `scripts/lint/transaction-boundary.mjs` 白名单），通过 `projectRuntimeReasoning` 投影运行时 `Model.reasoning`，可执行 wire descriptor 始终停留在 provider-registry/main 边界内。
- 在 `src/shared/ai/reasoning.ts` 与 `src/main/ai/utils/reasoningSerializers.ts` 统一处理档位集合、单步 `effortMap`、最近档位回退、`offEnabled`/`auto`/`sendParameters: false` 与预算裁剪；启用覆盖且选择 `default` 时，会先应用 `model.userDefaultReasoningEffort` 再投影档位。
- 在 `src/main/ai/utils/reasoningParameters.ts` 与 `src/main/ai/runtime/aiSdk/params/buildAgentParams.ts` 对启用覆盖的请求强制校验冲突：`model.customParameters` 与 `callOverrides.providerOptions` 中的冲突字段会直接指出具体字段与来源并报错，而非静默合并覆盖。
- 在 `src/main/features/apiGateway/prepareGatewayMessage.ts` 与 `src/main/features/apiGateway/utils/reasoning.ts` 接通 Gateway（覆盖 HTTP 代理与 Pi Durable 的 `objectStream` 传输）：透传数值 `budget`，优先消费内部 `REASONING_SELECTION_HEADER` 或 `agentContext.reasoningEffort`，并在启用覆盖时跳过冲突的 `extractProviderOptions`。
- 更新 `claudeCode`（`agentSessionWarmup.ts`）与 `piDurable`（`piConnectionSignature.test.ts`）连接签名以感知 `reasoningOverrides` 变更；对无法承载覆盖的直连 `external-cli` 路由在发起前明确报错，避免静默忽略。

### 编辑器界面、本地预览与诊断

- 在 `src/shared/ipc/schemas/provider.ts`、`src/main/ipc/handlers/provider.ts` 与 `src/main/ai/utils/reasoningPreview.ts` 新增只读本地草稿预览 IPC，不落盘且不发外部请求。
- 基于 `@cherrystudio/ui` 与 `useModelById` 在 `EditModelDrawer.tsx` 和 `ModelReasoningFields.tsx` 实现本地化“推理配置”面板，展示字段来源与继承状态、按字段/端点/全部重置、端点级高级格式选择以及本地请求片段预览，并通过 `pnpm i18n:check` 全部 15 万余条翻译校验。
- 在 `buildAgentParams.ts` 记录脱敏的 `Resolved model reasoning override` 结构化日志，区分用户请求选择与最终编码字段且不输出凭据或自定义 URL；同步更新 [reasoning-control.md](../../../../packages/provider-registry/docs/reasoning-control.md) 等参考文档。

## Alternatives considered

- **全局禁用 `max` 或仅按预设恢复档位**：已否决。实际端点支持受部署差异影响，预设与域名不能准确代表契约，全局裁剪会误伤正常支持 `max` 的端点。
- **复用 `user_model.reasoning` 存储用户编辑**：已否决。目录刷新和 reconcile 无法区分推断能力与用户显式意图。
- **开放任意 JSON 模板或暴露全部 12 种内部 wire 变体**：已否决。保留受限的端点兼容格式、结构化参数以及内部托管的 `adaptive-always`/`adaptive-between-tools` 策略即可覆盖需求。
- **用全可选 DTO 统一承载存储、Patch 与预览**：已否决。无法在编译期和 strict schema 边界阻止跨协议组合、无效重置标记或孤立 `auto.effort`。

## Consequences

- 未配置 `reasoningOverrides` 的模型与端点完全保留上游默认能力（含 `max`）、自定义参数优先级及 Responses 摘要行为。
- 启用覆盖的 `claudeCode` `external-cli` 直连路由会在启动前直接失败报错，而走 Gateway 的会话与代理请求完整生效。
- 合并 `origin/main` 后的自动化单测、类型检查、迁移与文档/i18n/lint 检查均已通过；合并后的 Electron 界面前后对比截图与 PR 验证产物仍待标记 Ready 前补充。

## Verification

- AC1 — 合并后 `pnpm test:main`（`ProviderRegistryService.test.ts`、`reasoningOverrides.test.ts`、`buildAgentParams.test.ts`）确认未覆盖的 `gpt-6.1-sol` 保留 `max`，显式配置 `max` 时不降档直接输出 `max`。
- AC2 — 合并后 `pnpm test:main`（`reasoningOverrides.test.ts`、`buildAgentParams.test.ts`）与 `pnpm test:renderer`（`reconcile.test.ts`）确认限制到 `xhigh` 时按 `xhigh` 展示并发送 `max`、稀疏 `low/high/max` 不会发送 `medium` 且不改写已存意图。
- AC3 — 合并后 `pnpm test:main`（`ModelService.reasoning.test.ts`、`reasoningOverrides.test.ts`）与 `pnpm test:shared`（`reasoningOverrides.test.ts`）确认模型/端点优先级、互不覆盖的跨端并发 patch、`withWriteTx` 失败回滚及各作用域 `null` 重置。
- AC4 — 合并后 `pnpm test:main`（`buildAgentParams.test.ts`、`reasoningOverrides.test.ts`、`proxyStream.stream.test.ts`、`objectStream.startup.test.ts`、`piConnectionSignature.test.ts`、`agentSessionWarmup.test.ts`）捕获全部 7 组端点兼容格式及两个 `chat-template` 开关的 HTTP 请求体且无旧格式残留，验证 Gateway/Pi 透传及 `external-cli` 直连前置拒绝。
- AC5 — 合并后 `pnpm db:migrations:check` 与 `pnpm test:main`（`ModelService.reasoning.test.ts` 使用 `setupTestDatabase()` + `replayMigration('0060_dazzling_quasimodo')`）确认存量行初始化 `reasoning_overrides` 为 `null` 且在目录刷新/重置后保持正确；合并前本地 Electron 验证曾确认重启留存，合并后 Electron UI 验证仍待 Ready 前补充。
- AC6 — 合并后 `pnpm test:main`（`reasoningOverrides.test.ts`、`reasoningSerializers.test.ts`）、`pnpm test:shared`（`reasoningBudget.test.ts`）与 `pnpm test:renderer`（`ModelSpeedControl.ui.test.tsx`）验证 Default/Off/Auto 语义、启用覆盖下 `userDefaultReasoningEffort` 生效、开关模型、空列表、`sendParameters: false`、`minimal`/`ultra` 及最近档位平局逻辑。
- AC7 — 合并后 `pnpm test:main`（`ProviderRegistryService.test.ts`、`ModelService.test.ts`、`buildAgentParams.test.ts`、`proxyStream.stream.test.ts`、`reasoningSerializers.test.ts`）确认无覆盖模型完整保留注册表能力、`customParameters`、Responses 摘要与现有路由。
- AC8 — 合并后 `pnpm test:renderer`（`EditModelDrawer.test.tsx`、`useModel.reasoning.test.ts`）、`pnpm test:main`（`reasoningOverrides.test.ts` `previewModelReasoning`）与 `pnpm i18n:check` 验证编辑区多语言控件、端点格式限制、校验报错与无副作用预览；合并后 Electron 界面前后截图仍待 Ready 前补充。
- AC9 — 合并后 `pnpm test:shared`（`reasoningOverrides.test.ts`）与 `pnpm test:main`（`reasoningOverrides.test.ts`）确认单步 `effortMap`、越界或映射到 `none` 的拦截，以及预览和追踪日志分别保留原始请求 `selection` 与映射后字段使 `low` 不会变成 `none`。
- AC10 — 合并后 `pnpm test:main`（`reasoningOverrides.test.ts`、`proxyStream.stream.test.ts`）与 `pnpm test:shared`（`reasoningBudget.test.ts`）验证预算存储与裁剪、Gateway 数值 `thinking.budget_tokens` 保留及 `budget` 下界大于输出上限时的发送前拒绝。
- AC11 — 合并后 `pnpm test:main`（`buildAgentParams.test.ts`、`reasoningOverrides.test.ts`、`proxyStream.stream.test.ts`、`objectStream.startup.test.ts`）确认开启覆盖时拒绝冲突的 `model.customParameters` 与 `callOverrides.providerOptions`、保留等价或无关参数，并跳过冲突的 Gateway 提取路径。
- AC12 — 合并后 `pnpm test:main`（`piConnectionSignature.test.ts`、`agentSessionWarmup.test.ts`、`reasoningOverrides.test.ts`）与 `buildAgentParams.ts` 确认覆盖变更触发下一轮连接重建而不影响在途请求，并记录无凭据/URL 且不自动重试 400 的安全日志。
- AC13 — 合并后 `pnpm typecheck:node` 与 `pnpm typecheck:web`（覆盖 `src/shared/data/types/__tests__/reasoningOverrides.typecheck.ts` 全部 `@ts-expect-error` 反例）、`pnpm test:shared`（`reasoningOverrides.test.ts`、`modelsReasoning.test.ts`）及 `pnpm test:main`（`ModelService.reasoning.test.ts`）验证编译期、Schema 与合并后运行时约束。
