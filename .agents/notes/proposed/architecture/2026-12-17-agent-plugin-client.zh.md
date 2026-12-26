# Agent Note: 智能体客户端与插件边界

Status: proposed

[English](2026-12-17-agent-plugin-client.md) | 中文

## Problem

GitHub 评审、笔记选区和翻译结果都可以成为一次智能体任务的上下文。页面需要决定交给智能体什么内容，也需要决定保留多少自己的界面。若提交依赖已挂载的聊天组件，只有一个“总结选区”按钮的页面也得创建聊天视图。若每个页面自行调用 IPC，会话审批、取消和清理又会出现多套行为。

## Proposal

[官方插件提案](2026-12-18-official-plugin-platform.md)保留这些客户端入口，将结构化页面上下文和撤权检查移至 Harness 请求边界。

### 选择接入方式

沿用[统一插件系统](2026-12-02-plugin-module-boundaries.md)的能力分类。以下三种方式共享宿主的会话与回合运行时。页面可以完全不接入智能体。

| 页面需要什么 | 页面提供什么 | 宿主负责什么 |
|---|---|---|
| `AgentChatSlot`，例如笔记侧栏 | 稳定的 `resourceId`、名称、当前上下文，可选已有会话 | 挂载完整聊天，按需创建会话，通过 `onSessionCreated` 通知页面 |
| `AgentConversation`，例如 PR 评审抽屉 | 已选定的 `sessionId`、上下文和可选工具栏 | 渲染该会话的消息、输入和流式更新 |
| `api.agent`，例如自绘翻译页 | 选择智能体，创建或查找会话，提交或取消任务 | 校验请求，复用既有审批、运行与取消流程 |

`AgentChatSlot` 由页面挂载。`agentRightPanelSlot` 则由宿主挂载，插件向其中注册内容。前者消费宿主 UI，后者扩展宿主 UI。笔记和翻译仅为接入示例。

### 拆分客户端契约和 React 接入

可信服务端插件和渲染进程插件在 `setup` 中获得 `ctx.api`，均可调用 `api.agent` 和 `api.workspace`。渲染进程按领域增加窗口交互命令。宿主使用 `@cherrystudio/plugin-sdk/api` 的 `createPluginApi` 为每次激活绑定方法。停用后旧引用失效，进行中的环境供应会取消，已提交的回合仍归会话所有。会话、工作区和回合操作无需挂载 React。导航和删除确认需要窗口提供交互能力。隔离进程不会获得此客户端。

`plugin-sdk/src/api` 只依赖 ES。每个领域声明一份操作契约（如 `AgentHostContract`），在 `HostApiContract` 中显式组合。操作路径是类型受限的元组，决定参数、返回值和进度类型。SDK 在提交时复制页面上下文，绑定取消信号，隔离进度回调异常。窗口方法由各领域组合，同时提供 [`api/window`](../../../../packages/plugin-sdk/src/api/window/index.ts)（`window.notify` 与 `window.openExternalUrl`），由渲染进程宿主适配器执行 Zod 校验。

宿主装配 Provider 与底层桥接（`PluginUiHostProvider`、`PluginScopeProvider`、`useOptionalPluginUiHostBridge`、`usePluginScopeId`、`createPluginRpcClient`、`AgentSessionPluginProvider` 与 `AgentSurfaceProvider`）已拆至 `@cherrystudio/plugin-sdk/host`（通过自定义 `cherry-host` 导出条件隔离，插件默认无法解析）。`<PluginScopeProvider>` 在闭包中冻结按能力裁剪的 `BoundPluginScope`，因此 `@cherrystudio/plugin-sdk/ui` 中的 Hook 不再提供 `explicitPluginId` 越权参数；同时移除 `useHostActions`、`AgentSessionActions.sendAgentPrompt`、`PluginHostBridge` 与 `PluginSessionHost`。跨插件事件订阅与宿主事件广播使用不可伪造的 `defineEvent()` 令牌，并由 `PluginRegistryService` 校验事件归属。

### 宿主调用与扩展边界

- 服务端插件在主进程内调用，交互方式为 `headless`。可信渲染进程使用 `plugin.host.*`，主进程根据发送窗口确定交互对象，并检查内置插件的 ID 和激活代次。插件重启后旧请求失效。宿主页面使用独立绑定。当前隔离插件没有调用入口。
- 两端共享主进程的 Agent 和 Workspace 实现。`sessions.create` 接收完整的 `CreateAgentSessionInput`，由主进程决定是否创建隔离环境。主进程校验会话资格、筛选公开字段、转换错误并解析实时流主题。提交结果只表示回合是否受理。数据变更由 DataApi 通知各窗口。
- 增加操作时只改领域契约、客户端及其处理器。新增领域时在 SDK 和主进程显式装配。传输层负责请求、取消和进度。新增传输方式不会改动领域操作。插件间调用继续走 `plugin.rpc.*`。

清除启用中的内置插件数据时，主进程先停用旧实例，再尝试重新激活。重启结束后向所有窗口发布最新状态与激活代次。窗口通过 `plugin.state_changed` 更换客户端，缓存清理事件只负责清缓存。旧客户端的引用保持失效。异步校验期间如果调用方失效，在进入领域处理器之前终止调用。已受理的回合继续由会话管理。

服务端插件可直接通过主进程提交回合，无需打开窗口。环境创建进度直接返回调用方。即使由另一个插件提供环境，停用调用方也会取消其尚未完成的创建操作。

渲染进程插件作用域内的 `usePluginApi`、`useAgent`、`useWorkspace` 和 `useWindow` 从 `@cherrystudio/plugin-sdk/ui` 读取同一实例。缺少作用域或激活实例时返回 `null`。

客户端实现在 `packages/plugin-sdk/src/api/` 下按领域组织。对外导入路径以包导出表为准。

| 目标目录 | 操作与边界 |
|---|---|
| `api/agent` | `agent.list`、`sessions.get`、`sessions.create`、`turns.submit`、`turns.cancel`。只传标识和值，不传组件引用。渲染进程还可以调用 `sessions.open` 和 `sessions.requestDeletion`。宿主确认后执行永久删除和环境清理。 |
| `api/workspace` | `workspace.list` 和 `workspace.register`。通过 `agent.sessions.create` 请求环境，进度和取消只作用于该次操作 |
| `api/files` | 渲染进程通过 `files.pickDirectory` 选择目录，取消时返回空值。注册工作区是独立操作 |
| `api/window` | 渲染进程通过 `useWindow()` 调用经 `rendererPluginApi` 校验的 `window.notify` 与 `window.openExternalUrl`，替代 `useHostActions()` |
| `host` | 仅宿主使用的装配入口（受 `cherry-host` 条件保护的 `@cherrystudio/plugin-sdk/host`）：包含 `PluginUiHostProvider`、`PluginScopeProvider`、`AgentSessionPluginProvider`、`AgentSurfaceProvider`、`createPluginRpcClient`、`useOptionalPluginUiHostBridge` 与 `usePluginScopeId` |
| `ui/agent` | 消费由 `host` 提供的上下文（`AgentSurfaceProvider` 只提供聊天组件）；插件作用域失效时，组件不能改用宿主页面权限 |
| `server/agent` | 宿主发起的上下文收集、回合观察和工作区环境供应 |

值类型由 `protocol` 定义，插件通过 `@cherrystudio/plugin-sdk/api` 引入。SDK 尚未发布，变更契约时同步迁移所有仓库内调用方。独立测试用模拟宿主验证客户端，无需 React、Electron 或数据库。

### 一次评审如何执行

1. GitHub 选择仓库、PR 和引用。通过 [Git 公开契约](../feature/2026-12-03-git-github-plugins.md)构造环境请求。用户取消选目录时结束本次操作。
2. 页面调用 `sessions.create`。宿主按操作标识分发进度，处理取消，并按[工作区环境协议](2026-12-03-plugin-derived-workspaces.md)提交会话和环境。失败时由供应器回滚已创建的资源。操作结束后释放监听。
3. 页面可以挂载 `AgentConversation`，也可以直接调用 `turns.submit`。提交时复制当前选区或评审内容为 `AgentPageContext`。下一回合需要重新提供。此前的内容仍可能出现在会话历史中。`agentContextProviderHook` 单独负责工作区上下文。
4. 宿主运行回合。Git 通过 `agentTurnBeforeHook` 和 `agentTurnAfterHook` 捕获树快照。快照计算无需提示词正文，向观察者提供摘要需要单独评估用途和权限。自定义变更面板复用 [Diff 渲染](2026-12-15-host-diff-surface.md)。
5. 切换资源时更新 `resourceId`，丢弃旧操作的迟到结果。关闭页面只清理页面监听。取消运行中的回合需要调用 `turns.cancel`，删除会话需要经过宿主确认。

### 自绘页面示例

在提交时读取选区。返回值表示回合是否受理，模型回答会在之后异步完成。

```ts
import type { PluginApi } from '@cherrystudio/plugin-sdk/api'

function reviewSelection(client: PluginApi['agent'], sessionId: string, id: string, content: string) {
  return client.turns.submit(sessionId, 'Review this selection', [{ id, content }])
}
```

### 检查边界

- **编译消费方**。生产 IPC 客户端绑定 `HostApiContract`。路径、输入和进度必须一起匹配，不能由调用方声明任意返回类型。SDK 正反例覆盖不存在的操作和参数错配。运行 [VCS 模块边界测试](../../../../plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts) 与 [GitHub 模块边界测试](../../../../plugins/github/src/server/__tests__/moduleBoundaries.test.ts)，先确认 TypeScript 能独立编译各自的服务端和 UI，再验证禁止 `@cherrystudio/plugin-sdk/host` 与其他非法导入。
- **审查依赖**。`api/` 只依赖纯 ES 能力。`plugin-contract/contract-owner` 检查跨包导入（含插件中禁止导入 `@cherrystudio/plugin-sdk/host`）、提供者标识和部分复制的协议字段。`plugin-contract/client-owner` 检查重复的客户端、契约、`plugin-sdk/src/ui` 禁止导出宿主装配符号，以及已退役的兼容逃生出口（`useHostActions`、`PluginHostActions`、`sendAgentPrompt`、`PluginHostBridge`、`PluginSessionHost`、`useRegisterPluginSender`）。`plugin-contract/host-boundary` 限制原始传输调用和业务依赖。静态检查不能判断两个不同名称是否代表同一业务概念。
- **验证行为**。用同一组输入核对服务端和窗口端的结果。让两个窗口跨越一次插件重启，验证新客户端可用、旧引用失效、进度只到达发起窗口。再验证校验中取消、执行中取消和已受理回合的不同结果。

## Alternatives considered

只暴露抽屉会限制页面布局。直接传递宿主服务会泄露内部状态和 IPC。每个观察者各启一个运行时会重复执行任务。两种宿主组件已能显示流式结果。等自绘消息列表确实需要时再定义公开订阅、重连与取消语义。

## Acceptance criteria

- AC1 — 客户端无需挂载聊天即可随回合提交页面上下文，下一回合不会自动继承该上下文 (verification: 客户端定向测试, owner: Agent)
- AC2 — PR 页面复用会话与工作区契约并保留自己的流程 (verification: 插件与渲染进程测试, owner: renderer)
- AC3 — 禁止的导入和重复宿主契约无法通过检查，插件自有扩展可通过 (verification: lint 用例, owner: tooling)
- AC4 — 托管仓库和工作树位置不变，自定义变更面板复用宿主差异渲染 (verification: 路径与面板测试, owner: plugins)
- AC5 — 第二个页面可以复用客户端，客户端契约可在无 React 的类型测试中导入，无需为页面增加专用宿主方法 (verification: 包导出与消费者用例, owner: SDK)
- AC6 — 停用 GitHub 后会话、工作区与 Diff 仍可用，停用 Git 后其他环境供应器与 Diff 数据源仍可注册 (verification: 停用与替代实现用例, owner: plugins)

## Risks

切换资源时可能把旧上下文带入新回合。清除数据必须保留用户检出目录。渲染进程内客户端无法授权第三方进程。
