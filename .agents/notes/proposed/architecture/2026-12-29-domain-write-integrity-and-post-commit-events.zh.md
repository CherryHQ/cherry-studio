# Agent Note: 领域写入完整性与提交后领域事件

Status: proposed

[English](2026-12-29-domain-write-integrity-and-post-commit-events.md) | 中文

## 问题

主进程中基于 SQLite 的业务状态目前通过两套相互解耦的约定维护：使用同步的 `DbService.withWriteTx` 事务执行持久化，再由调用方在提交后手动调用 `notifyDataApiDataChange(...)`（以及独立的远程访问目录通知）来驱动跨窗口与远端读模型收敛。类型系统和代码检查规则既没有把数据库写入与领域通知绑定起来，也没有阻止非归属服务、运行时适配器或协议处理器直接对其他聚合的数据库表执行 Drizzle `.insert` / `.update` / `.delete` 写入。

这一缺口反复引发静默状态漂移缺陷：

1. 新增写入路径（或修改已有处理器）通过 `withWriteTx` 或直接 `db.update(...)` 提交了 SQLite 变更，却遗漏了 `notifyDataApiDataChange` 或未通知 `RemoteCatalogTracker`，导致其他渲染窗口与移动端远程订阅者永久停留在陈旧状态，直到手动刷新。
2. 非归属模块直接写入 `agentSessionTable` 或 `agentSessionMessageTable` 等核心表，绕过了归属聚合的不变量校验、派生字段维护与提交后通知。
3. 跨聚合复合事务（在一个 `withWriteTx` 内组合多个 `*Tx` 辅助方法）缺少结构化机制来在事务期间暂存领域事件、在 SQLite 回滚时丢弃事件，并在最外层事务退出提交后按顺序一次性发布。

## 现状与证据

在 `main` 分支上，主进程持久化与通知层具有以下已核实的现状：

| 位置 | 当前机制 | 观察到的缺口 |
| --- | --- | --- |
| `src/main/data/db/DbService.ts` | `withWriteTx<T>(fn: (tx: DbOrTx) => T): T` 通过 `isReady` 守卫包裹 `this.db.transaction(fn, { behavior: 'immediate' })`。 | 仅返回 `T`；不承载领域事件契约，也没有为嵌套事务提供最外层提交后事件缓冲。 |
| `tests/__mocks__/main/DbService.ts` | `MockMainDbService.withWriteTx` 为 `setupTestDatabase()` 和单元测试镜像实现 `DbService.withWriteTx`。 | 每当引入新的事务原语时，必须与 `DbService` 保持同步演进。 |
| `src/main/data/dataApiDataChange.ts` | `notifyDataApiDataChange(effects)` 在 `application.isReady()` 为真时通过 `WindowManager` 广播 `IpcChannel.DataApi_DataChanged`。 | 依赖每个公开写入方法提交后手动记得调用；在 `AgentWorkspaceService.reorder` 和 `reorderBatch` 等方法中已有遗漏，且对远程访问等非 IPC 消费方不可见，除非另行接线。 |
| `src/main/data/services/AgentWorkspaceService.ts` | 仓库中唯一写入 `agentWorkspaceTable` 的模块。在 `findOrCreateByPathResult` 和 `update` 中使用 `withWriteTx` 加手动 `notifyDataApiDataChange`，在 `reorder` 和 `reorderBatch` 中未发通知。 | 没有任何外部表写入者的清晰示范聚合，适合作为首个接入新事务与事件原语的样板。 |
| `src/main/data/services/` 与 `src/main/ai/runtime/` | 在 `AgentSessionService` 和 `AgentSessionMessageService` 之外存在直接对 `agentSessionTable` 与 `agentSessionMessageTable` 的 Drizzle 写入（例如 `GroupService.ts`、`modelDeletionEffects.ts`、`AgentSessionForkService.ts`、`AiUsageRecordService.ts` 和 `claudeContext.ts`）。 | `scripts/lint/transaction-boundary.mjs` 禁止在 `*Tx` 辅助函数内访问环境 `getDb()`，`scripts/lint/tool-media-boundary.mjs` 守卫特定辅助路径上的原始消息写入，但尚无检查规则在 `src/main/` 范围内强制单归属表写入边界。 |

相关现行决策：

- `src/main/data/dataApiDataChange.ts` 定义了提交后通知的硬围栏（绝不在事务内发布、绝不回滚已提交写入、绝不把外部副作用带入数据服务）。本架构保留全部硬围栏，并通过结构化机制加以强制。
- `scripts/lint/transaction-boundary.mjs` 强制执行 `tx-boundary/no-ambient-db-in-tx`，要求 `*Tx` 辅助方法接收 `tx: DbOrTx` 而非访问环境 `DbService`。本提案与其互补，进一步约束哪些模块可以写入特定表，并要求最外层领域事务显式声明提交后事件。

## 限界上下文与领域模型

本架构在主进程数据与领域基础设施限界上下文内引入以下相互配合的概念：

1. **聚合表所有权（Aggregate Table Ownership）**：每张核心 SQLite 表归属于唯一一个权威数据服务（其聚合写入所有者）。其他模块在构建投影或跨聚合查询时可执行只读查询（`.select().from(...)`），或调用所有者的公开方法 / `*Tx` 事务组合方法，但绝不可直接修改该表。
   - `agentWorkspaceTable` → `src/main/data/services/AgentWorkspaceService.ts`
   - `agentSessionTable` → `src/main/data/services/AgentSessionService.ts`
   - `agentSessionMessageTable` → `src/main/data/services/AgentSessionMessageService.ts`
   - `agentTable` → `src/main/data/services/AgentService.ts`
   - `jobScheduleTable` → `src/main/data/services/JobScheduleService.ts`
   - `agentTaskConversationTable` → `src/main/data/services/AgentTaskConversationService.ts`
   - `pinTable` → `src/main/data/services/PinService.ts`
2. **提交后领域事件（`DomainEvent` 与 `DomainEventBus`）**：由不可变、可序列化的领域事实构成的可辨识联合类型，在聚合状态转换提交后发出（例如 `workspace.created`、`workspace.updated`、`workspace.deleted`、`workspace.reordered`，并可扩展至 `session.*`、`agent.*`、`task.*`、`pin.*` 命名空间）。事件只表达已提交的业务事实（聚合标识与最小投影元数据），不携带 SQL 语句、整行实体转储或命令式指令。
3. **领域写入事务（`DbService.withDomainTx`）**：同步事务包装器，其回调必须返回 `DomainTxResult<T>`：
   - `{ result: T; events: readonly DomainEvent[]; silentReason?: string }`
   - 通过在编译期把 `events` 设为必填返回属性，写入服务方法无法静默遗漏事件声明；显式返回空数组（`events: []`）用于标明有意的无操作或静默路径（可选附带 `silentReason`）。

## 所有权与边界

```text
Transport / Protocol / UI callers (IPC, DataApi, Remote Access, Plugins)
                        | typed domain commands (no raw table writes)
                        v
            Owning Aggregate Data Service
      (enforces invariants + builds DomainEvent[])
                        |
                        v
         DbService.withDomainTx((tx) => { result, events })
          - BEGIN IMMEDIATE (sync better-sqlite3)
          - Buffers events per nesting depth
          - Discards buffered events on throw/rollback
          - Flushes FIFO ONLY when outermost tx commits
                        |
                        v  (after SQLite commit, outside write lock)
                 DomainEventBus
           (isolated per-listener dispatch)
              /                       \
             v                         v
  DataApiDataChange projector    RemoteCatalogTracker / other projectors
  (WindowManager IPC broadcast)  (remote subscription convergence)
```

- **写入权威**：只有指定的归属数据服务可以对受保护表执行 `.insert`、`.update`、`.delete`、`insertWithOrderKey` 或 `applyMoves`。系统启动种子填充（`src/main/data/db/seeding/**`）、数据库恢复（`src/main/data/db/restore/**`）以及测试/模拟文件属于明确的基础设施豁免。
- **事务边界**：`DbService.withDomainTx` 拥有事务嵌套深度跟踪、回滚安全事件缓冲以及提交后移交给 `domainEventBus` 的职责。`*Tx` 辅助方法保持纯粹的同步数据库操作，绝不直接发布事件。
- **事件分发边界**：`DomainEventBus` 是一个轻量命名单例（位于 `src/main/data/db/domainEvents.ts` 的 `domainEventBus`，不持有长期操作系统句柄或生命周期启动成本）。投影器订阅 `domainEventBus`，将领域事实转换为各传输层信号（`WindowManager` 广播、远端目录增量、缓存失效）。
- **硬围栏延续**：`domainEventBus` 的监听器严格在 SQLite 提交并释放写锁之后运行。任一监听器抛出的异常都会通过 `loggerService.withContext('DomainEventBus')` 记录日志，绝不回滚已提交的行，也不阻塞同级监听器。

## 不变量

- **INV-DATA-WRITE-01（单表所有者）**：`src/main/` 下除表的注册归属服务外（排除 `seeding/`、`restore/` 以及逐步缩减的 `table-ownership-baseline.mjs` 历史基线条目），任何生产模块均不得通过 `.insert(...)`、`.update(...)`、`.delete(...)`、`insertWithOrderKey(...)` 或 `applyMoves(...)` 写入受保护的核心表，即使使用别名导入也不允许。
- **INV-DATA-WRITE-02（编译期事件声明）**：每个 `DbService.withDomainTx` 回调都必须同步返回 `{ result, events }`；遗漏 `events` 会导致 TypeScript 编译错误。
- **INV-DATA-WRITE-03（原子化仅提交后发布）**：`withDomainTx` 内返回的事件当且仅当最外层 SQLite 事务成功提交后才会发布。内层或外层事务中抛出任何异常都会回滚 SQLite 写入，并丢弃该事务开始以来缓冲的全部事件。
- **INV-DATA-WRITE-04（嵌套合并与 FIFO 顺序）**：嵌套的 `withDomainTx` 调用会推迟发布直至最外层 `withDomainTx` 正常退出，并保持内层先于外层的 FIFO 顺序。由于在调用 `domainEventBus.publish(...)` 前深度计数已归零且队列已清空，由提交后监听器触发的重入 `withDomainTx` 会作为全新的最外层事务干净执行。
- **INV-DATA-WRITE-05（故障隔离）**：抛出异常的 `DomainEventBus` 订阅者绝不会向写入调用方传播错误，绝不会回滚已提交数据，也绝不会阻止其余订阅者接收同一批事件。

## 生命周期、故障与恢复

| 场景 | 预期行为 |
| --- | --- |
| 在 `DbService.init()` 完成前调用 `withDomainTx` | 就绪守卫立即抛出错误（`Database is not initialized, please call init() first!`），既不接触 SQLite，也不触碰 `domainEventBus`。 |
| 单层 `withDomainTx` 提交并返回 `events: [e1, e2]` | SQLite `BEGIN IMMEDIATE` 提交；`domainTxDepth` 回到 `0`；清空队列；`domainEventBus.publish([e1, e2])` 按 FIFO 顺序先分发 `e1` 再分发 `e2`；返回 `result`。 |
| 单层 `withDomainTx` 写入行后在返回前抛错（或内层 `withDomainTx` 返回事件后外层抛错） | SQLite 回滚全部写入；`pendingDomainEvents` 截断回 `savedLength`；发布零条事件；原始错误传播给调用方。 |
| 嵌套 `withDomainTx`（内层成功返回 `[e1]`，外层成功返回 `[e2]`） | 内层追加 `e1` 但不发布；外层追加 `e2`、提交 SQLite、将深度重置为 `0`，然后按 FIFO 顺序一次性发布 `[e1, e2]`。 |
| 提交后监听器同步抛错 | `DomainEventBus.publish` 捕获并通过 `loggerService.withContext('DomainEventBus')` 记录日志，继续通知剩余所有监听器，并向写入调用方正常返回。 |
| 提交后监听器再次调用 `withDomainTx`（重入） | 由于外层事务在调用 `publish` 之前已经完成提交、将 `domainTxDepth` 重置为 `0` 并排空本地批次，重入的 `withDomainTx` 作为独立事务干净运行，并在其自身提交后发布自己的事件。 |
| 幂等的查找或创建命中已存在行 | 回调返回 `{ result, events: [], silentReason: 'existing-workspace' }`；发布零条事件，不触发多余的重拉广播。 |

## 可证伪假设与重审条件

1. **同步单连接 SQLite**：假设 `better-sqlite3` 在主进程单连接上保持同步执行，因此 `DbService` 实例上的 `domainTxDepth` 与 `pendingDomainEvents` 内存缓冲不会在不同并发事务间交错。**重审条件**：若主进程未来引入异步工作线程数据库写入器或共享同一 `DbService` 实例的多条写连接，须将实例级深度状态替换为按连接或 `AsyncLocalStorage` 隔离的事务上下文。
2. **进程内尽力投影**：假设本地读模型投影器（`WindowManager` IPC 广播、`RemoteCatalogTracker`）可以容忍尽力而为、非持久化的投递（与 `notifyDataApiDataChange` 的既有契约一致）。**重审条件**：若未来有消费方需要跨应用重启的崩溃可恢复投递保证，应在 `withDomainTx` 中增加事务性 SQLite 发件箱表（outbox）。
3. **静态导入追踪覆盖实际写入绕过**：假设非归属写入通过 `@data/db/schemas/*` 或相对 `*/db/schemas/*` 路径导入表定义，并通过 Drizzle 构造器或 `orderKey` 辅助函数修改数据。**重审条件**：若针对受保护表出现原始 SQL（`sqlite.prepare`、`sql.raw`）绕过，应为 `table-ownership` 规则补充原始 SQL 表名检测（参照 `tool-media/no-raw-message-table-sql`）。

## 考虑过的替代方案

1. **维持现状（手动 `withWriteTx` + 手动 `notifyDataApiDataChange` + PR 审查）**：前期代码量最低，但在 AI 辅助与多人协作开发中反复失效，因为漏发通知仍能通过编译和单服务测试。鉴于远程访问和工作区写入已实际发生状态漂移缺陷，予以否决。
2. **SQLite 触发器 / `better-sqlite3` 更新钩子**：可在数据库引擎层自动捕获每次行变更，但只看到原始行而缺乏领域语义（无法区分原子批量重排、幂等更新或工作区改名影响会话投影等跨表业务意图），且在写锁持有期间触发，直接分发监听器会破坏 `DataApiDataChange` 硬围栏。不作为主事件源采用。
3. **在单个提交中一次性迁移全部服务与在途 PR**：可立刻消除所有历史基线条目，但会触碰跨多个活跃功能分支（包括尚未合并的远程访问 P0 PR）的数十个文件，带来严重的合并冲突与审查风险。改为采用分阶段、Spec 优先的堆叠 PR 与逐步缩减的 lint 基线（`table-ownership-baseline.mjs`）。
4. **将 `DomainEventBus` 做成 `ServiceContainer` 托管的生命周期服务**：在并不持有任何操作系统句柄或清理资源的前提下引入启动顺序约束并增加纯数据单元测试的负担。依据 `docs/dev/references/lifecycle/README.md` 予以否决；提供带 `clearForTests()` 的命名单例与 `dataServiceRegistry` 和 `AgentWorkspaceService` 保持一致。

## 提案

通过堆叠分层的方式渐进交付本架构，使每一层都保持小而易审，且与在途功能分支零冲突：

1. **第 1 层（基础设施与样板聚合 — A1）**：
   - 新增 `src/main/data/db/domainEvents.ts`，定义 `DomainEvent` 可辨识联合类型、`DomainTxResult<T>`，以及具备单监听器故障隔离能力的 `DomainEventBus` 类与 `domainEventBus` 命名单例。
   - 在 `src/main/data/db/DbService.ts` 中新增带嵌套深度跟踪、回滚截断与提交后 FIFO 刷新能力的 `DbService.withDomainTx<T>`，并在 `tests/__mocks__/main/DbService.ts` 中忠实镜像实现（同步更新 `tests/__mocks__/README.md`）。
   - 新增 Oxlint 插件 `scripts/lint/table-ownership.mjs`（`table-ownership/owner-only-write`）与可缩减基线 `scripts/lint/table-ownership-baseline.mjs`，在 `oxlint.config.mts` 中注册并在 `scripts/lint/README.md` 中说明，立即阻止对 7 张核心聚合表的新增非归属写入（覆盖别名导入以及 `insertWithOrderKey` / `applyMoves`）。
   - 将 `src/main/data/services/AgentWorkspaceService.ts` 作为零冲突示范聚合迁移至 `withDomainTx`（覆盖 `findOrCreateByPathResult`、`update`、`reorder`、`reorderBatch`），在保留现有 `notifyDataApiDataChange` 行为的同时发出 `workspace.created`、`workspace.updated` 与 `workspace.reordered`。
2. **第 2 层（统一投影器与处理器委托 — A2–A3）**：
   - 将 `DataApiDataChange` 与 `RemoteCatalogTracker` 接入为 `DomainEventBus` 订阅者，使已迁移服务不再重复编写按消费方拆分的通知调用。
   - 将 `AgentSessionService`、`AgentService`、`JobScheduleService`、`AgentTaskConversationService` 与 `PinService` 的公开写入方法迁移至 `withDomainTx`，保持 `src/main/remoteAccess/` 与 `src/main/ipc/` 处理器作为薄适配器将写入委托给归属服务。
3. **第 3 层（基线清零与参考文档 — A4–A5）**：
   - 将跨聚合写入（`GroupService`、`modelDeletionEffects`、`AgentSessionForkService`、`AiUsageRecordService`、`claudeContext` 及相关调用方）统一收敛到归属服务的 `*Tx` 方法，清零 `scripts/lint/table-ownership-baseline.mjs` 中的全部条目。
   - 更新 `docs/dev/references/data/database-patterns.md`（中英文配对文档）以记录已落地的 `withDomainTx`、`DomainEventBus` 与 `table-ownership` 契约，并将本 Agent Note 迁移至 `implemented/`。

## 兼容性与迁移

- 渐进迁移期间 `DbService.withWriteTx` 保持完全不变与可用，现有调用方、插件和尚未合并的 PR 不会遇到任何破坏性变更。
- 第 1 层中 `AgentWorkspaceService` 在发出 `withDomainTx` 事件的同时保留原有 `notifyDataApiDataChange` 调用，确保渲染端收敛与既有测试 100% 兼容，直到第 2 层接入统一的 `DataApiDataChange` 投影器。
- `main` 分支上已有的非归属表写入以精确的按文件、按表计数记录在 `scripts/lint/table-ownership-baseline.mjs` 中，确保 CI 保持通过的同时立刻拦截任何新增的非归属写入。
- 第 1 层回滚完全自包含：回退第 1 层 PR 即可将 `AgentWorkspaceService` 恢复为 `withWriteTx` 并移除 `domainEvents.ts`、`withDomainTx` 与 `table-ownership` 插件，不涉及任何数据库结构或磁盘迁移。

## 验收标准

- AC1 — `DbService.withDomainTx` 在 `BEGIN IMMEDIATE` 内同步执行，仅在最外层事务提交后通过 `DomainEventBus` 按 FIFO 顺序刷新发出的 `DomainEvent` 记录，在回滚时丢弃缓冲事件，并隔离监听器异常而不回滚已提交行或阻塞同级监听器。 (verification: unit)
- AC2 — `table-ownership/owner-only-write` 拒绝在归属数据服务之外对受保护核心表执行直接写入和排序键辅助写入（`.insert`、`.update`、`.delete`、`insertWithOrderKey`、`applyMoves`，含别名导入），同时允许只读查询和已审计的基线条目。 (verification: unit)
- AC3 — `AgentWorkspaceService` 将其公开事务写入（`findOrCreateByPathResult`、`update`、`reorder`、`reorderBatch`）接入 `withDomainTx`，仅在提交后发出 `workspace.created`、`workspace.updated` 和 `workspace.reordered`，在幂等无操作命中或事务回滚时不发事件，并保留既有的 `DataApiDataChange` 广播契约。 (verification: unit)
- AC4 — `MockMainDbService` 忠实镜像 `withDomainTx` 语义（嵌套缓冲、回滚丢弃、最外层提交后刷新），使基于 `setupTestDatabase()` 的 SQLite 单元与集成测试验证与生产 `DbService` 一致的事务与事件契约。 (verification: unit)
- AC5 — `DataApiDataChange` 与 `RemoteCatalogTracker` 作为读模型投影器订阅 `DomainEventBus`，使迁移至 `withDomainTx` 的数据服务变更无需每个调用方手动广播即可同时更新 Electron 窗口与远端目录流。 (verification: unit)
- AC6 — `src/main/remoteAccess/` 与 `src/main/ipc/` 中的公开命令处理器通过类型化命令边界将领域变更委托给聚合服务，消除重复的零散 SQLite 写入并缩减非归属写入路径。 (verification: unit)
- AC7 — `pnpm lint` 在 `agentWorkspaceTable`、`agentSessionTable`、`agentSessionMessageTable`、`agentTable`、`jobScheduleTable`、`agentTaskConversationTable` 和 `pinTable` 的 `table-ownership-baseline.mjs` 豁免清零后全部通过，且 `docs/dev/references/data/database-patterns.md` 记录了已落地的写入完整性与领域事件契约。 (verification: docs gate)

## 风险

- **第 1 层到第 2 层之间的双重广播窗口**：若在移除 `AgentWorkspaceService` 的手动 `notifyDataApiDataChange` 之前就让投影器订阅 `workspace.*` 事件，Electron 窗口可能收到重复的重拉信号。缓解措施：第 1 层暂不注册 `DataApiDataChange` 订阅者；第 2 层在同一个 PR 内按聚合将手动广播切换为投影器。
- **滥用空 `events: []` 绕过检查**：开发者可能为了通过 TypeScript 检查而机械传入 `events: []` 却未发出真实事件。缓解措施：审查约定要求任何写入型 `withDomainTx` 返回 `events: []` 时填写 `silentReason`，并在聚合单元测试中明确断言发出的领域事件。
- **基线长期停滞**：若 `table-ownership-baseline.mjs` 条目长期不清理，将削弱单所有者约束。缓解措施：精确记录按文件、按表的出现次数（即使在基线文件内也禁止新增写入），并将基线清零作为完成本 Spec 的显式 `AC7` 门禁。
