# Agent Note: 按模型请求隔离隐私脱敏

Status: implemented

[English](2026-12-25-redaction-request-isolation.md) | 中文

## Problem

[隐私脱敏契约](../../proposed/feature/2026-12-23-privacy-redaction.md)涵盖出站文本与本地还原。在 Electron 实测中，已标记为脱敏的请求仍通过 Responses 指令发送了系统提示里的邮箱。工具执行后，下一步请求把本地还原的参数发回了供应商。清除上下文后，回显的字面占位符还能被还原为旧邮箱。过期审计也仍能显示原文。

## Decision

每次请求模型时收集所有可读字段，包括指令和历史工具调用。分配占位符之前，先预留各字段中已有的字面占位符。会话负责编号。每次请求只还原自己替换的值，即使中断也只结算一次审计。工具参数已通过增量传输时，按完整调用计数一次。

规则扫描不完整时按失败处理。严格模式阻止发送，失败放行模式保留已知替换并记录降级。规则按完整匹配替换，赋值表达式按捕获值的实际位置替换。

在请求事务中分批写入命中记录。连接串预览只存协议名和掩码。查询和查看原文时立即应用保留期。主进程在启动时、每小时和保留期变化时删除过期记录。

## Alternatives considered

依赖界面事件清空会话映射会遗漏重新打开的对话，还可能打断正在生成的回复。仅依赖定时清理会让过期原文在两次清理之间仍可读取。一次性插入 3,000 条不同的命中记录会超出 SQLite 参数上限。

## Consequences

供应商的不透明数据保持原样。遇到字面占位符时，已知值可能分配到新编号。失败放行时可能发出未扫描的尾部内容。汇总和趋势图采用含当天的 UTC 自然日，保留期仍按实际经过的时间计算。

## Verification

- Regression — `redaction.aimock.integration.test.ts` 通过 `AiService` 检查实际请求体、流式回复和历史工具调用。
- Regression — `privacyRedactionFeature.test.ts` 覆盖重叠回复、字面占位符冲突、流中断和扫描不完整。
- Regression — `engine.test.ts` 检查完整匹配和带引号的赋值。
- Regression — `RedactionAuditService.test.ts` 使用生产迁移验证 3,000 条命中、日期边界、原文访问限制和过期清理。
- Regression — Electron 配合本地供应商验证了指令和工具历史脱敏、字面占位符保留、中断请求只记一次审计，以及缩短保留期后删除过期记录。
