# Agent Note: 启动期间被禁用的 MCP 服务器按取消处理

Status: implemented

[English](2026-12-12-mcp-disabled-during-startup.md) | 中文

## 问题

对 `2026-07-28` 协议的服务器，如果 `tools/list` 缺少 `resultType`，#26811 引入的旧协议回退会再开一条连接重新列出工具。用户在候选连接的旧 `initialize` 仍在进行时关掉开关，会中止这条候选连接，而被中止的尝试仍把最初的 `InvalidResult` 抛给 `refresh_tools`。设置页把启用流程当成一个整体执行，这个拒绝就显示成需要用户确认的启动失败。随后读取 prompts 与 resources 的请求又因为连接是被主动取消而报服务器已禁用，用户刚做出的选择被描述成错误。

## 决策

禁用状态下的能力读取一律返回空列表。`listResources` 与 `listResourceTemplates` 沿用 `listPrompts` 已有的规则，在建立连接之前先看服务器行。`McpCatalogService` 的工具刷新在列举失败后重新读取服务器行，行已停用时清空共享缓存、把状态置为已禁用并返回空列表。服务器仍处于启用状态时，失败照旧走原有错误路径、缓存退避与抛出。

## 考虑过的替代方案

只在设置页压制弹窗，等于把判断挪进组件：取消之后的状态本来就是用户选定的，应由 IPC 契约表达，而不是让一个已经过期的调用去决定要不要报错。保留服务器已禁用的异常，还会让停用期间发出的每一次能力查询都变成错误，包括设置页在同一段启用流程里发出的那几个。

## 影响

调用方不必再把已禁用的服务器当成失败，工具、提示与资源都按空列表读取。仍然启用的服务器如果工具列表确实失败，上报与退避行为保持不变。

## 验证

- 回归 —— `src/main/ai/mcp/__tests__/McpCatalogService.test.ts`：服务器行已停用后列举失败，刷新正常结束，写入空缓存并上报 `disabled` 而不是 `error`。
- 回归 —— `src/main/ai/mcp/__tests__/McpRuntimeService.test.ts`：服务器未启用时 `listResources`、`listResourceTemplates` 与 `listPrompts` 都返回 `[]`，且不建立连接。
