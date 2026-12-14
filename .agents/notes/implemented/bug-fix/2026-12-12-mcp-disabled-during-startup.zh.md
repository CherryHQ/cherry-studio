# Agent Note: 启动期间被禁用的 MCP 服务器按取消处理

Status: implemented

[English](2026-12-12-mcp-disabled-during-startup.md) | 中文

**关联** —— [#27392](https://github.com/CherryHQ/cherry-studio/pull/27392) 定义启动取消契约。[#27621](https://github.com/CherryHQ/cherry-studio/issues/27621) 覆盖资源读取请求已在途的情况。

## 问题

对使用 `2026-07-28` 协议的服务器，如果 `tools/list` 缺少 `resultType`，#26811 引入的旧协议回退会再开一条连接重新列出工具。用户在候选连接执行旧协议的 `initialize` 时停用服务器，会中止这条连接。回退流程可能随即通过 `refresh_tools` 抛出最初的 `InvalidResult`。随后查询提示和资源也可能报错「MCP 服务器已禁用」。

用户停用服务器时，资源或资源模板的读取请求可能已经在途。关闭传输就会中止请求。如果主进程没有把这次拒绝识别为用户取消，设置页就会把用户主动停用服务器的操作报成启动失败。

## 决策

主进程通过 IPC 契约表达取消，读取已禁用服务器的能力时返回 `[]`。`listResources` 和 `listResourceTemplates` 沿用 `listPrompts` 的入口检查，服务器行已停用时跳过连接建立。

任一路资源读取失败时，`isServerDisabled` 会重读服务器行，检查用户是否在入口检查后停用了服务器。只有确认该行已停用才返回 `[]`，否则服务记录并重新抛出原错误。

工具列举失败后，`McpCatalogService` 重读服务器行。该行已停用时，服务清空共享缓存、上报 `disabled` 并返回 `[]`。服务器仍启用时，保留原有的错误上报、缓存退避和异常抛出行为。

设置页用 `toggleSeqRef` 跟踪最近一次开关操作。只有当新操作取代了旧尝试，设置页才丢弃旧尝试迟到的能力数据、版本号和表单值更新，并跳过该次启动失败弹窗。

## 考虑过的替代方案

只在设置页按错误类型压制弹窗会掩盖真实故障。服务器仍启用时也可能出现同样的 `ConnectionClosed` 错误。序号守卫只判断结果是否仍属于最近一次开关操作。主进程根据服务器行判断是否取消。

保留「MCP 服务器已禁用」异常会让停用期间的每次能力查询都报错，包括同一次启用流程发出的查询。

## 影响

调用方读取已禁用服务器的工具、提示、资源和资源模板时都得到空列表。迟到的结果无法恢复已清除的版本号。当前启用尝试确实失败时，用户仍会看到错误提示。

## 验证

- 回归 —— `src/main/ai/mcp/__tests__/McpCatalogService.test.ts`：服务器行已停用后列举失败，刷新正常结束，写入空缓存并上报 `disabled` 而不是 `error`。
- 回归 —— `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts`：服务器未启用时 `listResources`、`listResourceTemplates` 与 `listPrompts` 都返回 `[]`，且不建立连接。
- 回归 —— `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts`：两路资源读取都在途时停用服务器，两者均返回 `[]`。服务器仍启用时，两者均重新抛出原始的 `ConnectionClosed` 错误。
- 回归 —— `src/renderer/pages/settings/McpSettings/__tests__/McpSettings.test.tsx`：停用后，旧启用尝试迟到的成功或失败结果都不会触发弹窗。迟到的成功结果不会让版本号重现。当前尝试确实失败时仍弹出 `settings.mcp.startError`。
