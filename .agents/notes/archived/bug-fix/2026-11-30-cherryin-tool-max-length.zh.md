# Agent Note：CherryIN Chat Completions 工具长度限制

Status: implemented

[English](2026-11-30-cherryin-tool-max-length.md) | 中文

## 问题

CherryIN Chat Completions 对包含超过 10000 的 `maxLength` 的工具声明返回 HTTP 400。严格工具的转换已经移除该关键字，非严格工具仍可能发出它并导致整轮请求失败（[#25844](https://github.com/CherryHQ/cherry-studio/issues/25844)）。

## 决策

在解析出的 CherryIN Chat Completions 路线上，如果移除超过上限的 `maxLength` 可以安全放宽约束，就从发出的非严格工具 Schema 中移除它。值无效，或移除可能改变否定、条件判断、互斥联合、引用或受 `maxContains` 限制的 `contains` 子 Schema 的含义时，错误会指明工具及关键字。如果所有引用均直接指向根 Schema 中未改动的定义，则可以保留这些引用并移除无关的长度限制。

## 备选方案

截断到 10000 可能使最小长度超过 10000 的字符串 Schema 无解。把该上限应用到所有服务商会改变那些尚无证据表明存在该限制的合法 Schema。

## 后果

服务商可能生成超过原限制的字符串。MCP 仍使用原始 Schema 在本地校验参数，网关调用方继续负责校验自己的工具参数。

## 验证

- 回归 — `toolSchemaCompatibility.test.ts` 使用实际 CherryIN SDK adapter 发起流式请求并模拟 HTTP 400 上限，同时覆盖 MCP 原始校验、无效值、无法安全移除的情况和其他服务商的 Schema。
- 回归 — `anthropicAgent.integration.test.ts` 通过生产对象网关向模拟的 CherryIN Chat Completions 上游发送显式非严格工具声明，由模拟上游应用报告中的上限。
