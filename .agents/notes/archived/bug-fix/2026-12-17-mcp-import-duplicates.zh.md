# Agent Note: 合并同一批导入中的重复 MCP 配置

Status: implemented

[English](2026-12-17-mcp-import-duplicates.md) | 中文

## Problem

通过协议安装和手动安装的服务器可能在不同 JSON 键下导出相同的配置。导入时把文件中先出现的条目当作已安装记录，导致空库也会拒绝整份备份，连带阻止其他服务器恢复（#28452）。

## Decision

导入时沿用检查已安装服务器的归一化键，对每种可比较的配置只保留第一条。写事务内只要有配置与已安装记录匹配，就以 `CONFLICT` 拒绝整批导入。错误信息中每个冲突名称只列一次。

## Alternatives considered

只在导出时过滤无法处理旧文件和导入时才变得等价的配置。跳过已安装的匹配项会隐藏冲突并允许部分写入。

## Consequences

导出保留所有符合条件的记录。导入恢复的行数可能少于文件中的条目数。同名但配置不同的服务器都能保留。

## Verification

- Regression — `McpServerService.test.ts` 验证 Kling 和对照服务器的恢复、重复导入，以及仅安装了对照服务器时整批拒绝且不写入。
- Regression — `mcpTransfer.test.ts` 验证导出的两条 Kling 记录会转换为相同的手动安装配置。
