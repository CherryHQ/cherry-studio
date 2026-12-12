# Agent Note: 按启动实例隔离打包版主日志

Status: implemented

[English](2026-12-09-packaged-instance-log-files.md) | 中文

## Problem

使用独立用户数据目录的打包版 Cherry Studio 进程仍可能共用平台日志目录。两个进程的轮转传输器以追加模式打开同名日期文件时，会写入同一个 inode，导致日志记录交错。 [问题 #26820](https://github.com/CherryHQ/cherry-studio/issues/26820)

## Decision

打包版每次启动生成一个 `p<PID>-<startup-ms>` 标识，普通日志和告警日志共用。两个传输器在平台日志目录直属位置写入 `app.YYYY-MM-DD.p<PID>-<startup-ms>.jsonl` 和 `app-error.YYYY-MM-DD.p<PID>-<startup-ms>.jsonl`。日期采用本地时间，达到 `10m` 后依次追加 `.1`、`.2` 等。开发版沿用 `.log` 命名和 audit 兜底。打包版由 `LogRetentionService` 跨启动统一执行保留清扫。

## Alternatives considered

- 给 `.log` 文件名加标识时，同时运行的旧版仍可能在实时诊断中选中新版文件。
- 为每次启动新建目录，需要额外实现目录发现和清理。
- 按应用版本命名时，同版本并行运行的进程仍可能共用一个 inode。

## Consequences

旧版继续在共享根目录查询自己的 `.log`。打包版实时查询读取本次启动的日志。诊断包和 System Doctor 告警扫描在请求的历史范围内识别两代文件。Doctor 事件查询优先读取本次启动的文件，再用剩余文件额度查找旧文件中的会话证据。清理识别根目录直属的打包版日志，并保护日期为今天的文件。只匹配 `*.log` 的外部工具会漏掉新的打包版日志。

## Verification

- Regression — `LoggerService.test.ts`：在临时根目录用实际轮转传输器检查两类文件中的启动标记、打包版 audit 抑制，以及开发版文件名和 audit 文件。
- Regression — `assistant.test.ts` 和 `doctorIncident.test.ts`：用更新的其他实例文件检验当前启动筛选和事件历史读取额度。
- Regression — `sourceCollector.test.ts`、`logFileSource.test.ts` 和 `CacheCleanupService.test.ts`：用真实文件检验历史回读、归档文件名、数字分片顺序和保留期边界。
