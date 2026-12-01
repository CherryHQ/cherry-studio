# Agent Note: 创建智能体时选择运行时

Status: implemented

[English](2026-12-01-agent-create-runtime.md) | 中文

## 问题

Cherry Studio 2.2.3 的内部反馈中，用户希望创建智能体时能选运行模式，或在创建后切换。原有创建向导统一使用 Pi Durable。 [Issue #25148](https://github.com/CherryHQ/cherry-studio/issues/25148)

## 决策

- 自动创建入口和手动创建向导均提供 Claude、Pi 和 Pi Durable，默认仍为 Pi Durable。运行时选择仅在创建过程中提供。
- `local` 类型的智能体继续通过专用的本地智能体入口创建。该入口提供创建校验所需的运行时绑定，校验要求本地智能体自行持有模型和资源。 [AgentService.ts](../../../../src/main/data/services/AgentService.ts)
- 新控件绑定已有的 `agentType` 表单字段。原有创建命令构造函数将其映射为 `type`。`AGENT_RUNTIME_CAPABILITIES` 继续决定向导步骤、支持的权限模式、模型兼容性和内置工具目录。 [创建命令](../../../../src/shared/ai/agentCreateCommand.ts) · [运行时能力](../../../../src/shared/ai/agentRuntimeCapabilities.ts)

## 考虑过的替代方案

- 固定使用 Pi Durable 能简化向导，用户也就无法选择 Claude 或 Pi。第 68 行写道，智能体继续以 Pi Durable 运行时创建，且不提供运行时选择。创建时可选与这项要求冲突。 [资源自动创建 Spec](../../proposed/feature/2026-11-12-resource-auto-create.md)
- 创建后切换需要为已有会话和运行时专属设置定义兼容规则。编辑弹窗按 edit-pages Spec 继续移除运行时行。该 Spec 第 78 行提出更广的产品方向，即每个智能体使用一个模型且不提供运行时选择。创建时可选与这一方向冲突，如何取舍由维护者决定。 [资源编辑页面 Spec](../../proposed/feature/2026-11-12-resource-edit-pages.md)

## 影响

在同一次创建的草稿中切换运行时，会清空不兼容的模型。已有的默认模型逻辑随后可以填入兼容的默认模型。智能体权限模式不受支持时回退到目标运行时的创建默认值，频道权限覆盖值不受支持时恢复为继承。目标运行时工具目录中不存在的禁用工具项会被清除。浏览器控制和电脑操作的开关设置会保留。切回原运行时时，用户可能需要重新选择模型或设置相关选项。 [创建向导](../../../../src/renderer/components/resourceCatalog/dialogs/create/ResourceCreateWizard.tsx)

## 验证

- AC1 — 第一轮创建界面和向导测试覆盖运行时选择、创建提交和切换运行时时的草稿兼容性，涉及的 3 个文件、81 个测试全部通过。
- AC2 — 第一轮受影响的渲染端调用方测试通过，涉及 6 个文件、45 个测试。
- AC3 — 第一轮共享创建命令测试验证了命令映射，1 个文件中的 9 个测试全部通过。

第一轮 `pnpm typecheck` 退出码为 0，`pnpm i18n:check` 通过。

本 checkout 的 Electron 启动被沙箱拒绝（`sandbox_apply: Operation not permitted`），未进行实机界面验证。
