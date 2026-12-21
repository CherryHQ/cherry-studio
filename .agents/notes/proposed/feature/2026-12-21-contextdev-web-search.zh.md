# Agent Note: 可选的 Context.dev 搜索与网页读取

Status: proposed

[English](2026-12-21-contextdev-web-search.md) | 中文

## Problem

习惯使用 Context.dev 做网络调研的用户在 Cherry Studio 中可以选择其他服务，却无法直接把关键词搜索和选定的公开网页交给 Context.dev 处理。两类服务接收的数据不同，用户应能分别决定把查询词和选定的网址发送给谁。

## Proposal

在桌面端添加需主动启用的服务，允许分别设置 `searchKeywords` 和 `fetchUrls`，密钥可选。保留现有默认设置。由联网搜索包处理协议，沿用宿主的传输层处理取消与超时。搜索返回摘要。仅对明确选定的公开网址请求 Markdown。向用户说明哪些输入会发送到设备外部，以及何时可能消耗额度。

## Alternatives considered

对服务没有偏好的用户可以继续使用 Exa MCP 和 Firecrawl。对于希望直接使用 Context.dev 的用户，单独搭建 MCP 服务器会增加部署工作。读取每条结果的网页会披露更多网址，还可能额外消耗额度。

## Acceptance criteria

- AC1 — 现有配置保留原来的选择。用户可以独立启用任一功能，也可以清除已保存的密钥。(verification: renderer)
- AC2 — 匿名网页搜索最多返回十条结果。使用密钥时遵循配置的上限，最多返回 100 条。两种模式均不会自动读取结果中的网页。(verification: unit)
- AC3 — 读取公开网址会返回带来源链接的 Markdown。内容为空或响应格式错误时会报错。(verification: unit)
- AC4 — 取消会终止请求。限流或认证错误不会泄露凭据，也不会在用户不知情的情况下切换模式重试。(verification: unit)
- AC5 — 用户可以依照文档示例搜索公开文档并读取一条选定的结果。记录改动前后的设置界面。(verification: Electron)

## Risks

查询词和网址可能含有隐私数据。要求用户主动启用，并提醒用户避免输入敏感信息。不得在网址或诊断信息中写入凭据。远端过滤器仅支持整个域名时，仍须在本地按路径过滤。
