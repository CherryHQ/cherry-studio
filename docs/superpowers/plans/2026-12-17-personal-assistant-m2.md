# Cherry Studio Personal Assistant M2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 沿用全局入口，既能直达已有工作，也能让项目总管按需接手、派出工作、等待跨轮回执并汇报。重启、改口和撤权后仍能确认责任与结果。

**Architecture:** 在 M1 的会话、投递和公开交付之上增加可选项目绑定、跨轮责任和按授权查询的工作视图。每个项目按 `workspaceId` 查找。全局与项目总管共用固定 SP、事件总线、调度器和工具契约。普通工作继续使用单跳 `completion`。

**Tech Stack:** Electron、TypeScript、Pi Durable、Drizzle SQLite、DataApi、IpcApi、React、Vitest、Playwright。

**Spec:** [个人助理与按需项目协调](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.zh.md) · [English](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.md) · [总路线图](2026-12-17-personal-assistant-roadmap.md) · [M1](2026-12-17-personal-assistant-m1.md)

## Global Constraints

- 前置证据为 M1 的双窗口唯一绑定、隔离入口、MCP 授权、首投防重、附件、同分支续改与强退恢复。先运行 `pnpm install`、`pnpm check --plan`，确认实现父提交含 M1 和主线的环境接口。所有路径相对仓库根，新增名称为计划约定。
- 复用 M1 的 `TrustedTurn`、`WorkInput`、`WorkReceipt`、`dispatchWork`、`publishToUser` 和 `CoordinatorEvent`。跨进程接口走 M1 的 PA DataApi。可选项目扩展与会话用途分别存放。禁止借用 `ownerSessionId`、`groupId` 或 `taskId` 表示授权和上级。
- 仅全局 → 项目 → 工作会话两层向下派工。工作会话的子智能体遵循现有机制。每个总管一条固定主会话、一个活跃循环。禁止通用后台委派、额外的意图分类调用、全局 Goal 树和项目记忆同步。
- 只在主进程同步 `DbService.withWriteTx` 中提交依赖写入。目录创建、Git、模型和网络在事务外。数据库测试用 `setupTestDatabase()` 加生产迁移。按[迁移规则](../../../migrations/README.md)追加变更，保留已有数据库验证。实施层沿用 M1 的 i18next、设计、命名、文档及验证约定，保留失败证据。
- 下列用例名称或断言代表可观察契约，夹具由对应测试创建。每项先跑指定测试证明旧行为缺失，再实现并复跑。提交前只暂存任务路径和必要生成物，运行 `git diff --cached --check`，按任务末尾命令签名提交。

## Review Focus

1. 同一工作区被两个窗口重复启用，首次项目决策还可能与全局初始化并发。三者不能共享错误的身份或重复建会话。任务 1、2。
2. 用户只填名称建项目，随后删除最后一个执行会话，或误点删除工作区。托管目录和未结工作仍在。任务 1、6。
3. PA 昨天直派了周报，今天项目总管才接手，另一个同名项目也有周报。只能看到获准的那一份。任务 2、3、7。
4. 同一项目收到两份委托，第一轮已经结束，测试先回、迁移后回，中间插入另一条用户问题。进度不能占用唯一终局或改换收件人。任务 4、5。
5. 用户要求两项一起交付，首项受理后强退。按[汇总与恢复规则](2026-12-16-personal-assistant-technical-design.md#pa-result-coverage)区分已有批量参数和从未发起的独立调用。恢复时核对已受理工作，防止重复派工。迟到、取消和转交不能覆盖有效结论。任务 3–5、7。

---

## 实施顺序

先完成 1 和 2 的项目绑定，再实现 3–5 的事务与回报。6 的管理界面可在 2 后基于同一查询契约并行开发，合并前串起 5 的保护。7 负责真实入口验收。M2 不做独立 Projects 页面和生产定时调度。M3 可在 1–2 完成后并行开发托管任务的登记和只读测试夹具。实际激活与恢复要等 3–5 验证。

### Task 1 — 工作区的项目扩展与持久目录

**Files**

- 新建 `src/main/ai/agentSession/coordinatorProjects.ts`、`src/main/ai/agentSession/__tests__/coordinatorProjects.test.ts`。
- 扩展 M1 的 `src/main/data/db/schemas/personalAssistant.ts`、`src/main/data/services/PersonalAssistantService.ts`、`src/shared/data/api/schemas/personalAssistant.ts` 和 `src/main/data/api/handlers/personalAssistant.ts`。
- 修改 `src/main/core/paths/pathRegistry.ts`、`src/main/data/services/AgentWorkspaceService.ts`、`src/main/ai/agents/AgentLifecycleService.ts`。核对 `src/main/ai/agents/AgentWorkspaceStorageService.ts` 和 `src/main/data/services/AgentSessionService.ts` 的回收条件。

**Interfaces**

- `resolveProject(workspaceId: string): ProjectScope`。`ProjectScope` 返回 `workspaceId, name, instructions?, state, revision, binding`。状态为 `active | paused | archived`，绑定摘要为 `unbound | bound | needs_repair`。名称来自工作区。
- `GET /pa/scopes` 按调用方范围列出项目，`POST /pa/projects` 接受 `{workspaceId}` 或 `{name}`，后者复用可信请求的操作键。`PUT /pa/projects/:workspaceId` 接受 `{expectedRevision, name?, instructions?, state?}`，两种写入入口均返回当前项目配置。重复启用不自动恢复已归档项目。

- [ ] **1.1** 写入 `enableOnceAndKeepDirectory` 用例。一个历史工作区两个窗口并发启用，仅一条项目记录，不创建项目智能体。按名称创建后用同一操作键重试，返回同一目录，另一次同名创建允许不同目录。

```ts
expect(a.workspaceId).toBe(b.workspaceId)
expect(a.binding).toBe('unbound')
expect(retry.workspaceId).toBe(created.workspaceId)
expect(await readFile(retainedFile, 'utf8')).toBe('keep')
expect(cancelOwnedBy).not.toHaveBeenCalled()
```

- [ ] **1.2** 运行 `pnpm test:main src/main/ai/agentSession/__tests__/coordinatorProjects.test.ts src/main/ai/agents/__tests__/AgentLifecycleService.workspace.test.ts`，先证实当前缺少项目绑定或删除前保护。
- [ ] **1.3** 工作区扩展按 `workspaceId` 唯一。全局行保持独立。项目的智能体与主会话同时为空或同时有值，非空绑定唯一。给无目录项目在 `application.getPath` 注册的专用目录下预分配稳定子路径。复用普通持久工作区的按路径创建逻辑，记录托管归属。目录由主进程预分配的不可预测 ID 定位。不能借用最后一个会话的系统目录。主线内部 `shared` 支持共享已有目录，但不证明目录生存期归项目所有。不要直接认领现有临时会话的目录。失败时只清理由本次创建、未被引用且为空的目录。
- [ ] **1.4** 实现查询和带版本条件的写入。启用只改项目扩展，不认领工作区内所有会话。在删除工作区调用 `cancelOwnedBy` 之前检查保护，在写入时再次核对。临时工作区、共享引用和无引用回收路径不得误删项目目录。
- [ ] **1.5** 运行 `pnpm db:migrations:generate`，复核增量。复跑 1.2 以及 `pnpm test:main src/main/core/paths/__tests__/pathRegistry.test.ts src/main/data/services/__tests__/AgentWorkspaceService.test.ts src/main/ai/agents/__tests__/AgentWorkspaceStorageService.test.ts`。旧工作区启用、归档、恢复、最后一个工作会话清理均保留原件。
- [ ] **1.6** 提交 `git commit -S --signoff -m "feat(personal-assistant): persist optional project scopes"`。

### Task 2 — 按需创建项目总管并恢复前情

**Files**

- 扩展 `src/main/ai/agentSession/coordinatorProjects.ts`、`src/main/data/services/AgentService.ts`、`src/main/data/services/PersonalAssistantService.ts` 与任务 1 的 DataApi。
- 修改 `src/main/ai/agents/prompt/coordinatorPrompt.ts`、`src/main/ai/agentSession/paAccess.ts`、`src/main/ai/runtime/piDurable/durablePrompt.ts`。扩展 `src/main/ai/agentSession/__tests__/coordinatorProjects.test.ts`。

**Interfaces**

- `ensureProjectCoordinator(workspaceId: string): CoordinatorBinding`。`CoordinatorBinding` 复用 M1 的 `{agentId, mainSessionId}`。扩展 `POST /pa/scopes/ensure`，无项目参数解析全局，传 `{workspaceId}` 仅解析已启用且获准的项目。损坏返回 `NEEDS_REPAIR`，不临时换人。
- `GET /pa/works?workspaceId=…` 与 `GET /pa/works/:id` 返回授权范围内的 M1 工作卡及成果。`readProjectBrief(origin: TrustedTurn, workspaceId: string): WorkCardData[]` 只取相关引用与缺失事实，详情按需读取。

- [ ] **2.1** 用两个同名项目、一次全局直派和一段全局私聊复现 `coordinatorOnFirstDecision`。首次并发决策应唯一，重新打开不漂移，原直派工作可被授权的项目发现。

```ts
expect(direct.projectModelCalls).toBe(0)
expect(openA).toEqual(secondOpenA)
expect(new Set([root.agentId, openA.agentId, openB.agentId]).size).toBe(3)
expect(brief.map(item => item.workRef)).toContain(direct.workRef)
expect(JSON.stringify(brief)).not.toContain(privateMarker)
```

- [ ] **2.2** 运行 `pnpm test:main src/main/ai/agentSession/__tests__/coordinatorProjects.test.ts src/main/data/services/__tests__/AgentService.test.ts`，旧版按角色找第一条的路径不能通过多项目断言。
- [ ] **2.3** 在锁内按范围查现存绑定。复用内置模板与 `createBuiltinAgentTx` 的创建原语，按工作区创建独立受管身份和主会话，在一笔事务中写入，提交后发通知。全局查找明确只认全局绑定，不能让 `findBuiltinAgentByRoleTx` 把某个项目实例当全局单例。普通编辑、导入和恢复操作不得写入受管绑定。
- [ ] **2.4** 已有目标按原工作绑定直达。首次项目级判断才读取已授权的旧工作，不复制全局历史。模型按上下文选择续接、新建或项目协调。保持英文 SP、工具协议及前缀，当前范围与待办按增量 SR 提供。撤权后按当前授权核实读取与交接，旧授权不可复用。已读内容与摘要沿用原生规则。不能证明整个前缀可共享时回退到最小交接。
- [ ] **2.5** 复跑 2.2 及 `pnpm test:main src/main/ai/runtime/piDurable/durablePromptPreview.test.ts src/main/ai/agents/__tests__/createBuiltinAssistantSession.test.ts`。比较全局和两个项目的角色指令，核实独立历史、相同工具配置下的前缀与过期短引用拒绝。
- [ ] **2.6** 提交 `git commit -S --signoff -m "feat(personal-assistant): provision project coordinators on demand"`。

### Task 3 — 逐项受理、成果汇总和转交

**Files**

- 新建 `src/main/ai/agentSession/coordinatorAssignments.ts`、`src/main/ai/agentSession/__tests__/coordinatorAssignments.test.ts`。
- 扩展 `src/main/data/db/schemas/personalAssistant.ts`、`src/main/data/services/PersonalAssistantService.ts`、`src/main/ai/agentSession/coordinatorDispatch.ts`、`src/main/ai/agentSession/coordinatorPublication.ts`、`src/main/data/services/AgentSessionMessageService.ts`。

**Interfaces**

- `coordinateProject(origin: TrustedTurn, input: CoordinateProjectInput): Promise<AssignmentReceipt>`。输入含 `project, acceptance` 及可选的 `message`、材料、父委托和稳定项号。全局总管编写必填的验收条件，可另写分工。主进程解析真实目标，将本次选中的完整用户原话（定时则为绑定计划的指令）、可选分工和必填验收条件分开传入，不复制整个对话历史，不自动传全部附件。`AssignmentReceipt` 只返回 `assignmentRef, revision, deliveryId`。
- `transferWork(origin: TrustedTurn, workRef: string, expectedRevision: number, targetSessionId: string): Promise<WorkReceipt>`。责任键为原始来源与稳定交付项，目标是带版本的绑定。主进程持有预算和权限。

- [ ] **3.1** 在一条消息同时派给同一项目的两个工作上验证标识，分别有无分工消息。验证两次均收到本次选中的完整用户原话与各自的验收条件，附件只传明确选中的文件。另以预算剩三、四项并发提交，重复其中一项。插入同一旧修订的两个转交请求。

```ts
expect(new Set([first.assignmentRef, second.assignmentRef]).size).toBe(2)
expect(admitted).toHaveLength(3)
expect(blocked).toHaveLength(1)
expect(replay.deliveryId).toBe(admitted[0].deliveryId)
expect(acceptedTransfers).toHaveLength(1)
```

- [ ] **3.2** 运行 `pnpm test:main src/main/ai/agentSession/__tests__/coordinatorAssignments.test.ts src/main/ai/agentSession/__tests__/coordinatorDispatch.test.ts`，先验证旧单跳能否区分同一请求的多项委托及其重放。
- [ ] **3.3** 为跨轮责任追加最小存储，含来源、稳定项、父责任、原分支、持有人、修订、待办及最终凭据。普通单跳不建。按来源和稳定项号核对受理记录。批量提交允许部分成功，重放已受理项只返回原凭据。
- [ ] **3.4** 对项目主会话使用 `none` 启动投递，在同一事务复核真实交互或定时来源、范围、版本及授权，无须匹配引用原文，按唯一受理操作扣减根预算，写责任与回信锚点。复用主线已有的 `beforePersist` 和 `onPersist`，不嵌套另一次写事务。回滚不扣额度，失败不回滚已提交的其他项。
- [ ] **3.5** 转交时同时核验新持有人可接收和旧修订仍有效。原工作引用不变，验收以新版本为准。旧回执只进历史。只读进度查询不改变责任，不允许标题碰撞产生转交。
- [ ] **3.6** 运行 `pnpm db:migrations:generate` 并复跑 3.2 与 `pnpm test:main src/main/data/services/__tests__/AgentSessionMessageService.test.ts`。验证旧数据可读、重放不重复扣减、首次受理后退出仍可用原批量参数核对受理情况。
- [ ] **3.7** 提交 `git commit -S --signoff -m "feat(personal-assistant): track continuing assignments and result coverage"`。

### Task 4 — 受信递归与唯一终局

**Files**

- 扩展 `src/main/ai/agentSession/coordinatorAssignments.ts`、`src/main/ai/agentSession/paAccess.ts`、`src/main/ai/mcp/servers/cherryAutonomyTools.ts`、`src/main/ai/runtime/agentMcpServers.ts` 和 `src/main/ai/toolApproval/builtinToolPolicyRegistry.ts`。
- 修改 `src/main/ai/runtime/piDurable/piBehaviorHost.ts`、`src/main/ai/runtime/piDurable/durableMcp.ts`、`src/main/ai/runtime/piDurable/piApprovalFacts.ts` 和 `src/main/ai/agentSession/AgentSessionDeliveryService.ts`。
- 新建 `src/main/ai/agentSession/__tests__/coordinatorReply.test.ts`，扩展 `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`。

**Interfaces**

- `replyToParent(origin: TrustedTurn, input: ParentReply): Promise<AssignmentReceipt>`。`ParentReply` 包含 `message, final, assignment?, attachments?`，终局必须带 `outcome`，可取 `success | partial | failed | cancelled`。唯一候选无需模型填写引用。多个候选返回当前可用的命名短引用且不发送。
- 工具 `coordinate_project` 只对具备该次委派权限的全局总管开放。项目经 `reply` 回报直接委派者，仍用 M1 的 `dispatchWork` 向本项目工作会话派工。`send_to_user` 只向原始获准用户入口交付。

- [ ] **4.1** 在一个项目会话先后放入两个委托，再插入普通用户修订。验证歧义无副作用，进度不占终局，终局与取消只能有一个胜者，原始发送分支不随新输入变化。

```ts
expect(ambiguous.code).toBe('AMBIGUOUS_TARGET')
expect(progress.delivery.inReplyTo).toBeNull()
expect(finals.map(m => m.delivery.inReplyTo)).toEqual([firstStartId])
expect(parentAfterChildReply.state).not.toBe('closed')
expect(unrelatedOwner.pending).toBe(true)
```

- [ ] **4.2** 运行 `pnpm test:main src/main/ai/agentSession/__tests__/coordinatorReply.test.ts src/main/ai/runtime/piDurable/durableMcp.test.ts`。确认普通 headless 拒绝仍成立，合法受管回报在接线前无法完成。
- [ ] **4.3** 按原生根、实际线程、调用、责任和当前工作区，从 Main 解析有效授权。发现、直接调用、Code Mode、子线程继承和恢复都检查同一事实。拒绝自派、回派祖先、跨项目或末级横向投递。可核验的范围内 `coordinate_project` 与 `dispatch_work` 正常派工、续接和转交无需额外审批，无效调用返回模型纠正。执行者或当前委派中的前台子智能体如有真实工具审批，复用 M1 的原调用审批。项目直接发起归项目入口，全局经项目转派归全局入口，无需任一总管继续执行。无符合条件的响应渠道时只执行范围内无需额外审批的受管动作。
- [ ] **4.4** 第一次投递正常消费并释放 `turnRef`。后续汇报按责任定位。进度作为新的单向消息，通过责任引用关联。终局按当前版本和未关闭状态条件更新，同一事务写入发往原分支的 `none` 消息，将 `deliveryInReplyTo` 指向启动投递，保存 `finalDeliveryId`。交付失败回滚，已提交的同意图重试返回原回执，冲突终局和迟到进度被拒绝。
- [ ] **4.5** 在任务 3 的关联上处理多个子项的结果。每份回执可分别唤醒上级。项目总管可报进度。有已受理子项在执行或其回执待处理时，保留父委托和回报路径，暂不提交终局。子级关闭后上级独立验收，拒绝结果时新建修订，不重开旧终局。保留控制请求、局部失败、权限撤回和证据分歧。
- [ ] **4.6** 复跑 4.2 与 `pnpm test:main src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts src/main/ai/mcp/servers/__tests__/cherryAgentDelegate.integration.test.ts`。必须同时观察合法上行成功、伪造上行与普通后台被拒、进度后唯一终局。首轮先提交终局再中断，仍应只有一条结果。验证直接项目及全局经项目派工均无额外弹窗，真实工具审批只在原用户入口出现一次，两个总管结束当轮后仍可响应，拒绝、取消、撤权或失效时不执行，重复响应不能导致重复执行。
- [ ] **4.7** 提交 `git commit -S --signoff -m "feat(personal-assistant): close project assignments with a scoped reply"`。

### Task 5 — 分支、暂停和崩溃恢复

**Files**

- 扩展 `src/main/ai/agentSession/CoordinatorService.ts`、`src/main/ai/agentSession/coordinatorScheduler.ts`、`src/main/ai/agentSession/coordinatorAssignments.ts`、`src/main/data/services/AgentSessionMessageService.ts`、`src/main/ai/agents/AgentLifecycleService.ts`。
- 接入 `src/main/ai/agentSession/recoverSessionDeliveries.ts` 和 `src/main/ai/runtime/piDurable/recoverDurableReplies.ts` 的启动顺序。新建 `src/main/ai/agentSession/__tests__/coordinatorRecovery.test.ts`。

**Interfaces**

- `reconcileAssignments(): Promise<void>` 依次对账原生输入、投递、开放责任和待发布记录。`assertProjectActive(tx: DbOrTx, workspaceId: string, expectedRevision: number): void` 供项目领取与 M3 到期检查共用。恢复及撤权沿用 M1 的目标唤醒机制。

- [ ] **5.1** 在批量首项受理、启动投递消费、项目终局提交和用户发布前后分别中断。另测仅派出第一项就退出，恢复时不为从未发起的独立调用创建工作。重启时改变选中分支、项目状态及原会话智能体，测试旧授权不可转移。

```ts
expect(recovered.startDeliveryIds).toEqual([originalStartId])
expect(replayedFirst.deliveryId).toBe(originalStartId)
expect(paused.newStarts).toBe(0)
expect(lateReceipt.changedCurrentRevision).toBe(false)
expect(replayed.publicMessageId).toBe(committed.publicMessageId)
```

- [ ] **5.2** 运行 `pnpm test:main src/main/ai/agentSession/__tests__/coordinatorRecovery.test.ts src/main/ai/agentSession/__tests__/recoverSessionDeliveries.test.ts`。先证明单独扫描原生未消费投递无法找回已消费但未结的责任。
- [ ] **5.3** 保留启动顺序，先核验 Pi 接纳，再修复丢失的投递关联。按原责任和成果版本补查，不重新执行已消费的启动消息。仅当责任未结且没有在途子项、待审批操作、未读结果或后续触发时按版本补救一次。仍无可核实进展则显示待核对。进度不延续期限。
- [ ] **5.4** 主动暂停与领取共用互斥边界。暂停后不启动新工作，在途结果正常结算，恢复后只领取仍有效项。删除、改派、分支重写和归档前检查未结责任与原始锚点。取消或超时只能停止对应的活跃回合。失去分支证据时保留受限卡片并等待确认。
- [ ] **5.5** 复跑 5.2 及 `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.branch.test.ts src/main/ai/agents/__tests__/AgentLifecycleService.recovery.test.ts src/main/ai/agentSession/__tests__/AgentSessionArchivePersistence.integration.test.ts`。分别验证删除前零副作用、关窗后仍能接收回执、重启无重复、旧回执不可改新稿。
- [ ] **5.6** 提交 `git commit -S --signoff -m "feat(personal-assistant): recover open project responsibilities"`。

### Task 6 — 全局入口内的项目管理和工作位置

**Files**

- 新建 `src/renderer/pages/personalAssistant/ProjectSettings.tsx`、`src/renderer/pages/personalAssistant/useProjectScopes.ts` 和 `src/renderer/pages/personalAssistant/__tests__/ProjectSettings.test.tsx`。
- 修改 M1 的 `src/renderer/pages/personalAssistant/PersonalAssistantPage.tsx`、`src/renderer/pages/personalAssistant/WorkCard.tsx`、`src/renderer/i18n/locales/en-us.json` 和 `src/main/ai/agentSession/coordinatorDispatch.ts`。
- 主线已有 `src/main/ai/agents/WorkspaceEnvironmentService.ts`、`src/main/data/services/AgentWorkspaceEnvironmentService.ts`、`plugins/vcs/src/server/worktreeProvisioner.ts`，复用它们。检查 `src/main/ai/runtime/agentSessionWorkspace.ts`、`src/main/ai/runtime/agentMcpServers.ts`、`src/main/services/file/FileEditService.ts`。新建 `src/main/ai/agentSession/__tests__/coordinatorEnvironment.test.ts`。

**Interfaces**

- `useProjectScopes(): { projects: ProjectScope[], refresh: () => Promise<void> }`。`ProjectSettings({ workspaceId, onSaved }: { workspaceId?: string, onSaved: (scope: ProjectScope) => void })` 只使用任务 1 的命令。M4 复用该组件。
- 扩展 `dispatchWork` 的受信目标解析。工作区身份、环境与工作修订同时绑定。未明确迁移时沿用原工作地点。沿用[普通 Pi 文件语义](2026-12-16-personal-assistant-technical-design.md#pa-native-file-operations)，写入前复核委派和既有权限。

- [ ] **6.1** 测并发配置冲突、直派后项目可见性、启动时指定已释放环境、选择 A 工作树而目标最近在 B、创建后直接编辑，以及拒绝、撤销或环境失效后禁止写入。

```ts
expect(projectModelCallsAfterSettings).toBe(0)
expect(effectiveCwd).toBe(worktreeA.path)
expect(authorizedRoots).not.toContain(workspaceB.path)
expect(releasedEnvironment.dispatchCount).toBe(0)
expect(await readFile(editedReportPath, 'utf8')).toBe(revisedReport)
expect(existsSync(cancelledWritePath)).toBe(false)
```

- [ ] **6.2** 运行 `pnpm test:renderer src/renderer/pages/personalAssistant/__tests__/ProjectSettings.test.tsx` 和 `pnpm test:main src/main/ai/agentSession/__tests__/coordinatorEnvironment.test.ts`。红灯须反映错误绑定、丢失配置冲突或委派失效后仍能写入。
- [ ] **6.3** 提供创建、选择、改名、项目指令、暂停、归档和恢复操作。归档保留已完成成果与普通会话。选定项目只限制范围，不能自动认领历史或强制总管推理。用 i18next 接入所有文案，执行 `pnpm i18n:sync`、补译后 `pnpm i18n:check`。
- [ ] **6.4** 穿透验证会话、运行时、MCP 和文件工具的实际工作位置。只在适用的 Git 目标上按需创建独立工作树。投递失败只回收本次新建且无用户修改的资源。无 Git 的普通目录保持可用，缺少显式环境不得退到主仓库。
- [ ] **6.5** 复跑 6.2 及 `pnpm test:main src/main/ai/agents/__tests__/WorkspaceEnvironmentService.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.workspace.test.ts src/main/services/file/__tests__/FileEditService.test.ts`。两个布局复查旧普通工作不受影响。
- [ ] **6.6** 提交 `git commit -S --signoff -m "feat(personal-assistant): manage projects and preserve work locations"`。

### Task 7 — 递归路径和冲突证据的桌面验收

**Files**

- 新建 `tests/e2e/smoke/personalAssistantProjects.test.ts`。复用 `tests/e2e/smoke/personalAssistant.test.ts`、`tests/e2e/smoke/agentWorkspace.test.ts` 和 `tests/e2e/smoke/piDurableTurnAuthority.test.ts`。
- 核对 `docs/dev/references/ai/agent-session-runtime.md` 的实际行为和 `pnpm docs:affected` 列出的文档，成对更新适用内容。

**Interfaces**

- 使用全局真实入口和独立测试资料库。受控模型固定时序，真实模型验证任务选择与证据判断。两套证据独立记录。工作结果通过已授权的卡片确认，不能靠内部状态断言替代可用性。

- [ ] **7.1** 先直接派给 A，之后要求项目协调迁移和测试。测试先回、用户中途问 B、迁移后回。比较两个项目同名工作，在批量首项受理后强退，重启后重放同一请求。用户要求一次汇总时，由总管按最新指令和实际结果决定何时答复。跨回执汇总文本用 `covered_delivery_ids` 列出同一请求中实际覆盖的成功结果。验证重复回执不重复发布，未覆盖项仍能单独汇报，跨请求引用被拒绝。再用 Spec 的报价和结算预览文件验证结论翻转与口径冲突。

```ts
expect(firstResume.projectWakeCount).toBe(0)
expect(projectHistory).toContain(firstResume.workRef)
expect(new Set(terminalMessageIds).size).toBe(1)
expect(visibleFinalReports).toHaveLength(1)
expect(quoteChoices).toEqual(['B', 'A'])
expect(conflictingEvidence.priceGapCny).toBe(40)
expect(orderSubmissions).toBe(0)
```

- [ ] **7.2** `pnpm build` 后运行 `pnpm test:e2e tests/e2e/smoke/personalAssistantProjects.test.ts`。用可撤销的故障注入让重复终局或桥接到错误项目的断言失败。保留证据并还原故障。
- [ ] **7.3** 在相同输入中只将 A 运费从 500 改为 100，B 包邮 10,100，A 裸价 9,800。另用 Spec 的独立两份文件重现 40 元冲突。核对原材料可打开、未擅自下单，撤权后不能读取或重发。再执行两次压缩与重启，验证已提交前缀、原分支和新回执。
- [ ] **7.4** 复跑 7.2 及 `pnpm test:e2e tests/e2e/smoke/personalAssistant.test.ts`。记录托管目录、暂停、计费、工作回收和授权故障的证据，执行路线图中的逐层检查。确认 M3 可依靠既有绑定和唯一结算，M4 可只读浏览配置而不创建总管。
- [ ] **7.5** 提交 `git commit -S --signoff -m "test(personal-assistant): exercise project handoff and recovery"`。

## AC 覆盖与交接

- 任务 1、2、6 覆盖 AC1、AC5、AC7、AC8 的绑定部分、AC18、AC24、AC26。独立项目页在 M4A 验证。
- 任务 3–5 覆盖 AC3、AC4、AC6、AC9、AC10、AC12、AC17、AC25。时间触发、连续失败暂停与跨周末恢复留给 M3。
- 任务 7 对 AC11、AC13、AC16、AC19–AC23 的既有能力做组合回归。M2 不以项目页已存在为前提。业务终局与用户已读、第三方送达始终分别核实。
