# Agent Note：按父插件状态限制 MCP 启用控件

Status: implemented

[English](2026-12-25-mcp-parent-plugin-activation.md) | 中文

## Problem

在 #30007 中，父插件停用时切换插件管理的 MCP 服务，会保存组件选择，但实际的 `isActive` 值仍为 false。重新启用插件后，服务随之启动，页面却没有显示该选择已发生变化。

## Decision

MCP 读取通过只读字段 `sourcePluginEnabled` 返回所属插件的状态。父插件缺失的受管理服务返回 false，独立服务省略该字段。该字段为 false 时，设置详情和列表控件禁止修改启用状态。父级变化通过现有 MCP 可用性通知传递给两个视图。客户端 DTO 转换和服务层直接输入清理都会移除这个只读字段。

## Alternatives considered

- 单独显示待启用选择，会在 MCP 页面增加一种可编辑状态。禁用控件已满足问题中的预期，也保留了插件现有的组件控件。
- 单独查询每个父插件，会重复 MCP 服务已通过关联查询取得的信息，并为列表行增加请求。

## Consequences

用户先启用父插件，再从 MCP 页面修改其 MCP 服务的启用状态。父插件启用后，已关闭的子服务仍保持关闭。独立服务的启用行为和底层组件选择 API 保持现有语义。该字段属于读取投影，无需数据库迁移。

## Verification

- Regression — `McpSettings.test.tsx` 和 `McpServerCard.test.tsx` 验证父插件停用时禁止启用，父级状态改变后解锁控件。原实现中的两处禁用控件断言均失败。
- Regression — `McpServerService.test.ts` 在父插件停用与重新启用期间读取已关闭的子服务，独立投影父级限制，并验证独立服务仍可更新。原实现在父级状态断言处失败。
- Regression — `utils.test.ts` 验证发出的 DTO 不包含只读字段。转换更新前，该断言失败。
- 六个定向 renderer 和 main 测试文件共 131 项通过。未执行桌面端到端测试。
