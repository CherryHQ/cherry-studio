# Cherry Studio Personal Assistant M1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用户从唯一的个人助理入口提交带附件的工作，通过卡片拿到成果，重启后继续修改同一份成果，且普通工作会话保持原有行为。

**Architecture:** 主进程绑定固定的 Pi Durable 总管，沿用现有工作会话、Delivery、文件关系和执行锁。总管选择执行者和材料，Main 核验权限、锚点与修订，工作卡从已提交的公开记录读取。工作会话由 Cherry Assistant 或用户选定的兼容智能体执行。

**Tech Stack:** Electron、TypeScript、React、TanStack Router、Pi Durable、Drizzle SQLite、Vitest、Playwright。

**Spec:** [个人助理与按需项目协调](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.zh.md) · [English](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.md) · [总路线图](2026-12-17-personal-assistant-roadmap.md) · [M2](2026-12-17-personal-assistant-m2.md)

## Global Constraints

- 本文是执行计划。勾选项均待实施。任务按依赖顺序推进，新增文件按对应任务创建。文中的函数签名和持久化形态供实现使用，现有公开契约优先保持兼容。原生 `session_send`、`session_create` 和普通 Cherry Assistant 的语义保留。
- 计划以 `0ee5fb3949` 为实施参考。工作区环境、文件投递和任务审计接口的基线差异见总路线图。实施先核对目标分支的 `.node-version`、`package.json`、锁文件与最新迁移。运行 `pnpm install` 和 `pnpm check --plan`。不得在旧检出另造主线已有能力。
- 产品代码放在 Spec 后续实施分支。按仓库 Spec 流程与实际 PR 状态安排堆叠，各层声明覆盖的 AC。M1 完成后 Spec 继续保持 `proposed`。此计划不要求现在推送或创建 PR。
- 使用同步 `DbService.withWriteTx`，禁止在事务内等待模型、网络、复制文件或用户操作。数据库测试使用 `setupTestDatabase()` 与生产迁移，按仓库故障证据规范保存失败及通过结果。先读 [开发指南](../../dev/contrib/development.md)、[测试指南](../../dev/references/testing/README.md)、[数据规则](../../dev/references/data/README.md)、[迁移说明](../../../migrations/README.md)与相关目录 README。
- 主进程路径用 `application.getPath`，权限沿用现行分类器。SQLite 数据走 DataApi，命令走 IpcApi。监听器与恢复任务由生命周期管理。前端遵循 [DESIGN.md](../../../DESIGN.md)，使用 `@cherrystudio/ui`、Tailwind CSS、i18next。
- 用户输入、受管派工和定时工作保留真实来源。一个总管最多一个活跃循环。M1 不开放独立 Projects 页面、项目递归、通用 `manual`、新记忆系统、计划初始化或任意后台转发。普通会话与子智能体不获得总管权力。
- 下文所有路径相对仓库根目录。每个任务先只加红灯用例，按给定命令复现目标失败，再实现并用同一命令验证。示例中的测试对象使用该节夹具初始化，断言展示必须观察的结果。每次仅暂存任务范围内文件和必要生成物，用 `git add --` 逐个列出本次变更路径，检查 `git diff --cached --check`，再用列出的签名命令提交并核对 `git cat-file commit HEAD` 的签名头。

## Review Focus

1. 两个窗口首次进入与旧用户自定义侧栏并存。只创建一个主会话，既有启动页、快捷方式与普通最近记录不变。任务 1、7、8。
2. 同一个 Cherry Assistant 既有用户会话又有内部会话。精确 ID、空会话复用、深链、搜索及订阅不得泄漏内部工作。任务 2、6、7。
3. 目标最近在工作区 B，用户却在 A 的工作树提供两个同名文件。只能在 A 读取选中内容，缺件阻塞对应项。任务 4、5。
4. 旧工作回执、用户追加与分支切换同时发生。不能双投、误停用户回合、覆盖新版或把修订投到无关分支。任务 3、4、6。
5. 提交后 UI 收到结果前进程崩溃。重启只出现一张正确的卡和一条公开答复，能打开文件，不重复执行。任务 6、8。

---

## 文件归属和依赖

| 顺序 | 新增职责 | 复用的所有者 | 完成证据 |
| --- | --- | --- | --- |
| 1 → 2 | 主会话绑定和用途隔离 | AgentService、AgentSessionService、DataApi | 并发唯一、旧数据及普通入口回归 |
| 3 → 4 | 输入准入、受信回合和单跳派工 | Pi Durable、AiStreamManager、AgentSessionDeliveryService | 原生接纳、版本、受理和回执 |
| 5 → 6 | 文件引用和公开交付 | FileManager、消息服务、通知服务 | 内容校验、事务与防重 |
| 7 → 8 | 固定入口、工作卡和真实验收 | 原会话组件、路由、桌面测试 | 两窗口、重启、继续修改 |

M1 只实现单项派工和相互独立的多项工作。用户要求“收齐一起给我”时，[总管决定何时汇总](2026-12-16-personal-assistant-technical-design.md#pa-result-coverage)，M2 验证跨回执汇总和防重。两级协调、计划与最终组合验收见文末。

**后续阶段的接口边界。** M1 只建全局绑定。查询时区分“全局身份”和“总管角色”，不能把按角色匹配的任意一行当作全局入口。M2 扩展项目范围与跨轮责任，M3 调用同一套准入与公开交付，M4 复用对话和卡片。现在不创建后续专用表、队列、规则引擎或空服务。

### Task 1 — 固定主会话与内置身份

**Files**

- 新建 `resources/builtin-agents/personal-assistant/agent.json`、`src/main/data/db/schemas/personalAssistant.ts`、`src/main/data/services/PersonalAssistantService.ts`。
- 修改 `src/shared/ai/builtinAgent.ts`、`src/shared/data/api/schemas/agents.ts`、`src/main/ai/agents/builtin/builtinAgentDefinition.ts`、`src/main/ai/agents/builtin/builtinAgentCapabilities.ts`、`src/main/data/db/schemas/agentSession.ts`。
- 修改 `src/main/ai/toolApproval/commandPolicy/command-policy.json`，将新角色加入永久删除命令的保护范围。运行 `pnpm test:main src/main/ai/toolApproval/commandPolicy/__tests__/policyEvaluator.test.ts src/main/ai/toolApproval/commandPolicy/__tests__/checkCommand.test.ts`，验证策略仍能加载且覆盖新旧角色。
- 新建测试 `src/main/data/services/__tests__/PersonalAssistantService.test.ts`。回归 `src/main/ai/agents/__tests__/createBuiltinAssistantSession.test.ts`。
- 涉及主进程可见名称时修改 `src/main/i18n/locales/en-us.json`，当步运行 `pnpm i18n:sync`，补全各语言后以 `pnpm i18n:check` 验证。

**Interfaces**

- 复用 `src/main/ai/agents/ensureBuiltinAgent.ts` 的 `loadBuiltinAgentEnsureInput`、`AgentService.ensureBuiltinAgentTx`、`AgentSessionService.createTx`。
- 导出 `personalAssistantService.ensureGlobal(): { agentId: string, mainSessionId: string }` 和 `getPurpose(sessionId: string): 'ordinary' | 'coordinator' | 'worker'`，缺失会话返回既有未找到错误。用途只由 Main 设置。

- [ ] **1.1** 在有历史数据的库并发模拟两个窗口调用，加入“损坏绑定不偷偷新建”和“普通助手两次新建仍不同”的对照。

```ts
expect(second.mainSessionId).toBe(first.mainSessionId)
expect(ordinaryA.id).not.toBe(ordinaryB.id)
expect(personalAssistantService.getPurpose(ordinaryA.id)).toBe('ordinary')
expect(personalAssistantService.getPurpose(first.mainSessionId)).toBe('coordinator')
```

- [ ] **1.2** 运行 `pnpm test:main src/main/data/services/__tests__/PersonalAssistantService.test.ts src/main/ai/agents/__tests__/createBuiltinAssistantSession.test.ts`。新入口缺失或双开失败为红灯，普通助手对照应保持通过。
- [ ] **1.3** 增加保护角色 `personal-assistant`，使用独立 Pi Durable 定义。按 Cherry Doctor 的独立静态定义方式装配自己的模板，显式声明工具能力和插件映射。不能改助手知识生成器以覆盖原助手，不能从普通导入或编辑伪造角色。
- [ ] **1.4** 建立唯一全局绑定（查找限定全局范围）及受信会话用途。旧会话默认为普通。一次事务内查绑定、确保智能体、建主会话并返回唯一胜者，提交后通知。不能调用每次新建会话的 `createBuiltinAssistantSession`。损坏时返回可修复状态，禁止自动重绑。
- [ ] **1.5** 运行 `pnpm db:migrations:generate`，只追加生成迁移与快照。对历史库应用迁移并复跑 1.2，核对主会话和智能体 ID、用户原会话数量、失败回滚和绑定冲突。不得重写已发布迁移。
- [ ] **1.6** 提交 `git commit -S --signoff -m "feat(personal-assistant): bind the global coordinator"`。

### Task 2 — 普通会话入口、授权和隔离

**Files**

- 新建 `src/shared/data/api/schemas/personalAssistant.ts`、`src/main/data/api/handlers/personalAssistant.ts`、`src/main/ai/agentSession/paAccess.ts`。
- 注册到 `src/shared/data/api/schemas/apiSchemas.ts`、`src/main/data/api/handlers/apiHandlers.ts`。
- 修改 `src/main/data/services/AgentSessionService.ts`、`src/main/data/services/AgentSessionMessageService.ts`、`src/main/data/api/handlers/agentSessions.ts`、`src/main/data/api/handlers/agentSessionMessages.ts`、`src/main/services/remoteAccess/agentQueries.ts`。
- 核对 `src/main/ipc/handlers/ai.ts`、`src/main/ai/streamManager/context/AgentChatContextProvider.ts`、`src/main/ai/agentSession/AgentSessionRuntimeService.ts` 和 `src/main/ai/agents/AgentLifecycleService.ts`。
- 扩展 `src/main/data/services/__tests__/AgentSessionVisibility.test.ts`、`src/main/ipc/handlers/__tests__/ai.test.ts`、`src/main/services/remoteAccess/__tests__/agent.test.ts`。

**Interfaces**

- 消费任务 1 的用途与绑定。`POST /pa/scopes/ensure` 返回全局绑定。`assertSessionAccess(sessionId: string, access: SessionAccess): void` 的访问上下文由 Main 根据可信入口创建，区分普通访问、绑定主会话输入、工作卡和已授权投递。不得信任 renderer 传入的角色。`TrustedTurn` 由 `paAccess.ts` 在校验后构造，包含 `agentId, sessionId, contextId, nativeRoot, turnRef, sourceRef` 和原权限引用。没有在途回合的入口只解析绑定，不构造虚假的 `TrustedTurn`。
- 工作卡的数据契约在任务 6 添加，普通入口不返回受管会话的原始记录。工作卡通过 `workRef` 定位。普通请求拿到内部会话 ID 也不能获取其明文。PA 主会话正文通过任务 6 的公开查询返回。

- [ ] **2.1** 在相同 Agent 下准备一个普通会话和一个内部工作会话。分别测试普通查询、按 ID、回收站、搜索、远程读取、投影订阅、直接发送、编辑重发和分叉。

```ts
expect(visibleIds).toContain(ordinary.id)
expect(visibleIds).not.toContain(worker.id)
expect(latest?.id).not.toBe(worker.id)
expect(() => assertSessionAccess(worker.id, ordinaryAccess)).toThrow()
expect(() => assertSessionAccess(worker.id, boundDelivery)).not.toThrow()
```

- [ ] **2.2** 运行 `pnpm test:main src/main/data/services/__tests__/AgentSessionVisibility.test.ts src/main/ipc/handlers/__tests__/ai.test.ts src/main/services/remoteAccess/__tests__/agent.test.ts`。先证明至少一个普通入口能错误取到内部会话。
- [ ] **2.3** 在 `getConversationById`、`getLatestActive`、`listByCursor`、`reuseOrCreatePlaceholderWithImpact`、可寻址列表与标题/全文搜索统一检查用途，覆盖指定 ID、置顶、归档和远程路径。保留内部服务按真实权限查询的能力。 主线普通列表允许 `isTaskReuseTarget` 为真的计划会话进入。另测普通计划绑定会话与同一智能体下的内部工作共存，不能用 `taskId` 或会话类型代替用途。
- [ ] **2.4** 在流入口、`ai.projection.attach`、编辑、分叉和清理前核验访问来源。在取消委派、变更 Agent 或级联删除前保护固定绑定。显式关联的普通会话仍可从原入口操作，解除关联只撤销 PA 后续权限。
- [ ] **2.5** 复跑 2.2，并运行 `pnpm test:main src/main/data/api/handlers/__tests__/agentSessions.test.ts src/main/data/api/handlers/__tests__/agentSessionMessages.test.ts`，要求普通行为和受管拒绝对照均通过。
- [ ] **2.6** 提交 `git commit -S --signoff -m "feat(personal-assistant): isolate managed sessions"`。

### Task 3 — 总管回合、输入优先级与可信提示

**Files**

- 新建 `src/main/ai/agentSession/coordinatorEvents.ts`、`src/main/ai/agentSession/coordinatorScheduler.ts`、`src/main/ai/agentSession/CoordinatorService.ts`、`src/main/ai/agents/prompt/coordinatorPrompt.ts`。
- 修改 `src/main/core/application/serviceRegistry.ts`、`src/main/ai/streamManager/AiStreamManager.ts`、`src/main/ai/agentSession/AgentSessionDeliveryService.ts`、`src/main/ai/agentSession/AgentSessionRuntimeService.ts`。
- 核对 `src/main/ai/runtime/piDurable/durablePrompt.ts`、`src/main/ai/runtime/piDurable/durableDesktop.ts`、`src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.ts`、`src/main/ai/runtime/piDurable/piApprovalFacts.ts`。
- 新建 `src/main/ai/agentSession/__tests__/coordinatorScheduler.test.ts`，扩展 `src/main/ai/runtime/piDurable/durablePromptPreview.test.ts`、`src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`。

**Interfaces**

- 消费任务 2 的可信访问。发布 `CoordinatorEvent`，仅含种类、目标会话和原记录引用。`pickNext(eligible: readonly Candidate[], waitMs: WaitMs): Candidate | null` 接受同一目标已就绪、未被 Pi 接纳的候选。`Candidate` 含 `ref, source, readyAt, order`。`WaitMs` 含 `user_work, schedule`。
- `CoordinatorService` 接收已提交的变更和真实空闲信号，只登记目标补查。总管根线程专属 `buildCoordinatorReminder(facts: readonly CoordinatorFact[]): string` 接收 Main 筛选的事实，空集合返回空串。

- [ ] **3.1** 用可控时钟、卡住的终态写入与重复唤醒写首批用例。数字为测试值，单位为毫秒。

```ts
const wait = { user_work: 5000, schedule: 30000 }
const timer = { ref: 't', source: 'schedule', readyAt: 0, order: 1 } as const
const result = { ref: 'r', source: 'user_work', readyAt: 1000, order: 2 } as const
expect(pickNext([timer, result], wait)).toBe(result)
expect(pickNext([timer, { ...result, readyAt: 28000 }], wait)).toBe(timer)
expect(pickNext([timer, { ...result, source: 'user', readyAt: 31000 }], wait)?.ref).toBe('r')
expect(buildCoordinatorReminder([])).toBe('')
```

- [ ] **3.2** 运行 `pnpm test:main src/main/ai/agentSession/__tests__/coordinatorScheduler.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts src/main/ai/runtime/piDurable/durablePromptPreview.test.ts`，先验证缺少仲裁和总管专用提示。
- [ ] **3.3** 用 `src/main/core/lifecycle/event.ts` 的 `Emitter` 建立独立事件模块。调度器与总管分别拥有准入决策和业务决策。只为持有订阅、恢复和清理的模块注册生命周期。提交后发布，重复唤醒按目标合并，每条原始输入单独核销。
- [ ] **3.4** 在原有 topic 锁内等终态提交后复核目标、暂停、授权和修订，避免重复获得同一把锁。按 P0 原序优先，后台按 `readyAt + waitMs[source]` 升序，同值按稳定入队顺序。保持同一目标一次领取，不创建第二份队列。M1 接通 P0/P1，P2 先用夹具验证，不启动定时功能。 运行时和 Delivery 仍是原有领取者，受管入口都须遵循本次仲裁。不能把 MCP 事件权限标识当作 PA 身份。
- [ ] **3.5** Pi 可接纳时尝试 Steer。明确拒绝且绑定已释放后排队，结果未知按原 ID 核实。显式 Follow-up 尊重用户选择。非受管路径维持现状。工作回执保留 P1 来源，不伪造用户输入或响应窗口。
- [ ] **3.6** 从同一份固定英文角色 SP 装配真实请求和预览。动态 SR 只追加必要变化。校验普通、受管根及继承扩展的子线程。相同配置比较序列化前缀，调整工具顺序作为负对照。通过重复输入、压缩和恢复验证后，再决定是否需要额外保留 SR 插入位置。
- [ ] **3.7** 复跑 3.2 与 `pnpm test:main src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`，验证一条原生输入最多提交一次、同时最多一个主循环，普通会话未改变。
- [ ] **3.8** 提交 `git commit -S --signoff -m "feat(personal-assistant): arbitrate coordinator input"`。

### Task 4 — 新建、续接、撤销和恢复一次委派

**Files**

- 新建 `src/main/ai/agentSession/coordinatorDispatch.ts`。在任务 1 的 `src/main/data/db/schemas/personalAssistant.ts`、`src/main/data/services/PersonalAssistantService.ts` 增加必要凭据与工作查询。
- 修改 `src/main/ai/mcp/servers/cherryAutonomyTools.ts`、`src/main/ai/runtime/agentMcpServers.ts`、`src/main/ai/toolApproval/builtinToolPolicyRegistry.ts`。
- 修改 `src/main/data/services/AgentSessionMessageService.ts`、`src/main/ai/agentSession/AgentSessionDeliveryService.ts`、`src/main/ai/agentSession/recoverSessionDeliveries.ts`。核对 `src/main/ai/agentSession/AgentDelegationService.ts`。
- 新建 `src/main/ai/agentSession/__tests__/coordinatorDispatch.test.ts`。扩展 `src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.branch.test.ts`。

**Interfaces**

- 消费任务 1–3 的受信主会话、用户授权、输入 ID 和目标唤醒。`dispatchWork(origin: TrustedTurn, input: WorkInput): Promise<WorkReceipt>` 只接收宿主生成的 `TrustedTurn`。`WorkInput` 含 `message`、可选的 `target_agent_id, target_session_id, workspace_id, environment, workRef, expectedRevision`。续接须解析为同一已授权目标，互相冲突的绑定直接拒绝。调用工具的模型只接触临时引用，真实 ID、修订与防重键由 Main 从上下文解析。
- 受理返回 `WorkReceipt { workRef: string, revision: number, sessionId: string, deliveryId: string }`，仅向模型和 UI 暴露可用的短引用。`cancelWork(origin: TrustedTurn, deliveryId: string): Promise<void>` 只取消原请求仍拥有的投递。

- [ ] **4.1** 在迁移后的库中让 Cherry Assistant 最近访问 B，给 PA 明确选择 A。验证同一输入重放、同键换目标、旧修订竞争、新工作默认值、显式目标、已关联普通会话和禁用执行者。

```ts
expect(replayed).toEqual(accepted)
expect(created.agentId).toBe(cherryAssistant.id)
expect(created.workspaceId).toBe(workspaceA.id)
expect(revision.sessionId).toBe(accepted.sessionId)
expect(revision.workRef).toBe(accepted.workRef)
expect(revision.revision).toBe(accepted.revision + 1)
expect(revision.deliveryId).not.toBe(accepted.deliveryId)
```

- [ ] **4.2** 运行 `pnpm test:main src/main/ai/agentSession/__tests__/coordinatorDispatch.test.ts src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.branch.test.ts`。用已有默认参数路径证明会继承发送者或错误工作区。
- [ ] **4.3** 引用已有会话时重验其智能体、环境、执行分支和关联。新建时尊重显式选择，否则解析内置助手身份。传入目标工作位置，无项目且未选目录时分配独立托管位置。定位到工作树时明确传已核验的 `workspace` 与 `environmentId`。失效环境需阻塞。保留 `agent_delegate` 仅适用启用本地目标的现行限制。通过 `dispatch_work` 的合法内部派工与续接不增加审批，非法目标、环境或材料返回模型纠正，创建 Git checkout 的独立副作用沿用现行审批策略。
- [ ] **4.4** 续投复用现有 `accept` 的 `beforePersist/onPersist` 钩子。新建路径 `acceptWithNewSession` 未暴露同等钩子，给 `createSessionWithDelivery` 提取最小可组合事务方法，不能先创建空会话后另投。原消息加稳定交付项决定首次意图，重试先查业务键与指纹，首次投递 ID 可作为后续工作引用。受理、内部用途、绑定和防重凭据同事务提交。修订按旧版本及负责人条件写入，冲突时拒绝。使用 `pnpm db:migrations:generate` 追加所需约束，已发布迁移不改。
- [ ] **4.5** 新建使用首投 completion，续接显式传 `reply: 'completion'`。保持唯一 `deliveryInReplyTo`，原投递服务负责 `persistDispatchTx` 和 `claimSessionDeliveryTx`。首次提交后再唤醒。核对工作分支，避免排队期间刚切换的 UI 分支吸收任务。原用户可写的会话必须允许手动轮次继续。
- [ ] **4.6** 取消时复核原请求、责任和活跃 `turnRef`。普通 `session_send` 没有 delegation 标志，不能直接套用带十分钟超时的专用取消接口。接纳未知沿原 ID 查证，恢复已有原生结果时只补关联和唤醒。
- [ ] **4.7** 复跑 4.2 与 `pnpm test:main src/main/ai/mcp/servers/__tests__/cherryAgentDelegate.integration.test.ts src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.test.ts src/main/ai/agentSession/__tests__/recoverSessionDeliveries.test.ts`。检查取消不误停新用户回合、连续重试只产生一条投递、普通后台没有新增跨会话权限，合法内部派工与续接没有审批弹窗，非法调用不能执行，创建 Git checkout 仍走既有审批策略。
- [ ] **4.8** 提交 `git commit -S --signoff -m "feat(personal-assistant): dispatch and resume work once"`。

### Task 5 — 只交接选中材料并取回成果

**Files**

- 复用主线 `src/shared/ai/agentSessionDelivery.ts` 的 `DeliveryPayload` 与 `src/main/ai/agentSession/AgentSessionDeliveryService.ts`，不新增文件传输协议。
- 新建 `src/main/ai/messages/coordinatorAttachments.ts`、`src/main/ai/messages/__tests__/coordinatorAttachments.test.ts`。
- 扩展 `src/main/ai/agentSession/coordinatorDispatch.ts`、`src/main/ai/mcp/servers/cherryAutonomyTools.ts`、`src/main/data/services/AgentSessionMessageService.ts`、`src/main/ai/messages/agentSessionAttachments.ts` 和 `src/main/ai/mcp/servers/cherryDocumentTools.ts`。
- 复用 `src/renderer/components/composer/variants/agent/agentFileParts.ts`、`src/main/services/file/FileManager.ts`、`src/main/data/db/schemas/fileRelations.ts`、`src/main/ai/runtime/agentUserContent.ts`。输出登记参考 `src/main/ai/mcp/servers/cherryReportArtifacts.ts`。

**Interfaces**

- 任务 4 的 `WorkInput` 增加 `attachments?: string[]`，仅将总管为执行会话编写的 `message` 作为交接正文。`prepareMaterials(origin: TrustedTurn, selection: MaterialSelection): Promise<PreparedMaterials>` 在事务外按实际来源准备总管指令和选中的文件。`bindMaterialsTx(tx: DbOrTx, deliveryId: string, materials: PreparedMaterials): void` 在受理事务中验证引用仍有效并绑定关系。
- 后续发布只接收获准的 `fileEntryId` 或经相同校验登记的产物引用，禁止模型自填的任意路径直接成为可见附件。

- [ ] **5.1** 准备两个隔离工作区、同名 CSV、托管模板、直连文件和仅属于另一工作的正文标记。让真实目标工具读取文件，再撤销来源。分别检验输入、工具读取字节、来源删除与引用保留。

```ts
expect(await readFile(receivedPath)).toEqual(expectedBytes)
expect(targetText).not.toContain(privateMarker)
expect(resultIds).toEqual([selectedFile.id])
expect(afterRollback.deliveryCount).toBe(before.deliveryCount)
```

- [ ] **5.2** 运行 `pnpm test:main src/main/ai/messages/__tests__/coordinatorAttachments.test.ts src/main/data/services/__tests__/AgentSessionMessageService.test.ts`。从受管工具入口证明缺少选中引用的解析与授权。原生 `parts` 直投作为通过对照。
- [ ] **5.3** 只根据本次明确授权的材料清单解析文件。上传件用已存内容，工作区引用在执行时读，明确固定才另存。不能仅凭同名文件或历史会话清单授权。总管按执行者所需上下文编写指令，避免泄露无关正文。Main 核验真实来源及授权，不要求正文包含用户原文片段，也不进行语义授权判断。缺授权或文件证据时阻塞对应工作，已获准的另一项继续。
- [ ] **5.4** 由 Main 构造受控的 `parts`，与 `content` 二选一。对执行会话只传总管编写的指令及选中文件，禁止模型伪造 `scheduledRun`、唤醒及授权标志。清除源 UI 元数据，沿用 `replaceAgentSessionMessageFileRefsTx`。缺少必需条目时回滚整个工作受理。现有 `terminalResultData` 会复制带 `fileEntryId` 的文件部分，在回传前筛选获准成果。对不支持读取的执行框架报告能力缺口。
- [ ] **5.5** 复跑 5.2 与 `pnpm test:main src/main/services/file/__tests__/FileManager.retention.test.ts src/main/ai/mcp/servers/__tests__/cherryDocumentTools.test.ts src/main/ai/runtime/__tests__/agentUserContent.test.ts`。重启后验证产物可打开，撤权或同名错误来源不能被重新读取。
- [ ] **5.6** 提交 `git commit -S --signoff -m "feat(personal-assistant): pass authorized files through delivery"`。

### Task 6 — 公开答复、工作卡和崩溃恢复

**Files**

- 新建 `src/main/ai/agentSession/coordinatorPublication.ts`、`src/main/ai/agentSession/__tests__/coordinatorPublication.test.ts`。
- 扩展 `src/main/ai/agentSession/CoordinatorService.ts`、`src/main/ai/mcp/servers/cherryAutonomyTools.ts`、`src/main/ai/runtime/agentMcpServers.ts`、`src/main/ai/toolApproval/builtinToolPolicyRegistry.ts` 和任务 2 的 PA DataApi。
- 修改 `src/main/data/services/AgentSessionMessageService.ts`、`src/main/ai/messages/MessageProjection.ts`、`src/main/ai/messages/ProjectionSubscriptions.ts`、`src/main/services/ConversationNotificationService.ts`。核对 `src/main/ai/runtime/piDurable/recoverDurableReplies.ts`、`src/main/services/remoteAccess/agentQueries.ts` 和 `src/main/data/db/customSqls.ts`。

**Interfaces**

- `publishToUser(origin: TrustedTurn, input: UserMessage): Promise<{ messageId: string }>` 消费任务 4 的原输入/有效修订与任务 5 的合法产物。`UserMessage` 仅允许正文、类别、可选的工作和附件引用。主进程解析原收件人。
- `GET /pa/works`、`GET /pa/works/:id` 提供 `src/shared/data/api/schemas/personalAssistant.ts` 中定义的 `WorkCardData { workRef, revision, title, status, blocker?, artifacts }`。原生消息树保留执行上下文，公开历史只能取到可信的用户原话、公开发布与工作卡。

- [ ] **6.1** 测试普通问答、完成回执、重复工具调用、失败终态、没有调用交付工具及提交后尚未通知即退出。把私密标记放入工具结果、内部 user 消息和隐藏的最终文本。

```ts
expect(replay.messageId).toBe(first.messageId)
expect(restored.map(m => m.id)).toContain(first.messageId)
expect(JSON.stringify([publicEvents, searchHits, notifications, remoteHistory])).not.toContain(secret)
expect(visibleAnswers.filter(m => m.id === first.messageId)).toHaveLength(1)
```

- [ ] **6.2** 运行 `pnpm test:main src/main/ai/agentSession/__tests__/coordinatorPublication.test.ts src/main/ai/messages/__tests__/MessageProjection.test.ts`。先证实仅隐藏 renderer 文本仍会从其他出口看到标记。
- [ ] **6.3** 只在可信总管根开放 `send_to_user`。将公开消息、附件、可见性与按来源、修订、意图、出口构成的唯一凭据一起提交。按提交顺序推送，重试同一意图返回同一消息，不能重复追加一条原生用户输入。显式“再发一次”产生新意图，第三方外发另走审批。
- [ ] **6.4** 以工作当前绑定、原消息及回执组合卡片。统一执行流、重启历史、全文检索、预览、导出、远程读取和通知的公开过滤。不能用 `role=user` 代替来源判定。旧修订只留历史。P0 无有效出口时最多纠正一次，仍失败则显示可重试状态。
- [ ] **6.5** 到达终态后回到任务 3 的目标仲裁。回执缺失、过期批准和外发状态未知各有可查原因。重复回调只修复缺失的投影，不重做工作。
- [ ] **6.6** 复跑 6.2 与 `pnpm test:main src/main/ai/messages/__tests__/ProjectionSubscriptions.test.ts src/main/services/__tests__/NotificationService.test.ts src/main/services/remoteAccess/__tests__/agent.test.ts`。主库提交前失败没有半条消息，提交后恢复展示一次、文件可开、私密标记无泄漏。
- [ ] **6.7** 提交 `git commit -S --signoff -m "feat(personal-assistant): publish verified responses and work cards"`。

### Task 7 — 一级入口与卡片续改

**Files**

- 新建 `src/renderer/routes/app/personal-assistant.tsx`、`src/renderer/pages/personalAssistant/PersonalAssistantPage.tsx`、`src/renderer/pages/personalAssistant/WorkCard.tsx` 和 `src/renderer/pages/personalAssistant/__tests__/PersonalAssistantPage.test.tsx`。
- 修改 `src/renderer/utils/sidebar.ts`、`src/renderer/components/app/sidebarShortcuts/providers.tsx`、`src/renderer/components/app/sidebarIcons.tsx`、`src/renderer/i18n/label.ts`、`src/renderer/utils/routeTitle.ts`、`src/renderer/components/layout/tabIcons.ts`、`src/renderer/routes/app/agents.tsx`。
- 复用 `src/renderer/pages/agents/AgentComposerSlot.tsx`、`src/renderer/pages/agents/useAgentChatRuntimeState.ts`、`src/renderer/components/FilePreview/hooks/useOpenFilePreviewTab.ts`。扩展 `src/shared/ipc/schemas/ai.ts` 和 `src/main/ipc/handlers/ai.ts` 的可信工作引用解析，按现有命令机制接入 `src/shared/utils/command/definitions.ts`、`src/renderer/windows/main/AppShell.tsx`。
- 更新 `scripts/data-classify/data/target-key-definitions.json` 的默认入口。新建 `src/main/data/db/seeding/seeders/personalAssistantShortcutSeeder.ts` 和 `src/main/data/db/seeding/seeders/__tests__/personalAssistantShortcutSeeder.test.ts`，注册到 `src/main/data/db/seeding/seederRegistry.ts`。修改 `src/renderer/i18n/locales/en-us.json` 及各语言目录。

**Interfaces**

- `/app/personal-assistant` 调任务 2 的绑定入口，读取任务 6 的公开会话和卡片。`PersonalAssistantPage()` 挂载单一输入框与公开展示。`WorkCard({ work, onContinue }: { work: WorkCardData, onContinue: (ref: string) => void })` 使用任务 6 的卡片数据。
- `ai.stream.open` 可携带 `workRef?: string`，Main 在当前身份下解析引用。普通输入不得通过伪造引用改目标或获取原始会话。

- [ ] **7.1** 先测原有自定义侧栏、两种布局、直接深链、清除引用和手动关联普通会话。卡片只读，无独立聊天输入。旧配置重复运行 seeder 仅新增一次，不重排用户项目或更改默认启动页。

```ts
expect(ensureGlobal).toHaveBeenCalled()
expect(screen.getAllByRole('textbox')).toHaveLength(1)
expect(onContinue).toHaveBeenCalledWith(work.workRef)
expect(sent.workRef).toBe(work.workRef)
expect(sentAfterRemovingReference).not.toHaveProperty('workRef')
```

- [ ] **7.2** 运行 `pnpm test:renderer src/renderer/pages/personalAssistant/__tests__/PersonalAssistantPage.test.tsx src/renderer/components/app/__tests__/Sidebar.test.tsx src/renderer/routes/app/__tests__/conversation-entry.test.ts` 和 `pnpm test:main src/main/data/db/seeding/seeders/__tests__/personalAssistantShortcutSeeder.test.ts`，记录入口尚未注册或组件缺失。
- [ ] **7.3** 注册稳定路由与专用导航命令，沿用主线贡献注册和现有协议处理。快捷键只负责打开同一固定入口，不抢用现有会话序号。普通路由在收到显式 sessionId 时也要核验用途，内部工作重定向至已授权卡片。PA 不挂载会写普通最近记录的整页 AgentPage，启动页选择保留原值。现有普通工作入口不得发生跳转变化。
- [ ] **7.4** 绑定输入框、进度、待审批和成果预览。继续修改时仅将引用带到总管输入框，取消引用后发送独立输入。执行者保持 headless，其真实工具及当前委派中的前台子智能体所需的用户审批复用 `ToolApprovalRegistry`，在原用户入口展示一次，无需再启动总管回合即可响应原调用。所有固定文本走 i18next。运行 `pnpm data:generate`、`pnpm i18n:sync`，人工补全各语言，再运行 `pnpm i18n:check`。路由树沿用项目生成工具。
- [ ] **7.5** 复跑 7.2 与 `pnpm test:renderer src/renderer/components/app/sidebarShortcuts/__tests__/providers.test.tsx src/renderer/pages/agents/__tests__/AgentPage.test.tsx src/renderer/pages/agents/components/__tests__/AgentTabRuntime.test.tsx src/renderer/pages/agents/__tests__/useAgentChatRuntimeState.test.tsx`，确认普通会话、最近记录和工作卡均无交叉污染。
- [ ] **7.6** 提交 `git commit -S --signoff -m "feat(personal-assistant): add the desktop entry and work preview"`。

### Task 8 — 桌面端到端验收和恢复证据

**Files**

- 新建 `tests/e2e/smoke/personalAssistant.test.ts`。沿用 `tests/e2e/smoke/piDurableTurnAuthority.test.ts` 的临时资料库、受控模型、等待事件和重启方法。对照 `playwright.config.ts`。只在本套件使用受控文件与本地接收端。
- 对照 `docs/dev/references/ai/agent-session-runtime.md` 及 `pnpm docs:affected` 命中的所有者，按真实行为更新相应参考文档。保持提案状态，独立记录 M1 覆盖情况。

**Interfaces**

- 从产品路由驱动任务 1–7。不创建人工投递或替换 Main 服务来绕过入口。每次运行保留入口、原工作引用、消息 ID、工具调用计数和失败断点证据，日志不含附件正文与凭据。

- [ ] **8.1** 在两个真实窗口同时首次打开，上传报告模板和独立附件，确认工作卡受理，追问状态。等实际回执后打开报告。重启后发送“改成英文”，验证只修订报告。改口、相同名称与独立工作各设一个负对照。

```ts
expect(windowA.mainSessionId).toBe(windowB.mainSessionId)
expect(afterRestart.mainSessionId).toBe(windowA.mainSessionId)
expect(revised.workRef).toBe(report.workRef)
expect(revised.workerSessionId).toBe(report.workerSessionId)
expect(revised.revision).toBe(report.revision + 1)
expect(publicationsForRevision).toHaveLength(1)
expect(unauthorizedFileReads).toHaveLength(0)
```

- [ ] **8.2** 运行 `pnpm build`，再运行 `pnpm test:e2e tests/e2e/smoke/personalAssistant.test.ts`。在任务 1–7 已通过的基础上，临时令发布去重失效以验证重复公开断言变红，随即还原该注入。不能以测试自身报错作为故障证据。
- [ ] **8.3** 将强退分别放在首投事务提交后、原生接纳状态未知、公开提交前、公开提交后且窗口尚未收到消息时。按持久事实或事件等待。每次恢复核对工作引用、唯一回执、原分支、文件内容、未授权检索以及通知数量。受控外发分别覆盖未发出、已提交与提交未知。
- [ ] **8.4** 复跑 8.2 及 `pnpm test:e2e tests/e2e/smoke/piDurableTurnAuthority.test.ts`。工具记录和 UI 都须满足断言。补一次真实已配置模型的同名工作、错路由、缺失材料和历史压缩后续改演练。分开记录模拟路径、真实模型、提供商缓存读数和未覆盖条件。
- [ ] **8.5** 将核实的当前层父提交 SHA 赋给 `BASE`，运行 `pnpm change:scope --base "$BASE"`、`pnpm check --base "$BASE" --plan`、`pnpm docs:affected --base "$BASE"`，检查每个候选文档。对变更代码运行局部格式、lint 与计划选中的受影响检查。更新配对文档后运行 `pnpm docs:check` 和 `git diff --check`。
- [ ] **8.6** 提交 `git commit -S --signoff -m "test(personal-assistant): verify delivery and restart from the desktop"`，核对 `git cat-file commit HEAD` 的签名头。交付证据写入对应实施层，不把未跑过的路径列为通过。

## AC 覆盖与交接

| 验收范围 | M1 责任任务 | 未覆盖部分 |
| --- | --- | --- |
| AC1、AC5、AC6、AC7、AC11、AC12、AC16、AC19、AC20、AC21、AC22、AC23 | 1–8，分别用绑定、会话、输入、交付、附件与桌面证据核实 | 未做真实模型、缓存及强退验证前保持未验收 |
| AC2、AC3、AC4、AC8、AC9、AC10、AC13、AC17、AC18、AC24、AC25、AC26 | 1–8 只验证全局入口、单跳、授权、分支与工作区子集 | M2 补跨回执汇总、预算、项目、递归、上下文隔离、工作树及跨入口工具审批，M3 补真实定时竞争与无人值守审批。M4A 验证 AC8 对应页面路径 |
| AC14、AC15 | 不纳入 M1 | M3 覆盖暂停与恢复、只读初始观察、固定会话和条件通知 |

M1 的退出条件是用户在原入口获得可打开且可续改的正确成果。双重提交、错误收件人、跨域泄露、内部正文可见、无法核实的外发被重试，任一出现都要阻止对应能力开放。
