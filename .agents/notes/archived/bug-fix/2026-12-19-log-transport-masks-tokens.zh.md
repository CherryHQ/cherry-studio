# Agent Note: 日志 transport 掩码凭据形状的字符串

Status: implemented

[English](2026-12-19-log-transport-masks-tokens.md) | 中文

## Problem

`LoggerService` 把调用方数据写进日志文件时，只在调用点自己记得做键名脱敏的地方才脱敏：DataApi 请求日志中间件把 body 过了一遍 `redactDeep`，而 `sanitizeLogValue` 本身只处理 `Error` 文本，且只认 `key=value` 形状，于是引用了裸 key 的 SDK 错误同样漏过。于是自由文本字段里的凭据——粘进 agent 指令里的 API key、类 header 值里的 Bearer token——原样落盘。要紧的是诊断模式（`CS_DIAGNOSTICS`）下的这份文件：它会被打进用户报障时分享的诊断包。

## Decision

`sanitizeLogValue` 现在对它写入文件行的每个字符串——data、message 以及 `Error` 的各字段（`name`、`message`、`stack`、`code`、`reason`）——做凭据形状掩码，由 `maskSecretTokens` 实现：识别出的 token 保留前两位和后四位（`sk****6789`、`Bearer ab****2345`），`key=value` 形状保留 key，PEM 块整体移除。形状来自 `SECRET_TOKEN_PATTERNS`——OpenAI 与 Anthropic 的 `sk-…`、GitHub `ghp_…`、AWS key、`Bearer`/`Basic`、PEM、16 位以上的 `key=value`——并新增 Google `AIza…` 与 JWT。键名脱敏仍留在记录用户传入对象的调用点。

## Alternatives considered

只在请求日志中间件里掩码只修一个调用点，下一条展开 config 对象的日志又会把口子打开。在 transport 层套 `redactDeep` 会把 `{ promptTokens, completionTokens }` 这类用量日志全部抹掉，因为它的 `token` stem 会命中这些键。请求日志不记 body 则丢掉了诊断本要收集的细节。

## Consequences

所有文件日志行——dev、诊断、生产一视同仁——都会掩码已识别形状；开发者在自己的日志文件里看不到完整的 `sk-…` key，需要时去 provider 配置里看。dev 的 console 输出不掩码。任意口令和通用 40 位 key（S3 secret key、WebDAV 口令）没有可识别形状，不在掩码范围：持有它们的服务不记录自身 config 对象，并且必须继续保持。`redactSecretTokens` 的所有消费方——渠道 `OutputSanitizer`、doctor、诊断收集器——同时学会 Google 与 JWT 形状。每个被记录的字符串多付出几次正则扫描。

## Verification

- Regression — `src/shared/utils/__tests__/redaction.test.ts`：`maskSecretTokens` 保留 key 形状、Bearer scheme 与 `key=value` 的 key，整体移除 PEM，识别 Google 与 JWT 形状，普通诊断细节原样保留；`redactSecretTokens` 传字符串时仍整体替换。
- Regression — `src/main/core/logger/__tests__/LoggerService.test.ts`：message 与 data 字符串里的 key 在文件日志行上被掩码，计数与 URL 原样保留；`Error` 引用的 key 在 `errorMessage` 与 `stack` 中同样被掩码。
- Regression — 以 `-` 结尾的 Google key 仍被识别，掩码值里的 `$&` 不会被展开回日志行。
- Regression — 断言脱敏输出或日志行的消费方套件（`OutputSanitizer`、`ChannelMessageHandler`、诊断收集器、`DoctorAgentService`、`NotificationService`、sentry 日志）原样通过。
