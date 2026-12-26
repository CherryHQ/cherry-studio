# Agent Note: 可选的 Context.dev 搜索与网页读取

Status: proposed

[English](2026-12-21-contextdev-web-search.md) | 中文

## Problem

习惯使用 Context.dev 做网络调研的用户在 Cherry Studio 中可以选择其他服务，却无法直接把关键词搜索和选定的公开网页交给 Context.dev 处理。两类服务接收的数据不同，用户应能分别决定把查询词和选定的网址发送给谁。

## Proposal

桌面端用户可以分别为 `searchKeywords` 和 `fetchUrls` 选择 Context.dev，也可以同时启用两项功能。两者都必须使用用户自己的 [Context.dev API 密钥](https://www.context.dev/dashboard/api-keys)。根据[免密钥使用指南](https://docs.context.dev/keyless.md)，匿名访问仅限于评估和智能体自身的会话。启用前须说明 Context.dev 将收到查询词或用户选定的公开网址，且请求可能消耗额度。

桌面端负责凭据、设置和取消操作。联网搜索包通过注入的传输层获取搜索摘要，或仅为用户明确选定的网页请求 Markdown。

## Alternatives considered

对服务没有偏好的用户可以继续使用 Exa MCP 和 Firecrawl。对于希望直接使用 Context.dev 的用户，单独搭建 MCP 服务器会增加部署工作。读取每条结果的网页会披露更多网址，还可能额外消耗额度。

## Acceptance criteria

- AC1 — 现有配置保留原来的服务。设置页提供创建密钥的链接，只有填写非空白密钥后，用户才能分别启用两项功能。 (verification: renderer)
- AC2 — 未配置或已清除密钥时，两项操作都在读取缓存或发起网络请求前失败。更换密钥后，不能显示旧结果，也不能让过期响应重新写入缓存。 (verification: unit)
- AC3 — 搜索遵循配置的数量上限，最多返回 100 条，保留本地路径过滤，且不会自动读取结果网页。过滤后没有结果时，保持结果为空。 (verification: unit)
- AC4 — 读取选定的公开网页后返回 Markdown 和来源链接。拒绝空白或格式错误的响应，并在解析网址后排除不安全的链接，包括含凭据的链接和指向 `127.1` 等本地地址的链接。 (verification: unit)
- AC5 — 取消操作会停止请求。连接或读取响应体时发生的超时应与取消及其他网络故障区分开来。 (verification: unit)
- AC6 — 明确提示认证失败和限流，不重试也不切换服务。凭据仅通过授权请求头发送给 Context.dev API，不得发送到重定向目标或出现在网址、错误信息或日志中。 (verification: unit)
- AC7 — 按桌面端文档示例搜索公开文档并打开一条结果。清除密钥后重复这两项操作，确认没有新增请求，并记录脱敏后的前后设置界面。 (verification: Electron)

## Risks

查询词和网址可能含有隐私数据。提醒用户避免提交敏感信息。将返回内容视为不可信数据。提交网址前和打开链接时都须应用桌面端的公开网址策略。不得在重定向时转发凭据或自动加载嵌入的资源。
