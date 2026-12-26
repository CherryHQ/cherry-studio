---
description: 数据系统领域契约 — BootConfig、Cache、Preference、DataApi 与 app_state 归属权、SQLite/边界不变量、反模式与导航
sources:
  - src/main/data
  - src/renderer/data
  - src/shared/data
---

# 数据系统参考

[English](README.md) | 中文

Cherry Studio 将持久化与运行时状态划分到四个核心数据系统——**BootConfig**、**Cache**、**Preference** 与 **DataApi**——外加主进程专用的 **`app_state`** 表用于存放归属方私有的连续性标记。

## 归属权与防腐边界

- **启动前配置（`@ref src/main/data/bootConfig/BootConfigService.ts#BootConfigService`）**：在生命周期启动前同步读取的本地文件配置（`{cherryHome}/boot-config.json`），用于进程级开关（硬件加速、Chromium 标志、数据目录）。仅在极早期启动阶段直接访问；生命周期就绪后统一通过 `PreferenceService` 的 `BootConfig.*` 前缀读写。
- **缓存（`@ref src/main/data/CacheService.ts#CacheService`）**：可再生、可丢失的运行时与 UI 状态，分为三层——按渲染进程隔离的 `memory`（`useCache`）、经主进程中继的跨窗口 `shared`（`useSharedCache`）以及 `persist`（`usePersistCache`，渲染进程 `localStorage` 与主进程独立 JSON 文件相互隔离）。
- **用户偏好（`@ref src/main/data/PreferenceService.ts#PreferenceService`）**：预定义 schema 约束的 SQLite 用户设置，自动跨窗口同步并透明路由 `BootConfig.*` 键。
- **业务数据 API 与实体服务（`src/main/data/api/`、`src/main/data/services/`、`@ref src/main/data/db/DbService.ts#DbService`）**：通过 REST 风格 IPC（`useQuery` / `useMutation`）暴露的 SQLite/Drizzle 结构化业务记录。业务写入保持纯数据操作、不夹带外部副作用，仅允许严格围栏约束的提交后 `notifyDataApiDataChange` 例外。
- **内部连续性标记（`app_state`）**：仅主进程可访问的 SQLite 表，存放归属方私有的完成/对账标记（`<scope>:<name>`），不设公共服务且禁止跨域读取。
- **层级隔离**：`src/main/data/` 绝不导入 `src/main/services/`、`src/main/features/` 或 `src/main/ai/`（仅保留窄口径 `readHistoryActions` 例外）。

## 领域模型

| 系统 | 数据特征 | 生命周期 | 丢失影响 | 典型示例 |
| --- | --- | --- | --- | --- |
| **BootConfigService** | 进程级、启动前加载 | 持久化直至修改 | 低（可重建） | 硬件加速、Chromium 参数、数据目录 |
| **CacheService** | 可再生、临时数据 | ≤ 应用进程或跨重启保留 | 无至极小 | 接口响应、计算结果、UI 状态、共享运行时标志 |
| **PreferenceService** | 用户设置、键值对 | 持久化直至修改 | 低（可重建） | 主题、语言、字号、快捷键 |
| **DataApiService** | 业务数据、结构化 | 永久 | **严重**（不可替代） | 话题、消息、文件、知识库 |
| **`app_state` 表** | 归属方私有连续性标记 | 直至归属方清除键 | 重复执行已完成内部任务 | 迁移状态、seeder 记录、元数据生成标记 |

- **选型规则**：必须在生命周期启动前同步读取 → `BootConfigService`；可再生/可丢失 → `CacheService`；结构稳定的固定键用户设置 → `PreferenceService`；用户产生的结构化业务记录 → `DataApiService`；归属方私有的内部完成标记 → `app_state`。完整决策流程图、代码示例、边界案例与架构图见[数据系统选型指南](./system-selection-guide.md)。

## 不变量

- `INV-DATA-01` — 多语句与先读后写的 SQLite 变更必须通过 `DbService.withWriteTx` 在同步 `BEGIN IMMEDIATE` 事务中执行，且 `*Tx` 方法绝不逃逸到环境 `getDb()` 或非 `Tx` 服务调用。（执行保障：`src/main/data/db/__tests__/withWriteTx.test.ts`、`scripts/lint/transaction-boundary.mjs`）
- `INV-DATA-02` — SQLite 结构迁移始终通过 `applyMigrations()` 而非 Drizzle 原生 `migrate()` 执行，从而在重建表迁移中保持外键安全并重放 `CUSTOM_SQL_STATEMENTS` 与 FTS 对象。（执行保障：`src/main/data/db/__tests__/applyMigrations.test.ts`、`scripts/lint/import-boundaries.mjs`）
- `INV-DATA-03` — 缓存与用户偏好的 schema 键在自动生成与手写注册表中必须遵循小写点分 `namespace.sub.key_name` 规范（模板占位符 `${var}` 需为合法标识符）。（执行保障：`scripts/lint/data-schema-key.mjs`）
- `INV-DATA-04` — `src/main/data/` 层与业务功能、服务及 AI 内部实现严格解耦，禁止导入 `src/main/services/`、`src/main/features/` 及未经豁免的 `src/main/ai/` 模块。（执行保障：`scripts/lint/__tests__/data-ai-boundary.test.ts`、`scripts/lint/import-boundaries.mjs`）
- `INV-DATA-05` — 通过 `notifyDataApiDataChange` 发布的提交后跨窗口通知在 `application.isReady()` 前短路返回，并隔离广播异常以确保绝不破坏已提交的写入。（执行保障：`src/main/data/__tests__/dataApiDataChange.test.ts`、`src/main/data/__tests__/dataApiDataChange.container.test.ts`）
- `INV-DATA-06` — `BootConfig.*` 配置在生命周期启动前保持同步可读，启动后通过 `PreferenceService` 透明路由且不重复存储。（执行保障：`src/main/data/bootConfig/__tests__/BootConfigService.test.ts`、`src/main/data/__tests__/PreferenceService.bootconfig.test.ts`）

## 已废弃与反模式

- **选错存储层级**：绝不将用户累积记录（话题、消息）存入 Preference，绝不将提供商配置或迁移/seeder 状态存入 Cache，绝不将启动前标志放入 Preference。
- **禁止直接调用 Drizzle `migrate()`**：调用 `drizzle-orm/*/migrator` 会在事务内执行迁移，使 `PRAGMA foreign_keys=OFF` 失效并在重建表时静默级联删除子表数据。
- **禁止在 DataApi 中夹带副作用或命令式 RPC**：绝不把外部服务调用、窗口/进程控制或现有 IPC 包装塞进 DataApi 处理器——请改用 [IpcApi](../ipc/README.md) 配合实体服务处理数据库部分。
- **禁止跨域读取 `app_state` 或在 `*Tx` 中访问环境 DB**：每个 `app_state` 归属方只能访问自身 `<scope>:<name>` 键，事务辅助方法必须严格使用传入的 `tx` 句柄。

## 文档地图

### 系统总览与选型

| 文档 | 覆盖内容 |
| --- | --- |
| [数据系统选型指南](./system-selection-guide.md) | 分步决策流程图、各系统代码示例、完整反模式表、边界案例、架构图与源码目录 |
| [Boot Config 总览](./boot-config-overview.md) / [Schema 指南](./boot-config-schema-guide.md) | 启动前 `boot-config.json` 设计与新增启动配置键 |
| [Cache 总览](./cache-overview.md) / [用法](./cache-usage.md) / [Schema 指南](./cache-schema-guide.md) | 三层缓存架构、Hook/服务 API 以及固定与模板缓存键 |
| [Preference 总览](./preference-overview.md) / [用法](./preference-usage.md) / [Schema 指南](./preference-schema-guide.md) | 用户偏好架构、`usePreference`/`PreferenceService` 与新增偏好键 |
| [DataApi 总览](./data-api-overview.md) / [渲染进程用法](./data-api-in-renderer.md) / [主进程用法](./data-api-in-main.md) | REST 风格 IPC 架构、`useQuery`/`useMutation`、处理器、服务与数据变更通知 |
| [凭据保险库](../security/credential-vault.md) | 凭据的存储、迁移和恢复 |
| [App State 总览](./app-state-overview.md) | 归属方私有连续性标记（`app_state`）规则与键注册表 |

### 数据库、API 规范与测试

| 文档 | 覆盖内容 |
| --- | --- |
| [API 设计规范](./api-design-guidelines.md) / [API 类型](./api-types.md) | RESTful 设计规则、类型系统、schema 与错误处理 |
| [数据库模式](./database-patterns.md) / [数据库构建](./database-construction.md) | 数据库命名、schema 模式、[写事务串行化（`withWriteTx`）](./database-patterns.md#write-serialization-dbservicewithwritetx)、启动构建顺序、迁移与 FTS5 |
| [分层预设模式](./best-practice-layered-preset-pattern.md) / [默认值与可空性](./best-practice-default-values-and-nullability.md) | 预设覆盖、列可空性规则、默认值归属与 PATCH 推导 |
| [排序指南](./data-ordering-guide.md) / [分页指南](./data-pagination-guide.md) | 分数索引排序规范以及偏移量与游标（keyset）分页 |
| [V1 升级指南](./v2-migration-guide.md) / [数据库 Seeding 指南](./database-seeding-guide.md) | 启动前 v1 兼容检测、seeding 架构与版本策略 |
| [测试 Mocks](../../../../tests/__mocks__/README.md) | Cache、Preference 与 DataApi 的统一测试 mock |
