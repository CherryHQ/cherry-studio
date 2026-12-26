# Agent Note: 由桌面端驱动的远程交互表单

Status: implemented

[English](2026-12-01-remote-interaction-forms.md) | 中文

## 问题

远程访问将工具审批简化为两个按钮，将提问简化为一组字符串。本地运行时已经支持按范围授权、原生访谈动作和带类型的 MCP 表单。简化请求会让用户失去选项，也改变运行时收到的答复。配置审批的详情和实时摘要还使用了不同的输入摘要。两端实现分别由 [CherryHQ/cherry-studio#26133](https://github.com/CherryHQ/cherry-studio/issues/26133) 和 [CherryHQ/cherry-studio-app#2057](https://github.com/CherryHQ/cherry-studio-app/issues/2057) 跟踪。

## 决策

桌面端通告 `agentInteractionFormsVersion: 1`，将待处理的运行时请求投影为包含只读预览、类型化字段和有序动作的表单。可用选项及其含义由运行时请求决定。远程客户端渲染表单，并提交动作 ID 和字段值。桌面端核对交互修订版本、执行 ID 和输入摘要，校验动作和字段值，再通过运行时审批路径派发决定。

实时摘要、已保存消息中的卡片和提交接口共用同一摘要计算。待审批的配置预览与原始输入共同参与摘要计算。大表单沿用绑定修订版本的内容读取接口。桌面端继续接受旧版答复，将显式拒绝理由归因给用户，并在请求需要原生答复时将旧版字符串答案转换为对应结构。

## 考虑过的替代方案

- 在移动端按运行时分别实现渲染和答复转换，会让桌面端每新增一个选项都需要发布移动端版本，并重复实现决定转换逻辑。
- 将完整表单放入事件和检查点，会让大段命令、差异和模式定义进入重放路径。摘要标记表单是否可用，客户端按需获取详情。

## 影响

远程表单覆盖普通工具审批、本地智能体审批、配置变更、经典提问、原生访谈，以及 LocalConnection 承接的 JSON Schema 信息收集，包括 Codex MCP 请求。运行时服务负责执行及最终结算。独立且绑定窗口的 MCP 对话框和 Computer Use 沿用现有路径。

## 验证

- AC1 — `packages/remote-protocol/tests/contracts.test.ts`：覆盖 hello 兼容性、内联表单和表单引用、旧版请求以及命令身份。
- AC2 — `src/main/services/remoteAccess/__tests__/interactionProjection.test.ts`：覆盖六类表单、原生决定映射及无效提交。
- AC3 — `src/main/services/remoteAccess/__tests__/agent.test.ts`：覆盖摘要一致性、过期摘要拒绝、旧版答复、回执重放，以及实时与持久化卡片的 UTF-8 表单读取。
