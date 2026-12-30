# Cherry Studio Personal Assistant M4 Implementation Plan

> **范围更新。** M4A 的独立项目页与手动选择范围已退役，下面保留原计划供追溯。后续实现以[工作区与按需项目配置](2026-12-16-personal-assistant-technical-design.md#pa-workspace-lifecycle)为准。M4B 单独排期。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在独立 Projects 页面管理项目、查看工作和计划、续接同一项目主会话。通用 Workspace 多目录另行交付。

**Architecture:** Projects 用 `workspaceId` 定位 M2 项目。项目主会话复用 PA 的公开对话和输入组件，工作与计划复用各自的投影和卡片。M4B 从现有 Workspace 增加可选附加目录，每次会话依然只有一个 cwd。

**Tech Stack:** Electron、TypeScript、React、TanStack Router、DataApi、Drizzle SQLite、Vitest、Playwright。

**Spec:** [个人助理与按需项目协调](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.zh.md) · [English](../../../.agents/notes/proposed/feature/2026-12-09-local-project-coordinator.md) · [总路线图](2026-12-17-personal-assistant-roadmap.md)

## Global Constraints

- [M1](2026-12-17-personal-assistant-m1.md)、[M2](2026-12-17-personal-assistant-m2.md)、[M3](2026-12-17-personal-assistant-m3.md) 完成后实施 M4A。独立 Projects 页面是首版之后的增强。M4B 另立提案，覆盖普通 Workspace。M4A 不依赖 M4B。任务 5–6 的接口是后续提案的实施候选。
- 每个 `workspaceId` 至多一个项目和一个固定主会话。创建、浏览与管理项目保持惰性。仅按需委派或用户明确打开项目主会话时调用 M2 `ensure`。暂停、归档、撤权和绑定损坏按原契约处理，修复沿用 M2 已有流程。
- 项目页面复用同一种总管角色、调度、权限和交付。旧工作按原来源、分支和修订交付。工作引用与 URL 只负责定位。普通工作入口、最近记录、搜索、通知和远程端继续使用原有可见性规则。
- 在实际实施基线读开发指南、前端测试规范、设计规范、渲染层架构和目标目录 README。按锁文件配置 Node 与 pnpm，先运行 `pnpm install`、`pnpm check --plan`。在主线 `0ee5fb39490cc656a638ffd8f96f22c59055009d` 已核对既有侧栏注册表和系统协议。菜单有命令时走现有命令宿主。[开发指南](../../dev/contrib/development.md) · [前端测试规范](../../dev/references/testing/frontend-testing.md) · [DESIGN.md](../../../DESIGN.md) · [Renderer contribution 架构](https://github.com/CherryHQ/cherry-studio/blob/0ee5fb39490cc656a638ffd8f96f22c59055009d/.agents/notes/implemented/architecture/2026-12-16-renderer-contribution-architecture.zh.md)
- 用户可见文本统一用 i18next。修改 `src/renderer/i18n/locales/en-us.json` 后运行 `pnpm i18n:sync`、补齐各语言、跑 `pnpm i18n:check`。使用 `@cherrystudio/ui` 和 Tailwind CSS。数据用 DataApi，命令用 IpcApi。数据库测试使用 `setupTestDatabase()` 和生产迁移。
- 每个任务记录红灯和同命令通过的证据。测试片段中的对象由对应夹具产生。只暂存任务路径及必要生成物，提交前运行 `git diff --cached --check`，提交后用 `git cat-file commit HEAD` 核对签名。提 PR 前运行 `pnpm change:scope --base "$BASE"` 和 `pnpm docs:affected --base "$BASE"`，其中 `BASE` 是核实的当前层父提交。

## Review Focus

1. 双窗口打开同一项目，切换再返回并重启，仍进入原主会话。仅浏览未绑定项目与打开损坏绑定均无替代创建。任务 1、4。
2. 项目管理提交过期修订，或在已登记计划和普通会话存在时归档再还原。保留原绑定、历史和文件。任务 2、4。
3. 快速从 A 切换至 B 时收到 A 的晚响应，或收到伪造、撤权工作链接。页面只显示当前项目的获准材料与计划。任务 3、4。
4. 全局直派项目工作与项目内交办并存，任务同名且在不同分支。工作卡续改精确命中，原报告留在原交付位置。任务 3、4。
5. 旧库、普通工作区、重复目录、移除目录、符号链接和已释放 Git worktree。挂载关系与授权分开核对，实际 cwd 只有一个。任务 5、6。

---

## 文件归属和依赖

| 范围 | 顺序              | 所有者与验证                                                                        |
| ---- | ----------------- | ----------------------------------------------------------------------------------- |
| M4A  | 1 → 2 → 3 → 4     | Projects 路由、PA 对话组件、M2 项目管理、M1 工作卡与 M3 计划卡，最后验证 Electron   |
| M4B  | 独立 Spec → 5 → 6 | Workspace 目录关系、普通 Workspace 管理和显式材料选择，验证旧库、权限及 Environment |

### Task 1 — Projects 入口与固定主会话

**Files**

- 新建 `src/renderer/routes/app/projects.tsx`、`src/renderer/pages/personalAssistant/ProjectsPage.tsx`、`src/renderer/pages/personalAssistant/CoordinatorConversation.tsx` 与 `src/renderer/pages/personalAssistant/__tests__/ProjectsPage.test.tsx`。修改同域 `PersonalAssistantPage.tsx` 复用对话组件。由路由生成器更新 `src/renderer/routeTree.gen.ts`。
- 修改 `src/renderer/utils/sidebar.ts`、`src/renderer/components/app/sidebarIcons.tsx`、`src/renderer/i18n/label.ts`、`src/renderer/utils/routeTitle.ts`、`src/renderer/components/layout/tabIcons.ts`、`src/shared/utils/navigationPath.ts`。使用已有侧栏选择与两种布局，Projects 为可添加的应用入口，保留自定义快捷方式和启动页。
- 扩展 `src/renderer/components/app/__tests__/Sidebar.test.tsx` 和 `src/main/services/protocol/handlers/__tests__/navigate.test.ts`。系统链接沿用 `src/main/services/protocol/handlers/navigate.ts` 和主窗口导航。

**Interfaces**

- `/app/projects` 接受可选 `workspaceId` 及 `view?: 'overview' | 'conversation'`。系统链接形如 `cherrystudio://navigate/app/projects?workspaceId=…&view=conversation`。路由校验标量参数，无法访问的项目显示空态。浏览列表和显式概览只读取 `GET /pa/scopes`。
- `CoordinatorConversation({ binding }: { binding: { agentId: string, mainSessionId: string } })` 消费 `POST /pa/scopes/ensure { workspaceId }` 的绑定，复用 M1 公开历史与可信输入。已绑定项目返回相同主会话。M2 `NEEDS_REPAIR` 显示修复态，禁用依赖失效绑定的操作。

- [ ] **1.1** 测试两种侧栏布局、浏览未绑定项目概览、首次明确打开、切 B 回 A、读取损坏绑定，以及系统协议保留路由参数。

```ts
expect(ensure).not.toHaveBeenCalled()
await openConversation(projectA.workspaceId)
await switchAwayAndBack(projectA.workspaceId)
expect(ensure).toHaveBeenLastCalledWith({ workspaceId: projectA.workspaceId })
expect(composerSessionId()).toBe(projectAMainSessionId)
await openBrokenProject()
expect(screen.queryByRole('textbox')).toBeNull()
```

- [ ] **1.2** 运行 `pnpm test:renderer src/renderer/pages/personalAssistant/__tests__/ProjectsPage.test.tsx src/renderer/components/app/__tests__/Sidebar.test.tsx` 和 `pnpm test:main src/main/services/protocol/handlers/__tests__/navigate.test.ts`。新增路由入口和会话挂载断言先失败。协议透传作为通过对照。
- [ ] **1.3** 注册项目路由、应用、图标与标题。点击活跃项目默认打开它的主会话。首次明确进入对话时调用 `ensure`，后续始终返回同一绑定。列表、显式概览、设置和卡片预览不创建主会话。切换时清除上一项目的对话和引用，只采用当前请求的响应。全局 PA 与 Projects 共用 `CoordinatorConversation`，沿用原提交入口及审批。
- [ ] **1.4** 复跑 1.2 和 `pnpm test:renderer src/renderer/pages/personalAssistant/__tests__/PersonalAssistantPage.test.tsx`。同时核对普通最近会话和启动页。
- [ ] **1.5** 提交 `git commit -S --signoff -m "feat(projects): open fixed coordinator conversations"`。

### Task 2 — 项目管理与生命周期

**Files**

- 修改 `src/renderer/pages/personalAssistant/ProjectsPage.tsx`、`src/renderer/pages/personalAssistant/ProjectSettings.tsx`、`src/renderer/pages/personalAssistant/useProjectScopes.ts`。扩展 `src/renderer/pages/personalAssistant/__tests__/ProjectsPage.test.tsx`。
- 复用 `src/renderer/components/resourceCatalog/WorkspaceSelector.tsx` 和 M2 的 `src/shared/data/api/schemas/personalAssistant.ts`、`src/main/data/api/handlers/personalAssistant.ts`。

**Interfaces**

- `GET /pa/scopes` 得到 `ProjectScope[]`，项目字段为 `workspaceId, name, instructions?, state, revision, binding`。名称来自 Workspace，状态为 `active | paused | archived`，绑定为 `unbound | bound | needs_repair`。
- `POST /pa/projects` 接受选中的 `{ workspaceId }` 或没选目录时的 `{ name }`。项目编辑和状态切换经 `PUT /pa/projects/:workspaceId` 发送 `{ expectedRevision, name?, instructions?, state? }`，服务端返回新版本或冲突。

- [ ] **2.1** 测试已有 Workspace 启用、自建托管项目、改名和指令、暂停恢复、归档还原、修订冲突。用另一个窗口提交的最新版本作为冲突对照。

```ts
expect(createProject).toHaveBeenCalledWith({ workspaceId })
expect(updateProject).toHaveBeenLastCalledWith(workspaceId, { expectedRevision: 2, state: 'archived' })
expect(ensure).not.toHaveBeenCalled()
expect(screen.getByRole('alert')).toHaveTextContent(conflictMessage)
expect(renderedScope().revision).toBe(3)
```

- [ ] **2.2** 运行 `pnpm test:renderer src/renderer/pages/personalAssistant/__tests__/ProjectsPage.test.tsx`，管理动作或冲突提示缺失应失败。
- [ ] **2.3** 在页面接入 M2 现有表单，复用按修订写入、忙碌态和数据刷新。归档项目在归档视图可见并可还原。冲突重新加载服务器版本并保留用户输入供复核，禁止自动覆盖。归档通过项目接口完成，不调用 Workspace 删除或重新建立主会话。
- [ ] **2.4** 复跑 2.2，并运行 `pnpm test:main src/main/data/api/handlers/__tests__/agentWorkspaces.integration.test.ts` 验证原有 Workspace 数据路径。
- [ ] **2.5** 提交 `git commit -S --signoff -m "feat(projects): expose project lifecycle controls"`。

### Task 3 — 工作、计划与授权深链

**Files**

- 新建 `src/renderer/pages/personalAssistant/ProjectOverview.tsx` 和 `src/renderer/pages/personalAssistant/__tests__/ProjectOverview.test.tsx`。修改 `src/renderer/pages/personalAssistant/ProjectsPage.tsx` 与 `src/renderer/routes/app/projects.tsx`，复用同域 `WorkCard.tsx` 和 `PlanCard.tsx`。
- 在 `src/main/data/api/handlers/personalAssistant.ts` 和 `src/shared/data/api/schemas/personalAssistant.ts` 中复核项目过滤与当前授权。若详情还未接受范围，给 `GET /pa/works/:id` 增加可选 `workspaceId` 查询约束。新建 `src/main/data/api/handlers/__tests__/personalAssistantProjectWorks.test.ts` 固定契约。

**Interfaces**

- `ProjectOverview({ workspaceId }: { workspaceId: string })` 读取 `GET /pa/works?workspaceId=…`、`GET /pa/schedules?workspaceId=…`，展示获准已提交的 `WorkCardData` 与 `PlanCardData`。沿用 M3 `PlanCard({ plan })` 的编辑、归属与阻塞展示。
- 项目深链可带 `workRef`。详情走 `GET /pa/works/:id?workspaceId=…`，由 Main 核对项目归属与当前授权，`id` 为 `workRef`。重新读取当前修订，卡片的“继续修改”交给 M1/M2 原引用流程，引到可提交该工作的总管输入。过期或失效链接显示统一不可用态，移除卡片引用可发起独立输入。

- [ ] **3.1** 分别测试同名工作、不同来源与分支、跨项目链接、授权撤销、切项目时旧请求晚到、同一智能体下普通计划绑定会话可见、PA 内部会话隐藏的对照。

```ts
expect(screen.queryByText(projectAOnlyTitle)).toBeNull()
expect(screen.getByText(projectBPlan.instruction)).toBeVisible()
await expect(readProjectWork(projectBId, projectAWorkRef)).rejects.toThrow()
await expect(readProjectWork(projectAId, revokedWorkRef)).rejects.toThrow()
expect(sent.workRef).toBe(selectedWorkRef)
expect(deliveriesAfterNavigation).toEqual(deliveriesBeforeNavigation)
```

- [ ] **3.2** 运行 `pnpm test:renderer src/renderer/pages/personalAssistant/__tests__/ProjectOverview.test.tsx` 和 `pnpm test:main src/main/data/api/handlers/__tests__/personalAssistantProjectWorks.test.ts`。概览、引用或范围约束应产生目标失败。
- [ ] **3.3** 用工作卡展示负责人、状态、阻塞和可访问成果，用计划卡展示计划与其运行摘要。带 `workRef` 的深链打开概览和对应卡片。查询键包含 `workspaceId`，切换或撤权后清空旧卡。详情与产物分别沿用各自访问检查。任何原始会话 ID、正在运行的计划或普通任务归属都不能替代授权。
- [ ] **3.4** 普通直接链接继续使用 M1 的工作卡重定向。续改携带同一 `workRef`，Main 按已有绑定核验原目标、分支与修订。仅打开卡片或切换页面时不投递。复跑 3.2 与 `pnpm test:renderer src/renderer/pages/personalAssistant/__tests__/PlanCard.test.tsx`。
- [ ] **3.5** 提交 `git commit -S --signoff -m "feat(projects): show scoped work and plans"`。

### Task 4 — Electron 验收与既有安全回归

**Files**

- 新建 `tests/e2e/smoke/projects.test.ts`。复用 `tests/e2e/smoke/personalAssistant.test.ts`、`tests/e2e/smoke/piDurableTurnAuthority.test.ts` 和 `tests/e2e/smoke/agentWorkspace.test.ts` 的临时资料库、模型夹具与重启方法。
- 回归 `src/main/data/services/__tests__/AgentSessionVisibility.test.ts`、`src/main/data/api/handlers/__tests__/agentSessions.test.ts`、`src/main/services/remoteAccess/__tests__/agent.test.ts` 和 `src/main/data/services/__tests__/JobScheduleService.test.ts`。

**Interfaces**

- 通过真实侧栏、项目与工作深链、项目表单及普通工作入口观测 AC8 页面分支。M2 SQLite 唯一性依然由原测试证明。用主进程已有的公开结果和运行轨迹核对实际目标、授权与交付位置。

- [ ] **4.1** 同一资料库双窗口打开项目 A，切 B 回 A 并重启。加入暂存的工作和计划、归档还原、损坏绑定以及跨项目链接。对照 M1–M3 的普通入口、失效授权、同名工作、原分支、暂停与交付行为。

```ts
expect([openedA, secondWindowA, switchedBackA, restartedA]).toEqual(Array(4).fill(originalA))
expect(openedB).not.toBe(originalA)
expect(workAfterEdit.branchId).toBe(originalWork.branchId)
expect(publishedAfterSwitch).toEqual(publishedBeforeSwitch)
expect(visibleWorkerSessionIds).toEqual([])
```

- [ ] **4.2** 运行 `pnpm build` 与 `pnpm test:e2e tests/e2e/smoke/projects.test.ts`。在测试副本临时用最近会话取代固定绑定，验证切回断言变红，再还原注入。
- [ ] **4.3** 实现双窗口和重启夹具，使用真实路由加载与来源绑定取证，按已提交的工作、计划和交付事件等待。两项目历史由预置的带标记公开答复区分，附带一个内部明文标记验证普通出口。
- [ ] **4.4** 在还原注入的版本运行 `pnpm build` 与 `pnpm test:e2e tests/e2e/smoke/projects.test.ts tests/e2e/smoke/personalAssistant.test.ts tests/e2e/smoke/piDurableTurnAuthority.test.ts tests/e2e/smoke/agentWorkspace.test.ts`。对照 AC3、AC5、AC7、AC10、AC11、AC14、AC15、AC23、AC25、AC26，覆盖伪造引用被拒、受管会话不可见、审批与原报告保持原去向、归档保留文件和历史。运行 `pnpm test:main src/main/data/services/__tests__/AgentSessionVisibility.test.ts src/main/data/api/handlers/__tests__/agentSessions.test.ts src/main/services/remoteAccess/__tests__/agent.test.ts src/main/data/services/__tests__/JobScheduleService.test.ts`，记录夹具与真实桌面所覆盖的条件。
- [ ] **4.5** 提交 `git commit -S --signoff -m "test(projects): verify desktop continuity and isolation"`。

<a id="workspace-directories"></a>

### Task 5 — 通用 Workspace 附加目录数据

**Files**

- 先按 [Agent Note 流程](../../../.agents/notes/README.md) 在 `.agents/notes/proposed/feature/` 提出独立 `workspace-multiple-directories` Spec 双语三件套，定稿后按确认的契约实施。
- 新建 `src/main/data/db/schemas/agentWorkspaceDirectory.ts` 与 `src/main/data/db/schemas/__tests__/agentWorkspaceDirectory.test.ts`。修改 `src/main/data/services/AgentWorkspaceService.ts`、`src/shared/data/api/schemas/agentWorkspaces.ts`、`src/main/data/api/handlers/agentWorkspaces.ts` 和 `src/main/data/api/handlers/__tests__/agentWorkspaces.integration.test.ts`。通过生产工具追加迁移。

**Interfaces**

- 主目录仍是 `AgentWorkspaceEntity.path`。附加目录由 `WorkspaceDirectory { id: string, path: string }` 表示。候选 DataApi 为 `GET /agent-workspaces/:workspaceId/directories` 返回数组、同路径 `POST { path }` 返回已登记项、`DELETE /agent-workspaces/:workspaceId/directories/:directoryId` 移除关系。现有 `/agent-workspaces` 响应兼容旧客户端。

- [ ] **5.1** 用仅有主目录的历史库、普通 Workspace、Project Workspace 和真实目录做测试。并发登记同一个规范路径，覆盖主目录别名和删除关联后数据。

```ts
expect(oldWorkspace.path).toBe(primary)
expect(await listDirectories(legacyId)).toEqual([])
expect(duplicate.id).toBe(first.id)
await expect(addDirectory(workspaceId, primaryAlias)).rejects.toThrow()
expect(await readFile(extraFile, 'utf8')).toBe(originalContent)
```

- [ ] **5.2** 运行 `pnpm test:main src/main/data/db/schemas/__tests__/agentWorkspaceDirectory.test.ts src/main/data/api/handlers/__tests__/agentWorkspaces.integration.test.ts`，新增关系和 API 缺失应失败。
- [ ] **5.3** 目录选择后由 Main 核实实际的规范目录。候选表 `agent_workspace_directory` 的字段为 `id, workspaceId, path`，`workspaceId` 外键跟随 Workspace 删除，`(workspaceId, path)` 唯一。用同步写事务完成登记与移除。移除仅删除关系。用 `pnpm db:migrations:generate` 追加迁移，并对已有数据的库应用。旧 Workspace 无附加项时沿原单目录路径。
- [ ] **5.4** 复跑 5.2 与 `pnpm test:main src/main/data/services/__tests__/AgentWorkspaceService.test.ts`。覆盖非目录、缺失目录、非法 Workspace 与拒绝删除时原记录。
- [ ] **5.5** 提交 `git commit -S --signoff -m "feat(workspaces): persist optional additional directories"`。

### Task 6 — 普通 Workspace 管理和授权材料选择

**Files**

- 新建 `src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceDirectoriesDialog.tsx` 及 `src/renderer/components/resourceCatalog/dialogs/workspace/__tests__/WorkspaceDirectoriesDialog.test.tsx`。修改该目录 `index.ts` 和 `src/renderer/components/resourceCatalog/WorkspaceSelector.tsx`。
- 扩展 `src/renderer/components/composer/tools/components/AttachmentButton.tsx`、`src/renderer/components/composer/tools/definitions/attachmentTool.tsx`、`src/renderer/components/composer/variants/AgentComposer.tsx` 接入带 `workspaceId` 的目录选择。扩展 M1 的 `src/main/ai/messages/agentSessionAttachments.ts` 与 `src/main/ai/messages/__tests__/coordinatorAttachments.test.ts`。
- 扩展 `tests/e2e/smoke/agentWorkspace.test.ts`。回归 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.workspace.test.ts`、`src/main/ai/agentSession/fork/__tests__/publication.test.ts`。

**Interfaces**

- `WorkspaceDirectoriesDialog({ workspaceId }: { workspaceId: string })` 按任务 5 契约显示主目录和可选目录，沿用现有文件夹选择器。附件选择界面根据当前 `workspaceId` 列出可选附加目录，普通文件上传沿用原入口。项目材料继续使用文件引用与逐文件授权。已有显式 Environment 决定对应会话 cwd，否则沿用主目录。

- [ ] **6.1** 测试普通 Workspace 的目录增删、历史会话 cwd、获准单件、未授权相邻文件、移除目录和符号链接外逃。用已释放 worktree 验证原有阻塞。

```ts
expect(normalRun.cwd).toBe(primary)
expect(worktreeRun.cwd).toBe(environmentPath)
expect(await readAuthorizedFile(selectedRef)).toEqual(expectedBytes)
await expect(readAuthorizedFile(unselectedRef)).rejects.toThrow()
await expect(readAuthorizedFile(removedDirectoryRef)).rejects.toThrow()
await expect(readAuthorizedFile(escapedSymlinkRef)).rejects.toThrow()
expect(releasedWorktreeRun.status).toBe('blocked')
```

- [ ] **6.2** 运行 `pnpm test:renderer src/renderer/components/resourceCatalog/dialogs/workspace/__tests__/WorkspaceDirectoriesDialog.test.tsx` 和 `pnpm test:main src/main/ai/messages/__tests__/coordinatorAttachments.test.ts`。新管理入口和附加材料检查先红。
- [ ] **6.3** 在普通 Workspace 选择器接入目录管理。读取前同时核对附加关系、真实路径归属和材料授权，移除后阻止新的附加目录读取，独立获准的托管件按原规则处理。会话实际 cwd 保持原解析路径。Git worktree 走 Environment 目录与释放流程，目录登记不能扩展 shell、工具、渠道或子会话权限。
- [ ] **6.4** 复跑 6.2，加跑本任务列出的主进程测试及 `pnpm build`、`pnpm test:e2e tests/e2e/smoke/agentWorkspace.test.ts`。桌面测试用两个同名文件验证选中内容并记录实际 cwd。分别启动普通 Workspace 与已启用 Projects 的 Workspace，核对二者都能管理附加目录。
- [ ] **6.5** 提交 `git commit -S --signoff -m "feat(workspaces): manage and select additional directory materials"`。

## AC 覆盖与交接

M4A 完成 AC8 的独立页面场景，复测 AC3、AC5、AC7、AC10、AC11、AC14、AC15、AC23、AC25、AC26 的权限、路由、回执和目录语义。页面可回退到全局 PA，停用页面不删除绑定，不迁移历史。

M4B 采用独立的 Workspace 提案与验收编号，任务 5–6 为实现候选。关闭多目录入口时保留主目录、文件及已有关系，新的附加目录读取须重新授权。不得用 M4B 的状态阻塞 M1–M3 或 M4A。
