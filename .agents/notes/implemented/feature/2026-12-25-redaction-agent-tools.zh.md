# Agent Note: 让 Cherry Studio 和 ACP 智能体操作脱敏设置

Status: implemented

[English](2026-12-25-redaction-agent-tools.md) | 中文

## 问题

用户希望智能体开启脱敏，并查看本周的脱敏次数。Cherry 助手能给出设置页链接，但普通智能体和第三方 ACP 智能体缺少共同的操作接口。把审计样本返回给模型还可能暴露用户想保护的内容。

## 决策

通过[内置组件](../architecture/2026-12-18-builtin-agent-components.md)向桌面交互式智能体提供三个 MCP 工具，同时支持能接收会话级 MCP 服务器的 [ACP 客户端](../../../../docs/dev/references/ai/local-agent-runtime.md)。两条路径都调用主进程的同一组[隐私脱敏](../../proposed/feature/2026-12-23-privacy-redaction.md)操作，设置页无需打开。

- `redaction_status` 返回总开关、各层开关、本地模型就绪状态、本地模型豁免开关、失败策略、保留天数，以及自定义规则、白名单条目和豁免项的数量。
- `redaction_overview` 返回近 7 天或 30 天的数字统计。查询范围以当前保留期为限，并返回实际统计天数。
- `redaction_update` 支持部分修改 `enabled`、`layers`（`secrets`、`rules`、`localModel`）、`exemptLocalModels`、`failureMode` 和 `retentionDays`，至少指定一项。即使开启自动批准，Cherry 仍会逐次请用户确认写入。确认后将改动合入最新偏好设置，保留其余字段并返回生效状态。本地模型未就绪时拒绝开启对应层。

ACP 使用单独的会话级 MCP 授权，独立于浏览器自动化。遵循[运行时共享规则](../architecture/2026-12-23-desktop-runtime-sharing.md)，会话结束后撤销授权。调用时检查组件和会话权限。工具结果不包含原文、预览、规则内容、标识符、服务商名称和内部错误。管理单项例外、查看原文、安装模型和清空历史仍由用户在界面操作。

## 考虑过的替代方案

- 页面自动化需要可见窗口，也会让智能体接触审计详情。
- 通用设置写入工具允许调用方修改无关偏好。限制可修改的字段也便于用户核对批准请求。

## 后果

Pi 可通过 `tool_search` 发现工具。ACP 客户端需要注册会话级 MCP 服务器。跨会话共享注册信息的客户端在获得授权后需要独立进程。关联频道的会话和封闭环境中的会话无法访问这些操作。无人值守时无法执行。

关闭保护或选择 `fail-open` 可能导致后续请求暴露敏感内容。审批卡片会显示拟修改的字段。本地审批消息记录用户决定，执行结果另行返回客户端。即使客户端缓存了工具列表，禁用组件也会撤销权限。

## 验证

- AC1 — `builtinAgentCapabilities.test.ts` 验证了 Pi Durable 和 Claude Code 可用的应用工具范围。在 Electron 中，普通 Pi 智能体在应用组件里仅发现三个脱敏工具。
- AC2 — `connections.test.ts` 覆盖 HTTP 和标准输入输出注册、无人值守会话及 OpenClaw。`LocalAgentMcpBridgeService.test.ts` 在浏览器控制关闭时通过回环 HTTP 验证工具发现、权限撤销和授权结束。
- AC3 — `LocalAgentMcpBridgeService.test.ts` 使用一天前和十天前的审计记录。保留期为七天时，请求三十天统计只计入较新的记录，结果不含样本文本。
- AC4 — `piApprovalFacts.test.ts`、`guardRules.test.ts` 和 `LocalAgentMcpBridgeService.test.ts` 验证强制审批、拒绝、取消、计划模式和无人值守场景。在 Electron 中拒绝 ACP 请求后，脱敏仍关闭，保留期仍为三十天。
- AC5 — `LocalAgentMcpBridgeService.test.ts` 验证并发修改、无效输入和本地模型不可用的情况。在 Electron 中批准 ACP 请求后，脱敏开启并保留七天，随后 Pi 将保留期改为三十天。设置页正确显示了两次修改。
