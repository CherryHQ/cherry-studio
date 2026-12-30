# Agent Note: 通用插件持久化、业务实体关联与凭据存储

Status: implemented

[English](2026-12-03-plugin-persistence.md) | 中文

## Problem

Cherry Studio 的插件底座（[2026-12-02-plugin-module-boundaries.md](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md)，PR #26301）已提供临时 `memoryCache` 与可丢失的 `persistCache`，但尚无不可丢失的 SQLite 持久化与隔离凭据能力。缺少宿主托管的持久化底座会带来三个问题：

1. **第一方插件被迫在宿主建专表**：每写一个插件就在 `src/main/data/db/schemas/` 新增业务表和 Drizzle 迁移，既让主库迁移链与具体插件耦合，也违背 Second-Plugin Test。
2. **第三方插件无法持久化并关联宿主业务实体**：外部插件既不能改 Cherry 源码，也不能对主 SQLite 执行 DDL，却同样需要全局持久化状态、挂载在核心实体（`session`、`workspace`、`agent`、`topic`、`assistant`、`knowledge`、`model`）上的持久元数据以及安全凭据存储。
3. **同步 `better-sqlite3` 事务不能跨异步插件调用持有**：`DbService.withWriteTx(fn)` 要求回调严格同步，若将 `tx` 句柄直接注入异步或沙盒插件，不仅驱动不支持 `await`，还会让慢插件或异常插件直接锁死 Cherry 主库写锁。

## Decision

建立一套领域中立、宿主统一托管的插件持久化层，对第一方（Bucket 0）与第三方（Bucket 1 / 2..k）插件完全一视同仁，做到零按插件建表，同时支持插件内及跨宿主核心表的同事务原子提交。

### 1. `EntityType` 单一真源（`@cherrystudio/protocol/domain/entity`）

- 在零运行期底包 `packages/protocol/src/domain/entity.ts`（`@cherrystudio/protocol/domain/entity`）中定义规范 `EntityType` 联合类型（`'assistant' | 'topic' | 'model' | 'agent' | 'knowledge' | 'session' | 'workspace' | 'workspace_environment'`），其中 `'workspace_environment'` 服务于 [插件供给的 Agent 工作区环境](2026-12-03-plugin-derived-workspaces.md)。
- [entityType.ts](../../../../src/shared/data/types/entityType.ts) 从 `@cherrystudio/protocol/domain/entity` 导入并重导出 `EntityType`，在编译期与 `EntityTypeSchema`（`z.enum(...)`）做双向精确断言，杜绝漂移。
- `@cherrystudio/plugin-sdk/server` 直接从 `EntityType` 派生 `PluginEntityType`（`export type PluginEntityType = EntityType`），不另抄一套重复枚举。
- 插件持久化中记录的 `entityId` 一律锚定不可变实体主键（UUID 或规范 `EntityId`），绝不存易变目录路径或标题名称。

### 2. 三张宿主托管通用 SQLite 表（一次建表、后续零插件 DDL）

新增 `src/main/data/db/schemas/pluginStorage.ts`，通过一次 `pnpm db:migrations:generate` 增量迁移创建三张完全领域无关的表。对齐 [pin.ts](../../../../src/main/data/db/schemas/pin.ts) 与 [tagging.ts](../../../../src/main/data/db/schemas/tagging.ts)，`plugin_entity_state` 采用多态设计不建对外外键，由核心领域服务在同事务内调用 `pluginStorageService.purgeForEntity(ies)Tx` 保证级联一致性。

| 表名 | 主键与索引 | 列定义 | 所有权与语义 |
| --- | --- | --- | --- |
| `plugin_kv` | PK `(plugin_id, key)`；索引 `(plugin_id)` | `value_json`、`revision`（整数，默认 `1`）、`created_at`、`updated_at` | 插件全局持久状态（配置、同步游标、`__schema_version`）。 |
| `plugin_entity_state` | PK `(plugin_id, entity_type, entity_id, namespace, key)`；索引 `(entity_type, entity_id)`、`(plugin_id, entity_type, namespace, entity_id)`、`(plugin_id)` | `value_json`、`revision`（整数，默认 `1`）、`created_at`、`updated_at` | 挂载在核心实体上的持久记录，支持同事务级联清理、实体 ID 重映射与列表页批量反查（Batch Hydrate），零跨表 SQL JOIN。 |
| `plugin_secret` | PK `(plugin_id, key)`；索引 `(plugin_id)` | `secret_value`、`created_at`、`updated_at` | 主进程隔离凭据（对齐 VS Code `SecretStorage` 与 Cherry 统一主进程 SQLite 凭据约定）。原始密钥绝不出主进程、不进渲染层与日志，后续统一库级加密一处覆盖全部插件。 |

### 3. 异步 SDK 句柄与声明式事务原语（`@cherrystudio/plugin-sdk/server`）

在 `ServerPluginContext` 新增 `storage: PluginStorageHandle` 与 `secrets: PluginSecretsHandle`。所有方法均返回 `Promise`，在 Bucket 0 与 Bucket 1 / 2..k 沙盒 RPC 下签名完全一致，内置单调 `generation` 防僵尸写回围栏（失效句柄写操作抛 `PluginError(UNAVAILABLE)`），并施加护栏上限（单条 JSON 或密钥最大 256 KiB UTF-8，单批 `batch` 最多 100 条操作，键名与命名空间长度有界）：

```typescript
export interface PluginStoredRecord<T = unknown> {
  readonly value: T
  readonly revision: number
  readonly updatedAt: number
}

export type PluginStorageBatchOp =
  | { readonly op: 'assertKvRevision'; readonly key: string; readonly expectedRevision: number | null }
  | { readonly op: 'setKv'; readonly key: string; readonly value: unknown }
  | { readonly op: 'deleteKv'; readonly key: string }
  | {
      readonly op: 'assertEntityRevision'
      readonly entityType: PluginEntityType
      readonly entityId: string
      readonly namespace: string
      readonly key: string
      readonly expectedRevision: number | null
    }
  | {
      readonly op: 'setEntity'
      readonly entityType: PluginEntityType
      readonly entityId: string
      readonly namespace: string
      readonly key: string
      readonly value: unknown
    }
  | {
      readonly op: 'deleteEntity'
      readonly entityType: PluginEntityType
      readonly entityId: string
      readonly namespace: string
      readonly key: string
    }

export interface PluginStorageHandle {
  readonly kv: {
    get<T = unknown>(key: string): Promise<PluginStoredRecord<T> | undefined>
    set<T>(key: string, value: T): Promise<{ readonly revision: number }>
    delete(key: string): Promise<void>
    list(prefix?: string): Promise<readonly { readonly key: string; readonly record: PluginStoredRecord }[]>
  }
  readonly entity: {
    get<T = unknown>(
      entityType: PluginEntityType,
      entityId: string,
      namespace: string,
      key: string
    ): Promise<PluginStoredRecord<T> | undefined>
    set<T>(
      entityType: PluginEntityType,
      entityId: string,
      namespace: string,
      key: string,
      value: T
    ): Promise<{ readonly revision: number }>
    delete(entityType: PluginEntityType, entityId: string, namespace: string, key: string): Promise<void>
    listByEntity(
      entityType: PluginEntityType,
      entityId: string,
      namespace?: string
    ): Promise<readonly { readonly namespace: string; readonly key: string; readonly record: PluginStoredRecord }[]>
    listByEntities(
      entityType: PluginEntityType,
      entityIds: readonly string[],
      namespace: string,
      key?: string
    ): Promise<Readonly<Record<string, readonly { readonly key: string; readonly record: PluginStoredRecord }[]>>>
  }
  batch(ops: readonly PluginStorageBatchOp[]): Promise<void>
}

export interface PluginSecretsHandle {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
  has(key: string): Promise<boolean>
  listKeys(): Promise<readonly string[]>
}

export interface PluginEntityWriteIntent {
  readonly target: 'created-session' | 'created-workspace' | 'created-environment'
  readonly namespace: string
  readonly key: string
  readonly value: unknown
}
```

#### 不暴露 `tx` 句柄的两类同事务原子机制

1. **插件内多写原子提交（`ctx.storage.batch`）**：插件把整批纯 JSON 操作（可附带 `assertKvRevision` / `assertEntityRevision`，其中 `expectedRevision: null` 断言记录不存在）一次发给宿主。宿主在单个同步 `DbService.withWriteTx(tx)` 内微秒级顺序执行；任一断言失败抛 `PluginError(CONFLICT)` 整批回滚。
2. **与宿主核心建表同事务原子提交（`PluginEntityWriteIntent`）**：位于核心写事务之前执行的转换型钩子或供给器（如 `session.create.before` 或 `AgentWorkspaceProvisioner.provision`）在事务外异步执行并返回声明式 `PluginEntityWriteIntent[]`。宿主为每条意图盖上已校验的钩子/供给器归属 `pluginId`，并在自己的同一个同步 `DbService.withWriteTx(tx)` 内连同核心实体与 `pluginStorageService.applyEntityWriteIntentsTx(tx, ...)`（映射 `'created-session'`、`'created-workspace'` 与 `'created-environment'`）一并提交。

#### 异步 RPC 下的持久化正确性保障与边界

在 `@cherrystudio/sandbox` 的异步 stdio JSON-RPC 边界上，持久化正确性通过把全部并发、原子性与生命周期约束收口至主进程同步 SQLite 写路径来保证：

- **防竞态覆盖与超时重试覆盖**：宿主维护单调递增 `revision`，配合 `ctx.storage.batch([assert*Revision, ...])` 在单个 `BEGIN IMMEDIATE` 事务内串行校验并写入；并发竞态或超时（`RpcError.outcome === 'unknown'`）后的迟到重试必然触发 `PluginError(CONFLICT)` 并整批回滚，不会静默覆盖更新值。
- **防多键部分写入与跨实体状态撕裂**：多键更新通过单帧 `batch` 原子落库；核心实体新建时的初始绑定通过 `PluginEntityWriteIntent` 同事务提交；永久删除时由宿主直接在删除事务内调用 `purgeForEntity(ies)Tx`，完全不依赖向插件发异步 RPC。
- **防停用/清数据/卸载后的僵尸写回**：主进程存储写入处理入口在校验单调 `generation` 围栏与执行 `DbService.withWriteTx` 之间**严禁出现任何 `await`**。由于 `Disable`、`Clear Data`、`Uninstall` 会先同步推进 `generation` 再清库，任何在途晚到的旧 RPC 帧必然看到新 `generation` 并被拒绝（`PluginError(UNAVAILABLE)`）。
- **外部副作用的明确边界**：事务前发生的非数据库副作用（例如 `session.create.before` 在磁盘上执行的 `git worktree add`）无法由 SQLite 事务回滚，这一点与 RPC 是否同步无关；创建外部资源的钩子需在后续核心写入失败时自行做补偿清理或孤立资源回收。

### 4. 宿主 `PluginStorageService`、级联清理、迁移与生命周期语义

[SDK 查询提案](../../proposed/architecture/2026-12-30-github-server-queries.md)计划将实时查询与可清除的键值条目都纳入清缓存范围，内存和磁盘的底层句柄仅供宿主内部使用。下文对业务状态、凭据和受保护路径的保留规则保持不变。

在 `src/main/data/services/PluginStorageService.ts` 实现直接导入单例（对齐 [PinService.ts](../../../../src/main/data/services/PinService.ts) 与 [TagService.ts](../../../../src/main/data/services/TagService.ts)），`inArray` 查询统一按 500 分片：

- **核心实体永久删除同事务级联清理**：在全部 8 类 `EntityType` 的永久删除事务中接入 `pluginStorageService.purgeForEntityTx` / `purgeForEntitiesTx`（`AgentSessionService`、`AgentWorkspaceService`、`AgentWorkspaceEnvironmentService`、`AgentService`、`TopicService`、`AssistantService`、`KnowledgeBaseService`、`ModelService`、`ProviderService`）。软删除（移入回收站）刻意保留 `plugin_entity_state`，确保从回收站恢复时插件元数据完好无损。
- **上游实体迁移与历史专表回填**：提供 `remapEntityTx(tx, entityType, fromEntityId, toEntityId)` 支持上游实体合并或主键重映射在同事务内迁走插件记录；若历史宿主专表迁入插件存储，则追加一条幂等 `INSERT OR IGNORE` Drizzle 迁移，绝不篡改历史迁移。
- **插件自身 Schema 迁移**：插件通过 `value_json` 内的 `schemaVersion` 及 `plugin_kv` 中的 `__schema_version` 自管版本；小字段变更做读时懒升级，涉及多键重组的升级在 `setup(ctx)` 激活期用 `ctx.storage.batch([assertKvRevision, ...])` 原子完成。
- **四档生命周期数据留存语义**：
  - **Disable（停用）**：推进 `generation` 围栏并释放运行态，完整保留 `plugin_kv`、`plugin_entity_state` 与 `plugin_secret`。
  - **Clear Cache（清缓存，`plugin.clear_cache`）**：仅清空 `memoryCache` 与 `persistCache`，绝不触碰三张 SQLite 持久表。
  - **Clear Data（清数据，`plugin.clear_data`）**：清空该 `pluginId` 的 `plugin_kv`、`plugin_entity_state` 与缓存；默认保留 `plugin_secret`（仅显式传 `includeSecrets: true` 时一并清除）。宿主持有的 `agent_workspace_environment.provisioner_state_json` 生命周期状态以及 `feature.plugins.data` 下经宿主注册的受保护路径（如活跃或以 `keepFiles` 保留的工作区环境目录）跨 `Clear Data` 保留。
  - **Uninstall（卸载，仅外部插件）**：Quiesce（推进 `generation`） -> 释放运行态 -> 原子清除 `plugin_secret`、`plugin_kv`、`plugin_entity_state`、缓存与第 3 层私有目录（`feature.plugins.data/<pluginId>`）。
- **第 3 层私有目录**：在 [pathRegistry.ts](../../../../src/main/core/paths/pathRegistry.ts) 注册 `'feature.plugins.data'`（放入 `NO_ENSURE`）预留给未来需自建 SQLite 或向量索引的重型插件；在真实消费者出现前暂不向 `ServerPluginContext` 暴露原始目录路径。

### 5. 约束分层矩阵（编译期、Lint、测试门禁与运行期）

持久化不变量不靠“记住看文档”，而是分四层做机械化强制校验：

| 约束层级 | 具体落点与手段 | 强制保障的不变量 |
| --- | --- | --- |
| **编译期（TS 类型 / 接口 / 函数 / 类）** | `entityType.ts` 中的双向精确类型断言 `AssertExact<z.infer<typeof EntityTypeSchema>, EntityType>` 加 `@cherrystudio/plugin-sdk/server` 直接 `export type PluginEntityType = EntityType` | `EntityType`、Zod Schema 与 SDK `PluginEntityType` 永不漂移 |
| **编译期** | 级联清理数据库单测中的穷尽映射表 `Record<EntityType, ...>` | 未来只要向 `EntityType` 新增类型，未补齐对应永久删除级联路径与 `setupTestDatabase()` 用例前直接 `typecheck` 编译失败 |
| **编译期** | 同步事务辅助函数签名（`purgeForEntityTx`、`purgeForEntitiesTx`、`remapEntityTx`、`applyEntityWriteIntentsTx`）仅接收同步 `DbType` / `Pick<DbType, 'delete'>` 且返回 `void`（绝非 `Promise`） | 从类型层面禁止在 Drizzle `withWriteTx` 辅助路径中引入 `async`/`await` |
| **编译期** | 能力封装接口：`ServerPluginContext` 仅暴露 `readonly storage` / `readonly secrets`（物理不含 `db`、`tx` 或路径）；句柄方法签名物理不含 `pluginId`（由宿主 `createPluginContext` 私有绑定）；渲染进程的 `UiPluginContext` 不导出存储与密钥句柄；`PluginStorageBatchOp` 与 `PluginEntityWriteIntent['target']` 采用封闭判别联合 | 插件无法触碰底层 SQLite/`tx`、无法伪造其他 `pluginId`、无法在 Renderer UI 读取密钥，也无法声明未接入同事务写路径的目标实体 |
| **Lint（`oxlint.config.mts`，`oxlint --deny-warnings`）** | `plugins/**/*.{ts,tsx}` 禁止导入 `better-sqlite3`、`drizzle-orm/**`、`electron`、`@data/*`、`@main/*`、`@shared/*`、`@application`、相对路径 `src/**` 以及直接导入 `@cherrystudio/protocol` | 插件无法绕过 `ctx.storage` / `ctx.secrets` 或 SDK 边界直连数据库与宿主内部模块 |
| **Lint** | 主进程与 Server 禁止导入 `@cherrystudio/protocol/ui/**`。渲染进程和 `plugins/*/src/worker/**` 禁止导入 Server 和 Node 运行时。 | 存储与密钥句柄只供 Server 使用。 |
| **Lint** | `src/main/data/**`（及两个启动白名单外的全部 `src/main/**`）禁止导入 `@cherrystudio/plugin-*` 与 `plugins/**` | `PluginStorageService` 与核心实体服务永久保持领域中立，零具体插件硬编码耦合 |
| **测试与 CI 门禁** | `packages/protocol` 边界单测（类型擦除后产物为空、零运行期依赖）；`packages/plugin-sdk` 边界单测（`@cherrystudio/protocol` 仅 `import type` + Second-Plugin Test）；`pnpm db:migrations:check`；`setupTestDatabase()` 穷尽 `Record<EntityType, ...>` 级联测试；IPC Schema 单测确认不暴露 `plugin.secret.*` 读取端点 | 保障零运行期协议包、前向迁移链完整性、全部 8 类实体真实 SQLite 级联行为与凭据不越界 |
| **运行期硬护栏（`PluginStorageService` 与 `PluginRegistryService`）** | 写事务前校验（单值/密钥 UTF-8 `<= 256 KiB`、非空 `key`/`namespace` `<= 512` 字符、单批 `<= 100` 条、严格 JSON 可序列化） -> `PluginError(INVALID_INPUT)`；`BEGIN IMMEDIATE` `withWriteTx` 内乐观 `revision` CAS -> `PluginError(CONFLICT)`；`withWriteTx` 前零 `await` 同步校验 `generation` -> `PluginError(UNAVAILABLE)`；`inArray` 统一按 500 分片 | 限制主库载荷膨胀、防止并发覆盖与停用后僵尸写回，并避免 SQLite 绑定参数超限 |

## Alternatives considered

- **通过 `ctx` 直接向插件注入 Drizzle `tx` 句柄**：不采用，因为 `better-sqlite3` 禁止在事务回调中 `await`，跨进程沙盒插件无法持有宿主 `tx` 对象，且在 `BEGIN IMMEDIATE` 写锁期间等待慢插件或异常插件会锁死整个主库。
- **把跨进程沙盒 RPC 做成同步阻塞（阻塞读 / 共享内存）**：不采用，因为 `packages/sandbox` 通过 Electron Main 同一 libuv 事件循环驱动独立 `ELECTRON_RUN_AS_NODE=1` 子进程的 stdio 管道。主进程同步等待管道回包会直接卡死事件循环形成死锁（且会在慢插件上无限期占住 SQLite 写锁）；跨进程共享内存被 OS 沙盒拦截（`SharedArrayBuffer` 仅支持同进程 Worker）；双向 RPC 重入极易互锁；插件侧同步阻塞还会导致无法响应 `sandbox.shutdown` 与 `$/cancelRequest` 控制帧。未来若高频只读配置需要同步手感，可采用宿主推送只读内存快照加异步写入，而非把存储 RPC 改成同步。
- **在 `src/main/data/db/schemas/` 中按插件新增业务专表（如 `vcs_worktree_binding`、`code_hosting_account`）**：对插件自有状态不采用，因为第三方插件无法改宿主源码；第一方插件必须率先使用同一套 `ctx.storage` 与 `ctx.secrets` 底座。
- **在 `packages/plugin-sdk` 内独立复制一份 `PluginEntityType` 枚举**：不采用，重复定义容易漂移；将 `EntityType` 下沉至零运行期的 `@cherrystudio/protocol/domain/entity` 可让 `src/shared/data/types/entityType.ts` 与 `packages/plugin-sdk` 共用单一真源。
- **把插件密钥混存入 `plugin_kv` JSON**：不采用，独立的 `plugin_secret` 表能严格隔离“清除数据”与“撤销凭据”，避免 `kv.list()` 意外导出密钥，并为未来统一加密层留出唯一收口点。

## Verification

- AC1 — `packages/protocol/src/domain/entity.ts` 导出零运行期 `EntityType`，`src/shared/data/types/entityType.ts` 与 `EntityTypeSchema` 做编译期双向精确校验，`packages/plugin-sdk/src/server/index.ts` 直接派生 `PluginEntityType`；由 `packages/protocol/tests/boundary/dependencies.test.ts` 与 `packages/plugin-sdk/tests/boundary/dependencies.test.ts` 覆盖。
- AC2 — `src/main/data/db/schemas/pluginStorage.ts` 与 `migrations/sqlite-drizzle/0053_plugin_storage.sql` 创建 `plugin_kv`、`plugin_entity_state` 与 `plugin_secret` 三张表；由 `src/main/data/services/__tests__/PluginStorageService.test.ts` 与 `src/main/data/services/__tests__/PluginStorageCascade.test.ts` 在 `setupTestDatabase()` 下验证。
- AC3 — `src/main/data/services/PluginStorageService.ts` 实现 KV/实体状态读写、分片 `listByEntities`、带乐观锁 `revision` CAS 的原子 `executeBatch`、`applyEntityWriteIntentsTx`、`remapEntityTx`、`purgeForEntity(ies)Tx`、`purgeForPluginTx` 与凭据读写；由 `src/main/data/services/__tests__/PluginStorageService.test.ts` 覆盖。
- AC4 — `src/main/services/plugins/PluginRegistryService.ts` 与 `src/main/ipc/handlers/plugin.ts` 注入隔离的 `ctx.storage` / `ctx.secrets`，强制代次围栏、载荷上限以及 `plugin.clear_data` 与 `plugin.clear_cache` 分离；由 `src/main/services/plugins/__tests__/PluginRegistryService.test.ts` 与 `packages/plugin-sdk/tests/unit/sdk.test.ts` 覆盖。
- AC5 — 全部 `EntityType` 服务的永久删除事务均调用 `pluginStorageService.purgeForEntity(ies)Tx` 同步清理，软删除保留记录；由 `src/main/data/services/__tests__/PluginStorageCascade.test.ts` 穷尽覆盖。

## Consequences

- **超大 JSON 载荷写入 `plugin_kv` / `plugin_entity_state`**：若插件滥用 SQLite KV 存数 MB 二进制或缓存会撑大主库。通过严格单值字节上限（256 KiB）、单批条数上限（100 条）以及文档明确区分可丢失 `Cache` 与第 3 层独立目录来缓解。
- **未来新增 `EntityType` 漏接级联清理**：扩展 `EntityType` 时需同步在对应实体的删除事务中接入 `pluginStorageService.purgeForEntity(ies)Tx`（与 `PinService` / `TagService` 一致）。通过 `setupTestDatabase()` 级联单测中的编译期穷尽映射 `Record<EntityType, ...>` 机械兜底（新增 `EntityType` 未补齐真实永久删除级联用例前直接 `typecheck` 失败），辅以清晰的服务 JSDoc。
- **统一加密落地前的 SQLite 凭据存放**：`plugin_secret` 沿用 Cherry 现有主进程 SQLite 凭据约定（对齐 `userProvider.authConfig`，不单独走 `safeStorage`）；独立成表后，未来统一加密层上线时可一次性覆盖全部插件凭据。
