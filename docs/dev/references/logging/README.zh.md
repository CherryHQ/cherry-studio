---
description: 日志与错误上报领域契约 — 归属权、FailureFacts/LogLevel 模型、编译期不变量、反模式与导航
sources:
  - src/main/core/logger/LoggerService.ts
  - src/main/core/logger/logFailure.ts
  - src/main/core/preboot/legacyUpgradeGate.ts
  - src/main/data/failureFacts.ts
  - src/main/services/file/failureFacts.ts
  - src/main/services/file/FileEditService.ts
  - src/main/services/file/system.ts
  - src/main/services/file/internal/content
  - src/main/services/file/internal/entry/rename.ts
  - src/main/ipc/handlers/file.ts
  - src/main/services/remoteStorage/failureFacts.ts
  - src/renderer/services/LoggerService.ts
  - src/main/services/errorReporting/sentry.ts
  - src/main/services/errorReporting/ErrorReportingService.ts
  - src/renderer/services/sentry.ts
  - src/shared/utils/sentry.ts
  - src/main/ai/errorReporting.ts
  - src/main/ai/runtime/aiSdk/failureFacts.ts
  - src/main/ai/utils/customFetch.ts
  - src/main/ai/mcp/failureFacts.ts
---

# 日志与错误上报参考

[English](README.md) | 中文

Cherry Studio 在主进程与渲染进程统一通过启动前 `LoggerService` 单例（`@logger`）记录结构化日志，并由 `ErrorReportingService` 统一管控生产环境的 Sentry 错误与原生 minidump 上报。

## 归属权与防腐边界

- **统一日志服务（`@ref src/main/core/logger/LoggerService.ts#LoggerService`、`src/renderer/services/LoggerService.ts`）**：拥有 `withContext(moduleName, context?)`、凭据脱敏、Error 载荷裁剪、日志文件轮转、开发/诊断环境变量过滤（`CSLOGGER_*`、`CS_DIAGNOSTICS`）以及渲染进程到主进程的日志转发（默认转发 `warn`/`error`）。
- **敏感边界辅助函数（`@ref src/main/core/logger/logFailure.ts#logFailure`）**：在本地诊断日志中保留完整错误，向上报侧仅投射已校验的调用栈帧与稳定 `FailureFacts`；对 Sentry 与生命周期容器零依赖。
- **错误上报与 Sentry 策略（`@ref src/main/services/errorReporting/ErrorReportingService.ts#ErrorReportingService`、`@ref src/main/services/errorReporting/sentry.ts#initSentry`）**：`initSentry()` 在 preboot 阶段安装异常钩子；`ErrorReportingService` 于 `BeforeReady` 阶段在 `PreferenceService` 之后启动，拥有日志错误观察器、用户同意门控、原生 minidump 扫描、签名去重与每小时预算。业务服务绝不可依赖上报服务。
- **领域分类器**：各领域（AI SDK、Claude/Pi、MCP、DataApi、文件/编辑/剪贴板、备份/远程存储、智能体记忆）在各自边界完成失败分类；共享策略仅依据 `FailureFacts` 判定是否可上报，不导入业务运行时。

## 领域模型

日志级别与结构化失败分类均为封闭契约（`@ref src/shared/types/logger.ts#LogLevel`、`@ref src/shared/types/errorReporting.ts#FailureFacts`）：

```ts type-equiv from="src/shared/types/logger.ts#LogLevel"
type UnifiedLogLevel = 'error' | 'warn' | 'info' | 'debug' | 'verbose' | 'silly' | 'none'
```

```ts type-equiv from="src/shared/types/errorReporting.ts#FailureFacts"
interface ClassifiedFailureFacts {
  source: 'application' | 'sdk' | 'provider' | 'tool' | 'environment'
  kind: 'defect' | 'reliability' | 'expected' | 'unknown'
  reason: string
  outcome: 'retrying' | 'recovered' | 'failed' | 'cancelled'
  runtime?: 'claude-code' | 'pi' | 'ai-sdk'
}
```

- **窗口来源解析**：渲染窗口在 `index.html` 中声明 `<meta name="logger-window-source" content="..." />`；无文档上下文（如 worker）显式调用一次 `loggerService.initWindowSource(...)`。未声明来源时回退为 `UNKNOWN` 并打印 `console.error`。
- **双桶上报预算**：主进程强制执行两个独立的每小时 10 条配额（关键稳定性故障与其他非预期故障）以及 10 分钟签名去重窗口（256 项 LRU）；被受理的上报会在本地日志写入 `reportId`（`event_id`），用于与诊断包关联匹配。
- **允许上报字段**：仅转发模块/窗口/进程标识、固定 `operation` 标识符（最长 80 字符，`[A-Za-z][A-Za-z0-9._-]*`）、字符串错误码、`FailureFacts` 与 React 组件栈；任意业务上下文、SQL、提示词与凭据一律排除。

## 不变量

- `INV-LOGGING-01` — 文件日志与错误日志在落盘前必须对凭据形态字符串（包括 Basic/Bearer 鉴权头与 URL）执行脱敏，并对超大 Error 消息与嵌套 SDK 载荷进行裁剪限界。（执行保障：`src/main/core/logger/__tests__/LoggerService.test.ts`）
- `INV-LOGGING-02` — 生产环境 Sentry 上报（事件与原生 minidump）在 `PreferenceService` 就绪前、`ErrorReportingService` 停止后，或数据收集与隐私政策同意未同时有效时必须保持阻断；且不维护离线重试队列。（执行保障：`src/main/services/errorReporting/__tests__/sentry.test.ts`、`src/main/services/errorReporting/__tests__/sentryLog.test.ts`）
- `INV-LOGGING-03` — 已捕获错误日志必须携带显式的领域 `FailureFacts` 分类才具备上报资格；未分类错误、预期失败、取消操作以及已归属远端捕获的错误一律留在本地。（执行保障：`src/main/services/errorReporting/__tests__/sentryLog.test.ts`、`src/renderer/services/__tests__/sentry.test.ts`）
- `INV-LOGGING-04` — 主进程执行 10 分钟按签名去重窗口（256 项 LRU，键仅由预算类、模块、操作、分类与栈帧构成，绝不包含会话 ID 或错误消息）以及独立的 10 条关键 + 10 条普通每小时预算；原生 minidump 绕过签名去重但仍消耗关键预算。（执行保障：`src/main/services/errorReporting/__tests__/sentry.test.ts`、`src/main/services/errorReporting/__tests__/sentryLog.test.ts`）
- `INV-LOGGING-05` — 渲染窗口在构造时即从 `<meta name="logger-window-source">` 解析来源（worker 可通过 `initWindowSource` 覆盖一次），且渲染进程错误在其来源进程内捕获，主进程绝不重复捕获转发来的渲染日志。（执行保障：`src/renderer/services/__tests__/LoggerService.test.ts`、`src/renderer/services/__tests__/sentry.test.ts`、`src/main/services/errorReporting/__tests__/sentryLog.test.ts`）
- `INV-LOGGING-06` — `ErrorReportingService` 于 `BeforeReady` 阶段在 `PreferenceService` 之后初始化，不被任何业务服务依赖，且在停止与重启时干净释放日志观察器、签名表与计数器。（执行保障：`src/main/services/errorReporting/__tests__/sentryLog.test.ts`）

## 已废弃与反模式

- **禁止使用 `console.*` 打日志**：统一通过 `@logger` 导出的 `loggerService.withContext('moduleName')` 记录日志。
- **禁止在日志中输出密钥或用户内容**：任何级别下均不得记录凭据、鉴权头、SQL 参数、完整提示词或用户文件内容；绝不从用户输入派生 `operation` 或 `failure.reason`。
- **禁止启用 Sentry `Dedupe` 集成**：两个进程的 SDK 均刻意省略 `Dedupe`；仅由主进程的 10 分钟签名窗口执行去重，避免静默丢弃不同分类或后续复发的故障。
- **禁止业务服务依赖遥测上报**：绝不将 `ErrorReportingService` 注入业务服务，也绝不在 `PreferenceService` 就绪前扫描 minidump。

## 文档地图

| 文档 | 覆盖范围 |
| --- | --- |
| [LoggerService 使用指南与错误上报策略](./usage-and-error-reporting.md) | 各领域分类规则（AI/MCP/DataApi/文件/备份）、主/渲染/worker 用法、`CSLOGGER_*` 过滤变量与日志级别规范 |
| [性能诊断](../diagnostics/README.md) | 打包构建中的 `CS_DIAGNOSTICS` 日志行为与诊断包 |
| [服务生命周期](../lifecycle/README.md) | 启动前单例（`@logger`）与 `BeforeReady` 生命周期服务（`ErrorReportingService`） |
| [数据层](../data/README.md) | `PreferenceService` 同意门控与 `DataApiError` 分类归属 |
