# Agent Note: 分离 Product Thread 与 Harness Thread 的归属与数据模型

Status: implemented

[English](2026-12-02-agent-thread-harness-ownership.md) | 中文

## 问题

在基线 `4429e727`（`origin/main` `daf4eb1a`）中，Cherry Studio 将 Product Thread（`agent_session` 与 `agent_session_message`）和 Harness Thread（`agent_session_context` 与 `agent_runtime_backend`）的职责混杂在相互重叠的列和 JSON 字段里：

1. **`agent_session_context.anchorMessageId` 同时承担了三种职责。** [AgentSessionContextService](../../../../src/main/data/services/AgentSessionContextService.ts) 中的 `branchTx` 通过 `WITH RECURSIVE ... UNION ... LIMIT 1`（且没有显式 `ORDER BY depth`）沿 `parentId` 向上爬树来推断分支归属哪个 Harness Thread；同时 `anchorMessageId IS NULL` 又在三套互不兼容的 detach 路径（`detachBranchTx`、退场 `pi` 解绑以及整会话解绑）中充当“已下线”标记。把上下文锚定在 `root` 或共享祖先上，还会导致原地编辑或 `/clear` 产生的兄弟分支在同一个原生线程上撞车。
2. **N:M 的 checkpoint 归属被强行塞进 1:1 消息字段加覆盖表。** 当原地 **编辑并重发** 基于共享前缀新建分支时，前缀中的每条助手消息同时存在于旧原生线程与分叉后的新原生线程中，且各自拥有不同的原生 checkpoint。将 `data.runtimeAnchor` 直接存在 [agent_session_message](../../../../src/main/data/db/schemas/agentSessionMessage.ts) 上，迫使 [AgentSessionForkOperations](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts) 和 [AgentSessionMessageService](../../../../src/main/data/services/AgentSessionMessageService.ts) 不得不在 `checkpointMapping.fork` 中额外维护一张影子覆盖表。
3. **原生线程标识被重复写到产品消息行上。** `agent_session_message.runtimeResumeToken` 与 `data.nativeSessionId` 把原生线程归属复制到了产品消息行，导致恢复查询（`getLastRuntimeResumeToken`、`getNativeSessionId`）和孤儿清理保留集合（`listAllRuntimeResumeTokens`）都要做双源拼接与过滤。
4. **`checkpointMapping` 成了一个过度重载的 JSON 杂物袋。** 在 [agentSessionContext](../../../../src/main/data/db/schemas/agentSessionContext.ts) 中，单个 JSON 列同时混放了 adapter 投影进度（`root`、`child`）、Claude 回放元数据（`claudeCodeReplay`）、fork checkpoint 覆盖映射（`fork`）以及历史接力标记（`referenceHistory`）。
5. **跨运行时改绑智能体暴露了相互打架的归属规则。** 从 [PR #24304](https://github.com/CherryHQ/cherry-studio/pull/24304) 与 [Issue #25795](https://github.com/CherryHQ/cherry-studio/issues/25795) 可以看出，当“活跃分支上下文覆盖 `agent.type`”碰上“改绑智能体即切换运行时”时，两者发生直接冲突。如果在 `PATCH agentId` 阶段就急切解绑上下文并在 `agent_session_message` 全表刷写 `data.runtimeHistoryOnly`，即使用户发消息前立刻切回、或目标运行时启动失败，旧线程的原生恢复与 fork 能力也会被不可逆地破坏，还会误伤同会话内的其他兄弟分支。
6. **内存连接池按 `sessionId` 而非 `contextId` 索引。** [AgentSessionRuntimeService](../../../../src/main/ai/agentSession/AgentSessionRuntimeService.ts) 将连接拆成按 `sessionId` 索引的 `entries` 与按 `contextId` 索引的 `secondaryRoots`，使切分支、后台恢复接管与生命周期释放变得格外复杂。

本说明补充[运行时契约](./2026-10-17-agent-runtime-contract.md)与[历史操作边界](./2026-11-08-agent-history-operation-boundaries.md)，并在两点上部分取代[时间线与上下文迁移提案](../../implemented/architecture/2026-11-19-agent-session-timeline-and-context-transfer.md)：其一，在用户与助手消息上统一引入不可变的 `context_id` 溯源列（推翻其第 1 节“不需要助手上下文列”的限制）；其二，将第 5 节“切走后长期保留旧原生存储”替换为切换落盘后的 `reclaimable` 状态流转与定向 autoGC。

## 决策

### 1. 核心归属不变量

1. **Product Layer 只持有不可变的对话树事实与展示内容。** [agent_session](../../../../src/main/data/db/schemas/agentSession.ts)、`agent_session_message` 与 `agent_session_message_part` 负责消息树、分支选中点（`activeNodeId`）、时间线位置（`pos`）、消息分片以及目标智能体配置（`agentId`、`model`）。产品消息行绝不承载可变的 harness 存活状态或封条标记。
2. **Harness Layer 持有运行时类型、原生线程身份、生命周期状态、N:M 检查点、历史接力状态与 Durable SQLite 存储占用声明。** `agent_session_context`（即 Harness Thread）、`agent_session_context_checkpoint` 与仅用于 `pi-durable` 按存储粒度的 SQLite 文件锁/恢复追踪表 [agent_durable_store](../../../../src/main/data/db/schemas/agentDurableStore.ts) 共同掌管全部原生执行绑定与存储声明——不再存在中间表 `agent_runtime_backend`。
3. **严格区分“历史由谁生产”和“下一轮去哪里执行”。** Fork、恢复和诊断所需的历史溯源只看 `message.contextId -> context.runtimeKind`（外加 `durableStoreId` / `localProviderId` / `runtimeMeta.configDir`）；而下一轮的执行路由、模型过滤和界面门控遵循会话当前绑定的 `agent.type`（对 `local` 智能体还包括 provider 绑定），通过单一纯决策函数结合选中分支当前上下文计算切换策略。

#### 类型层与架构边界约束

上述不变量通过 TypeScript（编译期）、Oxlint（模块导入边界）与 SQLite（持久化运行期约束）三层联合强制执行，而非依赖人工约定：

```typescript
declare const idKind: unique symbol
type Brand<K extends string> = string & { readonly [idKind]: K }

export type ProductSessionId = Brand<'product-session'>
export type ProductMessageId = Brand<'product-message'>
export type HarnessContextId = Brand<'harness-context'>
export type DurableStoreId = Brand<'durable-store'>
export type NativeThreadId = Brand<'native-thread'>

export type HandoffState =
  | { readonly status: 'none'; readonly cutoffMessageId: null }
  | { readonly status: 'pending'; readonly cutoffMessageId: ProductMessageId }
  | { readonly status: 'delivered'; readonly cutoffMessageId: ProductMessageId }

export type PendingHarnessContext = {
  readonly id: HarnessContextId
  readonly sessionId: ProductSessionId
  readonly durableStoreId: DurableStoreId | null
  readonly localProviderId: string | null
  readonly configDir: string | null
  readonly kind: LiveRuntimeKind
  readonly status: 'pending'
  readonly nativeThreadId: NativeThreadId | null
  readonly handoff: HandoffState
}

export type ActiveHarnessContext = {
  readonly id: HarnessContextId
  readonly sessionId: ProductSessionId
  readonly durableStoreId: DurableStoreId | null
  readonly localProviderId: string | null
  readonly configDir: string | null
  readonly kind: LiveRuntimeKind
  readonly status: 'active'
  readonly nativeThreadId: NativeThreadId
  readonly handoff: Exclude<HandoffState, { status: 'pending' }>
}

export type ReclaimableHarnessContext = {
  readonly id: HarnessContextId
  readonly sessionId: ProductSessionId
  readonly durableStoreId: DurableStoreId | null
  readonly localProviderId: string | null
  readonly configDir: string | null
  readonly kind: RuntimeKind
  readonly status: 'reclaimable'
  readonly nativeThreadId: NativeThreadId | null
}

export type HarnessContext =
  | PendingHarnessContext
  | ActiveHarnessContext
  | ReclaimableHarnessContext

export interface TargetAgentRuntime {
  readonly kind: LiveRuntimeKind
  readonly agentId: string
  readonly agentUpdatedAt: string
  readonly localProviderId?: string | null
  readonly claudeConfigDir?: string | null
}

export interface HistoricalProvenance {
  readonly contextId: HarnessContextId
  readonly kind: RuntimeKind
  readonly status: HarnessContext['status']
}

declare const executionPlanProof: unique symbol
declare const checkpointProof: unique symbol
declare const reclaimProof: unique symbol

export type ExecutionPlan =
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'reuse'
      readonly target: TargetAgentRuntime
      readonly context: ActiveHarnessContext
    }
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'create_fresh'
      readonly target: TargetAgentRuntime
      readonly handoffCutoffMessageId: ProductMessageId | null
      readonly supersedesPriorSessionContexts: boolean
    }

export interface VerifiedContextCheckpoint {
  readonly [checkpointProof]: true
  readonly context: ActiveHarnessContext
  readonly messageId: ProductMessageId
  readonly anchor: RuntimeForkAnchor
}

export interface VerifiedStorageReclaim {
  readonly [reclaimProof]: true
  readonly ownerId: string
  readonly kind: 'pi-durable' | 'claude-code'
  readonly filePath: string
}

export type ForbiddenHarnessFields = {
  runtimeHistoryOnly?: never
  runtimeAnchor?: never
  nativeSessionId?: never
  runtimeResumeToken?: never
}
```

- **Branded ID 身份隔离：** `ProductSessionId`、`ProductMessageId`、`HarnessContextId`、`DurableStoreId` 与 `NativeThreadId` 禁止在运行时连接表（`Map<HarnessContextId, RuntimeEntry>`）与数据库调用之间混传会话、消息、上下文、Durable 存储与原生线程 ID。
- **按状态窄化的 `HarnessContext`：** `resumeNativeThread(ctx: ActiveHarnessContext)` 在编译期保证 `nativeThreadId` 非空且历史接力已完成；`deliverHandoff` 仅接收 `handoff.status === 'pending'` 的 `PendingHarnessContext`；`enqueueScopedAutoGc` 仅接收 `ReclaimableHarnessContext`。
- **运行时角色隔离与能力令牌：** `TargetAgentRuntime` 与 `HistoricalProvenance` 为互不兼容的独立类型。`AgentSessionRuntimeService` 分发入口仅接收由 `resolveExecutionTransition` 签发的 `ExecutionPlan`（`'reuse' | 'create_fresh'`）；原生 fork/edit 仅接收经 `(context, message)` 与 `active` 上下文校验签发的 `VerifiedContextCheckpoint`；物理文件删盘仅接收通过共享声明、活跃连接、恢复状态与 sidecar 门禁后签发的 `VerifiedStorageReclaim`。
- **一次性写入溯源与 `never` 封杀：** `AgentSessionMessageStoredData` 交叉合并 `ForbiddenHarnessFields`（`never`），使封条或原生锚点字段在类型检查阶段直接报错。消息的 `contextId` 仅允许在创建消息或 `context_id IS NULL` 初始绑定时写入，更新与局部修补 DTO 中均不暴露该字段。

| 不变量 | TypeScript（编译期） | Oxlint（架构边界） | SQLite（持久化） |
| --- | --- | --- | --- |
| `active` 上下文必有 `nativeThreadId` | `ActiveHarnessContext.nativeThreadId: NativeThreadId` | — | `CHECK (status != 'active' OR native_thread_id IS NOT NULL)` |
| 待交付接力必有截断消息 | `HandoffState` 判别联合类型 | — | `CHECK (handoff_status != 'pending' OR handoff_cutoff_message_id IS NOT NULL)` |
| `pi-durable` 持有 Durable 存储 | `durableStoreId: DurableStoreId` | — | `durable_store_id` 外键 -> `agent_durable_store(id) ON DELETE RESTRICT` |
| N:M 检查点无悬空引用 | `VerifiedContextCheckpoint` 能力令牌 | 禁止渲染层与 `AgentSessionService` 导入检查点查询 | `PRIMARY KEY (context_id, message_id)` 且双侧外键设 `ON DELETE CASCADE` |
| 产品消息不混入 harness 封条 | `ForbiddenHarnessFields`（`never`）与 Write-Once 签名 | 保持 `AgentSessionMessageService` 不依赖运行时驱动 | 在迁移中直接删除 `runtime_resume_token` |
| AutoGC 保护共享或存活存储 | `VerifiedStorageReclaim` 凭证与 `ReclaimableHarnessContext` | 物理删盘工具仅允许 `agentOrphanSweep` 与定向 autoGC 导入 | 在 `SequencerByKey` 内再次复核无 `pending`/`active` 引用与 sidecar |

### 2. 目标数据模型（追加式 SQLite 迁移）

通过 `migrations/sqlite-drizzle/` 中的追加迁移 `0047_agent_thread_harness_ownership.sql` 一次性完成单轨表结构收敛，不重写已发布迁移，也不在 `agent_session` 上新增 `runtime_type` 列：

```text
agent (target config: type, instructions, model, tools)
  │ 1:N (mutable target assignment)
  ▼
agent_session (Product Thread: id, ownerSessionId, type, agentId, workspaceId, model, activeNodeId, lastPos)
  ├── 1:N ──▶ agent_session_message
  │             + contextId (nullable FK -> agent_session_context.id, immutable provenance for user & assistant)
  │             - dropped: runtimeResumeToken
  │             - prohibit: data.runtimeHistoryOnly
  │
  └── 1:N ──▶ agent_session_context (Harness Thread)
                + runtimeKind: 'pi-durable' | 'claude-code' | 'local' | 'pi'
                + durableStoreId: text nullable FK -> agent_durable_store(id) ON DELETE RESTRICT
                + localProviderId: text nullable FK -> agent_provider(id) ON DELETE RESTRICT
                + runtimeMeta: json nullable ({ configDir? })
                + status: 'pending' | 'active' | 'reclaimable' (CHECK: status != 'active' OR native_thread_id IS NOT NULL)
                + handoffCutoffMessageId: text nullable (points to branch cutoff message for reference history)
                + handoffStatus: 'none' | 'pending' | 'delivered'
                ~ projectionState (renamed from checkpointMapping: 'root', 'child', 'claudeCodeReplay', 'referenceHistory')
                - dropped: backendId, anchorMessageId, bindingState, localModel
                │
                ├── 1:N ──▶ agent_session_context_checkpoint
                │             PK (contextId, messageId), ON DELETE CASCADE to both parents
                │             checkpoint (opaque RuntimeForkAnchor JSON)
                │
                └── N:1 ──▶ agent_durable_store (pi-durable SQLite fileName, state, needsRecoveryCheck)
```

关键表约束与规则：

- **去掉 `agent_runtime_backend` 的单轨字段设计：** `runtimeKind`、`durableStoreId`、`localProviderId` 与 `runtimeMeta` 直接落在 `agent_session_context` 上。`claude-code` 仅按需记录 `{ configDir }`；`pi-durable` 引用专属的 `agent_durable_store` SQLite 文件记录；`local` 直接引用 `agent_provider` 而不再持久化会过期的 `local_model` 快照（运行时动态读取 provider 最新配置，会话级模型覆盖留在 `agent_session.model`）。
- **`agent_session_context.status` 替代 `bindingState` 与 `anchorMessageId IS NULL`：**
  - `pending`：原生存储或线程尚未确认创建前的预留意图。
  - `active`：已绑定存活原生线程（`nativeThreadId IS NOT NULL`），可用于 resume、原生 fork/edit 以及孤儿清理存储保护。
  - `reclaimable`：因运行时/provider/configDir 切换、退场 `pi` 迁移、缺文件重建或分支替换而退役；不能再用于 resume 或原生 fork/edit，并释放存储占用以供 GC 回收，同时保留元数据行以确保 `agent_session_message.contextId` 外键完整。
- **显式接力状态追踪：** `handoffCutoffMessageId` 与 `handoffStatus`（`'none' | 'pending' | 'delivered'`）替代过载的 fork/history 标记。当 `handoffStatus === 'pending'` 时，[readSessionHistory](../../../../src/main/ai/agentSession/sessionHistory.ts) 读取截止到 `handoffCutoffMessageId` 的产品历史，并在原生入队/激活确认的同一事务中将 `handoffStatus` 更新为 `'delivered'`，确保参考历史只注入一次且可幂等恢复。
- **统一的 `agent_session_message.context_id`：** `user` 输入（演进自 `inputContextId`）与 `assistant` Run 统一携带指向 `agent_session_context.id` 的不可变 `context_id`（导入历史或纯本地系统行可为 `null`），并建 `(context_id)` 索引以加速引用判断。
- **复合主键表 `agent_session_context_checkpoint`：** 以 `(context_id, message_id)` 为复合主键并建 `(message_id)` 索引，两侧外键均设 `ON DELETE CASCADE`。删除消息或会话时自动清理，原地编辑共享前缀时可分别为 `H_old` 和 `H_new` 保存独立检查点而不覆写历史。

### 3. 分支上下文解析与纯函数 `resolveExecutionTransition`

用两个确定性函数取代基于 `anchorMessageId` 的递归爬树：

1. **`resolveBranchContextTx(sessionId, branchHead)`：** 从 `branchHead` 沿 `parentId` 回溯到最近一条 `contextId != null` 的消息行，遇到 `data-clear` 边界或 `root` 即停止（未挂载消息时回退匹配对应 `handoffCutoffMessageId` 的未挂靠分支/根上下文）。稳态下只需检查 `branchHead` 一行（O(1)），且绝不会因为共享祖先锚点而使兄弟分支串线。
2. **纯函数 `resolveExecutionTransition(input)`：** 结合 `targetAgent`（`kind`、`localProviderId`、`claudeConfigDir`）、`branchContext` 与 `hasVisibleHistory` 做出唯一决策：
   - 若 `!branchContext || branchContext.status !== 'active'` -> `{ kind: 'create_fresh', handoffCutoffMessageId: hasVisibleHistory ? branchHead : null, supersedesPriorSessionContexts: false }`。
   - 若 `branchContext.kind !== targetAgent.kind`（任意 `pi-durable`、`claude-code`、`local` 之间的跨运行时切换），或 `targetAgent.kind === 'local'` 且 `localProviderId` 变化，或 `targetAgent.kind === 'claude-code'` 且 `claudeConfigDir` 变化 -> `{ kind: 'create_fresh', handoffCutoffMessageId: hasVisibleHistory ? branchHead : null, supersedesPriorSessionContexts: true }`。
   - 其余情况（`branchContext.status === 'active'` 且运行时、provider 与 `configDir` 均一致）-> `{ kind: 'reuse', context: branchContext }`。

所有运行时切换场景——导入历史续写、退场 `pi`/`dsh` 续写、缺失原生存储重建、跨 Harness 改绑智能体（`pi-durable` <-> `claude-code` <-> `local`）以及 `local` provider 就地切换——全部收敛为同一个 `create_fresh(handoffCutoffMessageId)` 原语。非空会话也绝不禁止在 `local` 智能体或不同 provider 之间无缝切换。

### 4. 跨 Harness 改绑与切换后定向 AutoGC

`claude-code`、`pi-durable` 与 `local` 智能体/provider 之间的改绑采用“发送时延迟切换 + 切过即刻定向回收”策略：

1. **在 `ai.agent.session.reassign` IpcApi 命令（[AgentLifecycleService](../../../../src/main/ai/agents/AgentLifecycleService.ts) `reassignSession`，经 `agentSessionService.update` 落库）阶段：**
   - `PATCH /agent-sessions/:sessionId` 拒绝 `agentId`：关闭活跃运行时连接属于非数据副作用，不得挂在 DataApi 写操作上。
   - 获取 Session 锁，校验不存在未结算的活跃 Run、排队输入或跨会话投递，并关闭运行时（或 `local` provider）不再匹配目标智能体的活跃连接。
   - 允许已有消息的非空会话在 `pi-durable`、`claude-code`、`local` 智能体之间自由更新 `agentId`；当智能体类型或 provider 改变时清除不兼容的 `agent_session.model` 覆盖。
   - **改绑阶段不修改任何 `agent_session_context`、`agent_session_context_checkpoint` 或 `agent_session_message`。** 若用户在发送前切回原智能体，可无损继续原 `active` 上下文；若目标运行时首轮初始化或提交失败，旧原生线程依然完好无损。
2. **在改绑后的首次真实发送阶段：**
   - `resolveExecutionTransition` 返回 `create_fresh(handoffCutoffMessageId = branchHead)`。
   - 主进程创建新上下文 `H2`（`status = 'pending'`、`handoffStatus = 'pending'`、`handoffCutoffMessageId = branchHead`），将新用户输入以 `contextId = H2.id` 落库，并通过 `readSessionHistory(sessionId, H2.handoffCutoffMessageId)` 将参考历史提供给目标驱动。
   - 一旦 `H2` 确认原生入队/激活（`status -> 'active'`、`handoffStatus -> 'delivered'`），在**同一个同步 `withWriteTx` 事务**中：
     - 将该 `sessionId` 下所有非 `H2` 的旧上下文流转为 `status = 'reclaimable'`（仍被其他地方占用的存活子代理上下文除外）。
     - 保持全部 `agent_session_message`、part 和附件原封不动，历史对话记录完全可读。
3. **切换后异步定向 AutoGC（脱离发送热路径）：**
   - 切换提交成功后，立即通过所属驱动按 key 串行化的 `SequencerByKey`，异步触发一次仅针对新近变为 `reclaimable` 的 `durableStoreId` / `nativeThreadId`（及 `configDir`）的**定向 AutoGC**。
   - 删盘前必须通过严格的共享存储安全门禁：
     - **Pi Durable（`reclaimable` 的 `.sqlite` 存储）：** 仅当数据库中不再有任何 `status IN ('pending', 'active')` 的 `agent_session_context` 引用该 `durableStoreId`（从而保护共享同一存储的独立 Fork 会话与活跃子归档）、[PiDurableRuntimeDriver](../../../../src/main/ai/runtime/piDurable/PiDurableRuntimeDriver.ts) 内存中无活跃 owner、`store.needsRecoveryCheck = false`，且不存在 `-wal`/`-shm`/`-journal` sidecar 文件时，才允许删除文件。
     - **Claude Code（`reclaimable` 的 `.jsonl` 记录）：** 仅当数据库中不再有任何 `status IN ('pending', 'active')` 的上下文且内存中无活跃连接引用该 `nativeThreadId` 时，才允许删除文件。
   - 已被数据库明确标记为 `reclaimable` 的目标，无需像未知磁盘孤儿那样等待启发式的 `freshnessGateMs` 时间窗；若当下遇到文件被占用或存在未清理 sidecar，定向 AutoGC 静默跳过不报错，由定时任务 [agentOrphanSweep](../../../../src/main/ai/agents/agentOrphanSweep.ts) 在后续周期兜底回收。

### 5. 编辑、分叉、子代理与运行时连接归属

- **原地编辑（Edit and resend）：** 针对目标输入 `u_target` 及其前驱边界 `prev`：
  - 查询 `agent_session_context_checkpoint(u_target.contextId, prev.id)`。
  - 若检查点存在且 `u_target.contextId` 为 `active`，调用驱动原生 fork，将重映射后的前缀检查点写入新上下文 `H_new` 对应的检查点行（绝不修改 `H_old` 的检查点），替换被编辑子树并写入 `u_new.contextId = H_new.id`。
  - 若检查点不存在（例如首条输入，或跨运行时/provider 切换、`/clear`、导入历史、退场 `pi` 后的第一条输入），无需原生 fork，直接分配新 `H_new`（`handoffCutoffMessageId = prev.id === root ? null : prev.id`、`handoffStatus = 'pending'`）。
  - 若替换分支后旧独占 `contextId` 已没有任何存活消息引用，将其流转为 `reclaimable` 并触发定向 AutoGC。
- **独立分叉（Fork）：** 校验选中的助手消息 `m` 具有指向 `active` 上下文的 `contextId`，且 `agent_session_context_checkpoint(m.contextId, m.id)` 存在。跨越 `/clear` 的前缀直接按 `message.contextId` 分组 fork；属于已退役或空上下文的历史段落以 `contextId = null` 作为纯产品历史复制。
- **子代理（Subagents）：** 子归档保留 `parentContextId`、`spawnToolCallId` 与 `ownerSessionId`，继承 `durableStoreId`，并作为 `pending`/`active` 引用阻止共享 Durable 存储被误回收。
- **`AgentSessionRuntimeService` 收敛：** 用统一的主注册表 `Map<contextId, RuntimeEntry>` 替代拆分在 `entries`（按 `sessionId`）与 `secondaryRoots`（按 `contextId`）两张表的连接管理，仅保留轻量级的 `Map<sessionId, contextId>` 前台活跃指针供 UI 流订阅和停止按钮路由。

### 6. 存量库回填与跨版本升级/脏数据压力测试方案

鉴于历史版本已经历过多次数据形态断层（内联 `data.parts`、无树约束平铺消息、无 context 表的老会话、`dsh`/`pi` 运行时、`local` CLI 提供商），迁移实现与测试验证必须满足以下刚性要求：

1. **O(N) 集合式回填规则：**
   - 将 `agent_runtime_backend` 折叠收敛到 `agent_durable_store`（仅保留 Pi Durable 行）与 `agent_session_context` 字段（`runtime_kind`、`durable_store_id`、`local_provider_id`、`runtime_meta`）。
   - 严禁按消息行逐行执行递归 CTE。`message.context_id` 回填必须采用基于历史 `agent_session_context` 锚点与拓扑的线性批量传递，并在有效时保留已有 `input_context_id`。
   - `agent_session_context_checkpoint` 回填时让 `fork` 映射优先于 `message.data.runtimeAnchor`（`INSERT ... ON CONFLICT DO UPDATE`），并用 `WHERE EXISTS (SELECT 1 FROM agent_session_message ...)` 与 `json_valid(...)` 过滤悬空或损坏记录，确保脏数据不会触发 `FOREIGN KEY` 或 JSON 解析异常。
   - 将 `dsh`/`pi` 智能体规范化为 `pi-durable`，将退场 `pi` 上下文以及锚点悬空（`anchor_message_id` 在消息表中已不存在）的上下文直接标为 `reclaimable`，有效已绑定上下文标为 `active`。
   - 在 `0047` 中直接删除废弃列（`runtime_resume_token`、`anchor_message_id`、`binding_state`、`backend_id`、`local_model`）与 `agent_runtime_backend` 表。
2. **6 个历史发布基线直升矩阵：** 复用 [applyMigrations.populated.test.ts](../../../../src/main/data/db/__tests__/applyMigrations.populated.test.ts) 与 [agentNativeContextMigration.test.ts](../../../../src/main/data/db/__tests__/agentNativeContextMigration.test.ts) 的 `setupTestDatabase({ beforeMigration })` 与 `baselineMigrationsFolder`，在真实文件型 SQLite 上验证从 6 个已发布版本基线一步升级到最新：
   - `v2.1.6`（`0026_clammy_the_renegades`）：无 context 表、内联 `data.parts`、`dsh`/`pi`/`claude-code` 共存、纯 `runtime_resume_token`。
   - `v2.1.10`（`0029_sloppy_pandemic`）：引入 `0031_agent_native_contexts` 前的最后一个基线。
   - `v2.2.0`（`0035_agent_session_task_ownership`）：早期 `agent_session_context` + 无树约束 `parent_id` + 内联 `data.parts`。
   - `v2.2.2`（`0037_agent_avatar`）：V1→V2 桥接基线（早于 `0039`/`0040` 树回填/约束与 `0042` 独立 part 表）。
   - `v2.2.4`（`0043_agent_session_head_recovery`）：独立 part 表 + 树约束 + 含 `root`/`child`/`fork` 的 `checkpoint_mapping` + 混合运行时。
   - `v2.2.6`（`0044_agent_provider_storage`）：引入 `local` CLI 提供商绑定（`agent_provider`、`local_provider_id`、`local_model`）。
3. **10 类高危脏数据注入场景（跨基线覆盖）：**
   - `anchor_message_id` 悬空指向已删除或不存在的消息。
   - `checkpoint_mapping.fork` 引用已删除 `message_id`、`NULL`/空串/`"{}"` 或畸形 `runtimeAnchor` JSON。
   - 同一 `(context_id, message_id)` 同时出现在 `message.data.runtimeAnchor` 与 `checkpoint_mapping.fork`。
   - 同会话内多个不同 Durable store 拥有相同的自增 `conversationId`（如均为 `"1"`）。
   - 共享祖先 `anchor_message_id` 下挂着多条混合运行时的分叉兄弟分支。
   - 孤儿会话（`agent_id = NULL`）、软删除的 `pi`/`dsh` 智能体、带 `owner_session_id` 子归档的软删除会话。
   - 仅有 `runtime_resume_token`、没有任何 `agent_session_context` 行的古早消息。
   - 升级瞬间处于中断/未结算状态的记录（`status = 'pending'`、`delivery_status IN ('accepted', 'delivering')`、`data.stagedFollowup = 1`、`needs_recovery_check = 1`，以及 `input_context_id` 指向曾被 detach 的上下文）。
   - 与根会话和独立 Fork 会话共享 Durable store 的 Subagent 子归档。
   - 在已升级的新版应用中导入还原旧版（`v2.2.2`/`v2.2.4`）数据库备份。
4. **3 层升级后验证闭环 + 真库回放工具：**
   - **第 1 层（数据库完整性）：** `PRAGMA integrity_check = ok`、`PRAGMA foreign_key_check = []`、消息正文/part/附件/FTS5 检索零丢失，以及连续两次 `applyMigrations` + `SeedRunner` 的严格幂等。
   - **第 2 层（升级后业务流）：** 无异常读取所有历史会话，通过 `handoffCutoffMessageId` 续聊退场 `pi` 与导入会话，执行改绑（`pi-durable`/`claude-code`/`local`）+ 未发前无损切回 + 实发切换 + 定向 AutoGC（校验共享 Fork 不被误删），以及对切换后新轮次执行原生 fork/edit。
   - **第 3 层（大库性能压测与执行计划）：** 构造包含 50,000+ 消息、200,000+ part、1,000+ 上下文、2,000 层深度长链与 20 路兄弟分叉树的合成大库，测量迁移耗时（杜绝 O(N²) 启动卡顿）并验证高频查询（`resolveBranchContext`、`listSessionMessages`、`reclaimableDurableStores`、`readHistoryActions`）的 `EXPLAIN QUERY PLAN` 不退化为全表扫描；同时提供非破坏性的本地真实 `cherry.db` 副本回放校验脚本。

### 7. 交付结构

1. **PR #24304 对齐：** 不从 `origin/main` 合入未提交的 `data.runtimeHistoryOnly` / `PATCH` 阶段急切解绑逻辑，确保产品消息绝不写入临时封条。
2. **Spec 与单轨收敛一次完成：** 将本 Spec 与单轨迁移（`0047`）、`agent_durable_store` + `agent_session_context`、统一 `resolveBranchContextTx` + `resolveExecutionTransition`、跨智能体/跨 provider 无缝 `create_fresh` 接力、切换后定向 AutoGC、`Map<contextId, RuntimeEntry>` 收敛，以及 6 基线脏数据与性能压测套件随单次清洁收敛一并交付。

## 备选方案

- **保留中间表 `agent_runtime_backend` 并分两期下线：** 已否决；一旦 `runtime_kind` 直接落在 `agent_session_context` 上，该表即为纯冗余间接层；仅 `pi-durable` 需要共享的 SQLite 文件注册表（`agent_durable_store`）。
- **在 `PATCH agentId` 阶段急切解绑并刷写 `message.data.runtimeHistoryOnly`：** 已否决；因为它在目标运行时真正执行前就破坏性改写上下文与消息，导致误切无法无损切回、整会话兄弟分支被连坐，且迫使 10 余个查询路径到处过滤封条标记。
- **切走后长期以 `sealed` 状态保留旧原生存储（`2026-11-19` §5 方案）：** 已否决；为避免无限膨胀的磁盘占用及跨运行时历史段原生 fork 维护成本，改为确认切换后即时释放并由定向 AutoGC 回收物理存储，产品消息仍完整可读并作为接力上下文。
- **在 `agent_session` 表新增 `runtime_type` 列：** 已否决；会在 `agent.type` 与 `agent_session_context.runtime_kind` 之外制造第三份需要同步的真相源。
- **照搬 T3Code 的完整事件溯源架构（`orchestration_v2_events` + Outbox + 15 张投影表）或取消会话内消息树：** 已否决；Cherry Studio 基于本地 `better-sqlite3` 同步事务无需引入事件溯源的复杂度，仅吸收 T3Code 清晰的实体分层（`AppThread` vs `ProviderThread`、显式生命周期状态、不可变 Run 归属、纯切换策略函数与显式接力状态），同时保留同步事务与会话内兄弟分支树。

## 验证

- AC1 — `agent_session_message` 上的不可变 `context_id` 归属与 `agent_session_context_checkpoint` 的复合主键 `(context_id, message_id)`（移除 `checkpointMapping.fork`）已随 `migrations/sqlite-drizzle/0047_agent_thread_harness_ownership.sql`、`src/main/data/db/schemas/agentSessionContext.ts` 与 `src/main/ai/agentSession/threadOwnership.ts` 落地，并由 `src/main/ai/agentSession/__tests__/threadOwnership.test.ts` 与 `src/main/ai/agentSession/fork/__tests__/publication.test.ts` 验证。
- AC2 — `resolveBranchOwnershipTx` 与 `resolveExecutionTransition` 在空会话、导入历史、退役运行时、缺失原生文件、跨运行时切换与本地 provider 切换中的确定性决策由 `src/main/ai/agentSession/threadOwnership.ts` 实现，并由 `src/main/ai/agentSession/__tests__/threadOwnership.test.ts` 验证。
- AC3 — 通过 `ai.agent.session.reassign`（`src/main/ai/agents/AgentLifecycleService.ts`）仅关闭不兼容活跃连接而不改写上下文或消息，使切回与首轮失败均无损保留原原生线程，由 `src/main/ai/agentSession/__tests__/threadOwnershipCutover.test.ts` 验证。
- AC4 — 目标运行时首轮提交时原子完成 `pending -> active` 与 `handoff_status = 'delivered'` 并将旧上下文转为 `reclaimable`、同时旧消息可读且新回合支持分叉/编辑，由 `src/main/ai/agentSession/__tests__/threadOwnershipCutover.test.ts` 验证。
- AC5 — 带共享引用、活跃连接、恢复标记与 sidecar 安全门禁的异步作用域 autoGC 及 `agentOrphanSweep` 兜底由 `src/main/ai/runtime/verifiedStorageUnlink.ts`、`src/main/ai/runtime/registerDrivers.ts` 与 `src/main/ai/agents/agentOrphanSweep.ts` 实现，并由 `src/main/ai/agentSession/__tests__/threadOwnershipCutover.test.ts` 与 `src/main/services/trash/__tests__/agentOrphanSweep.test.ts` 验证。
- AC6 — `agent_session_context.status`（`pending | active | reclaimable`）取代 `anchor_message_id IS NULL` 过载与孤儿清扫中的废弃消息列由 `migrations/sqlite-drizzle/0047_agent_thread_harness_ownership.sql` 与 `src/main/data/services/AgentSessionContextService.ts` 实现，并由 `src/main/ai/agentSession/__tests__/threadOwnership.test.ts` 与 `src/main/services/trash/__tests__/agentOrphanSweep.test.ts` 验证。
- AC7 — `src/main/ai/agentSession/AgentSessionRuntimeService.ts` 改为以 `contextId` 为主键加前景会话指针，由 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts` 与 `src/main/ai/agentSession/__tests__/threadOwnershipCutover.test.ts` 验证。
- AC8 — 覆盖六个发布基线（`v2.1.6`/`0026` 至 `v2.2.6`/`0044`）与十类脏数据故障场景、完整性/外键校验及幂等重跑的迁移测试位于 `src/main/data/db/__tests__/agentThreadModelUpgrade.test.ts`。
- AC9 — 升级后读取历史会话、退役/导入交接续跑、跨运行时重分配/切回/切换/autoGC 与新回合分叉编辑由 `src/main/data/db/__tests__/agentThreadModelUpgrade.test.ts` 与 `src/main/ai/agentSession/__tests__/threadOwnershipCutover.test.ts` 验证。
- AC10 — 50,000+ 消息合成压测迁移与热点查询 `EXPLAIN QUERY PLAN` 索引断言位于 `src/main/data/db/__tests__/agentThreadModelUpgrade.stress.test.ts`。
- AC11 — 品牌化 ID、状态收窄 `HarnessContext`、`ForbiddenHarnessFields` 与 `ExecutionPlan`/`VerifiedContextCheckpoint`/`VerifiedStorageReclaim` 凭证在 `src/main/ai/agentSession/threadOwnership.ts`、`src/main/ai/runtime/verifiedStorageUnlink.ts` 与 `docs/dev/references/ai/README.md`（`INV-AI-05`）中强制实施，并由 `src/main/ai/agentSession/__tests__/threadOwnership.test.ts` 验证。

## 影响

- 中间版本的真实用户 SQLite 文件可能包含上述 10 类之外的未知脏数据组合（需在发布前通过非破坏性回放脚本在真实 `cherry.db` 副本上提前扫雷）。
- 若 `context_id` 回填实现为逐行递归查询而非线性集合批量传递，在深链或大消息量用户库上会引发启动卡顿。
- 若定向 AutoGC 删盘未走驱动按 backend 串行化的 `SequencerByKey`，或在 unlink 前未再次复核数据库声明与文件 inode/sidecar 状态，可能与并发 Fork 发布、备份还原或 Durable sidecar 创建发生竞态。
