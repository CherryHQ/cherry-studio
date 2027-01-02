# Agent Note：启动时拦截被更新版本迁移过的数据库

Status: implemented

[English](2027-01-01-database-downgrade-version-mismatch-guard.md) | 中文

## Problem

用较旧的 Cherry Studio 构建打开一个已被较新构建迁移过的 profile 时，启动会以一个裸的致命错误终止。
桌面端只显示通用的 "Unable to Start" 对话框，仅提供 Exit / Restart，没有任何解决路径。

根因：Drizzle 在应用迁移时，会把迁移日志中的 `when` 写入 `__drizzle_migrations.created_at`。
启动迁移路径只检测“数据库落后于本构建”这一方向（`hasPendingDatabaseUpgrade`）。当数据库被
*更新*的构建迁移过时，最新已应用时间戳超出本构建日志中的所有条目，于是：

- 没有任何迁移可执行（本构建无可应用的条目），
- seed 流程会重跑并查询本构建 schema 中从未存在的列——例如较新迁移已删除的
  `mcp_server.disabled_tools`——在 `BuiltinMcpServerSeeder` 中以
  `SQLITE_ERROR: no such column: "disabled_tools"` 中止，
- 该失败最终仅表现为 `DbService` 的致命初始化错误。

报告见 #31540（v2.2.3 / v2.2.8 在被 v2.2.12 迁移过的 profile 上失败）。

## Decision

在 `DbService.migrateDb` 的待升级分支之前增加 `hasNewerDatabase(sqlite, migrationsFolder)`
检查。它将 `__drizzle_migrations.created_at` 的最新值与本构建 `meta/_journal.json` 中最新的
`when` 比较；当已应用时间戳更新时，说明该数据库来自更新版本，本构建无法为其迁移或 seed。

检测命中后，`migrateDb` 抛出 `DatabaseVersionMismatchError`，携带最新已应用时间戳。
`Application.handleFatalServiceError` 识别该错误，显示针对性的 "Update Required" 对话框
（“Open Download Page” 或 “Exit”），而不是通用的 Exit/Restart 死循环。`onInit` 在重新抛出前
关闭 SQLite 连接，profile 保持原样。

## Alternatives considered

- 自动把较新的 schema 降级到本构建的 schema：拒绝——较新 schema 可能包含本构建无法读取的数据与
  关联，静默改写较新 profile 的 schema 有数据丢失风险。profile 本身完好，正确做法是升级应用版本。
- 尝试执行较新的迁移：不可行——本构建的日志中不包含这些条目，且 seed 仍会查询本构建中已不存在的列。
- 沿用通用致命对话框：拒绝——Exit/Restart 会无限循环，因为重启同一构建会再次进入同一失败，用户
  无从得知需要更新版本。

## Consequences

- 被较新版本迁移过的 profile 会得到一个指向更新流程的、可操作的对话框，而不是一次不透明的启动崩溃。
- 其他所有服务初始化失败仍走通用致命路径，行为不变。
- 该检查只读取 `__drizzle_migrations` 与迁移日志，不写入任何用户数据。
- 无迁移记录（全新 profile）的数据库不受影响，可正常启动。

## Verification

- Regression — `src/main/data/db/__tests__/databaseUpgrade.test.ts`：`hasNewerDatabase` 对无迁移记录的数据库、以及已应用时间戳与本构建日志一致的数据库返回 false，对最新已应用时间戳超出日志的数据库返回 true。
- Regression — `src/main/data/db/__tests__/DbService.lifecycle.test.ts`：在“超前”数据库上 `DbService._doInit` 以 `DatabaseVersionMismatchError` 拒绝，并在重新抛出前关闭连接。
