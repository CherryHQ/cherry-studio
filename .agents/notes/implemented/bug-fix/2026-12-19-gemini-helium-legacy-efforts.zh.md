# Agent Note: 限制旧版目录中的 Gemini Helium 思考档位

Status: implemented

[English](2026-12-19-gemini-helium-legacy-efforts.md) | 中文

## 问题

订阅 v2–v4 目录的客户端能解析 `xhigh`，但部分版本内置了 `@ai-sdk/google` 3.0.132。为 Gemini Helium 选择该档位后，SDK 会在请求发往 Gemini 或 Vertex AI 之前拒绝请求。

## 决策

发布 v2–v4 目录时，从 `gemini-helium` 模型的思考档位控件和 `supportedEfforts` 中同时移除 `xhigh`。保留默认档位 `high`、v5 的全部五档和 OpenRouter 的独立配置。

## 考虑过的替代方案

隐藏 Helium 会同时移除四个可用档位。提高最低应用版本会让旧客户端无法收到其他目录更新。

## 影响

2.2.3 至 2.2.8 支持 `xhigh`，但与更早的客户端共用 v4。在升级到使用 v5 的客户端之前，这些版本会收到四档配置。

## 验证

- Regression — `scripts/__tests__/publishRegistryCatalog.test.ts` 通过冻结的 v2–v5 读取器读取输出的模型。修复前，v2 的两个档位列表都包含 `xhigh`。使用 2.2.2 捕获请求时复现了 SDK 拒绝请求的问题，并确认使用四档目录后，已保存的 `xhigh` 会回落到 `high`。
