# Agent Note: Host Diff 渲染底座、DiffSourceProvider 契约与 Turn 级审阅

Status: proposed

[English](2026-12-15-host-diff-surface.md) | 中文

## Problem

Cherry Studio 目前在内联工具卡片中通过 `@pierre/diffs` 渲染 diff（[AgentFileDiffRenderer.tsx](../../../../src/renderer/components/chat/messages/tools/agent/AgentFileDiffRenderer.tsx)），而 [FileEditor.tsx](../../../../src/renderer/components/FileEditor.tsx) 另行维护独立的 Pierre Worker 池与主题同步。与此同时，[Git 与 GitHub 插件](../feature/2026-12-03-git-github-plugins.md)原计划让各个领域插件（`plugins/vcs-git`、`plugins/github`）各自注册一整块右侧边栏（`agentRightPanelSlot`）并自行打包 `@pierre/diffs`。

把 diff 渲染器与右侧审阅面板外壳留在领域插件里会造成四个具体问题：

- **重复重底座与体验割裂**：每个插件都会各自携带 `@pierre/diffs` 依赖、高亮 Worker 生命周期与暗色主题同步逻辑，无法统一复用宿主代码风格偏好、快捷键、行级评论回写输入框与 AST Worker 池。
- **非 VCS 会话缺少回合与全局审阅能力**：当会话运行在普通文件夹工作区或停用 VCS 插件时，用户既没有统一的 `Changes` 右侧面板，也缺少消息末尾的回合变更摘要去审阅本回合或整段会话通过工具修改的全部文件。
- **阻塞回合结束体验**：把消息末尾 diff 摘要绑定到同步的 Git 检查点捕获，会在大型仓库中拖慢每轮对话的结束状态结算；而基于工具调用的内存态聚合同步完成、零外部阻塞，后续再由异步 VCS 快照静默增强。
- **跨数据源界面重复造轮子**：本地工作区改动、回合快照与远端 Pull Request diff 共用完全一致的作用域切换、单子目录压缩文件树、按需懒加载 diff 与行级评审交互。

本说明在 diff 渲染、右侧 diff 审阅面板容器以及 `agentDiffSourcePoint` 归属上对 [Git 与 GitHub 插件](../feature/2026-12-03-git-github-plugins.md)作出部分替代，并承接 [Pierre 代码表面](2026-10-24-pierre-code-surfaces.md)与 [模块边界与统一插件系统](2026-12-02-plugin-module-boundaries.md)。后端 `VcsProvider`/`CodeHostingProvider` 契约、worktree 供给、后台异步快照以及写操作/PR 工作流仍归属 [Git 与 GitHub 插件](../feature/2026-12-03-git-github-plugins.md)。

## Proposal

### 1. 清晰的宿主与插件边界划分

| 职责 | 归属 | 实现机制 |
| --- | --- | --- |
| 单一 `@pierre/diffs` 适配层（`StyledDiffView`）与引用计数 `PierreWorkerPoolProvider` | **宿主**（`src/renderer/components/diff/`） | 消费 `useCodeStyle()` 与 `CHERRY_CODE_THEME`；Oxlint 禁止 `plugins/*` 与 `src/renderer/` 内其他模块直接导入 `@pierre/diffs`。 |
| 宿主右侧面板容器 `DiffReviewPanel`（`CHANGES_PANE_ID = 'changes'`） | **宿主**（[AgentRightPane.tsx](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx)） | 合并内置会话作用域与来自 `agentDiffSourcePoint` 的插件作用域，管理压缩文件树、按文件懒加载 diff、分栏/统一与自动换行切换，以及输入框行级评论回写。 |
| 非 VCS 回合与工具调用 diff 聚合 | **宿主**（`src/renderer/pages/agents/diff/`） | 沿着 [agentTimeline.ts](../../../../src/renderer/pages/agents/messages/agentTimeline.ts) 的轮次边界纯内存聚合 `edit` / `multi_edit` / `write` 工具调用，回合结算零文件系统或外部 CLI I/O；在 `DiffReviewPanel` 检视单个文件时，可选的按需 `loadFileContents` 会从记录的编辑序列严格逆推完整文件内容（发生分歧或歧义时返回 `null`），以支持全文展开和精确的文件行号坐标。 |
| 领域 diff 作用域与外部 VCS/托管平台操作 | **插件**（`plugins/*`） | 通过 `@cherrystudio/plugin-sdk/ui/agent` 中的 `agentDiffSourcePoint` 注册数据源（`listScopes`、`listFiles`、`loadFileDiff`、可选 `loadFileContents`、`subscribe`，以及包裹 `ErrorBoundary` 的 `headerActions`/`fileActions`）。 |

### 2. 领域中立的协议与 SDK 契约

1. 新增零运行时、纯类型的 `packages/protocol/src/ui/diff.ts`（`@cherrystudio/protocol/ui/diff`），导出 `DiffFileChangeKind`、领域中立的 `DiffScopeKind`（`'turn' | 'tool-call' | 'workspace' | 'comparison' | 'snapshot' | 'external'`，零 VCS/托管词汇）、`DiffScopeGroup`、`DiffScopeDescriptor`、`DiffFileSummary`、`DiffFileHunk`（来源已知时附带可选的 1-based `oldStartLine` 和 `newStartLine`，如 unified diff 的 `@@` 头或整文件 `write`）、判别联合 `DiffFileContent`（`'patch' | 'hunks'`）、`DiffFileFullContents` 以及 `DiffReviewTarget`（`'scope' | 'turn' | 'tool-call'`）。协议文件严格不出现 VCS 或代码托管专属词汇，确保边界防泄漏测试通过。
2. 扩展 [plugin-sdk 智能体 UI](../../../../packages/plugin-sdk/src/ui/agent/index.ts)（`@cherrystudio/plugin-sdk/ui/agent`），导出 `agentDiffSourcePoint`（`AgentDiffSourceContribution`、`AgentDiffSourceContext`、`AgentDiffHeaderActionProps`、`AgentDiffFileActionProps`），并在 `AgentSessionActions` 中新增 `openDiffReview(target?: DiffReviewTarget)`。

### 3. 统一 Pierre 渲染底座与 Lint 边界约束

1. 抽离 `PierreWorkerPoolProvider`（`src/renderer/components/diff/PierreWorkerPoolProvider.tsx`），持有复用的 Web Worker 池（`@renderer/workers/fileEditor.worker.ts`）与实时主题同步，并将 [FileEditor.tsx](../../../../src/renderer/components/FileEditor.tsx) 迁移至该 Provider。
2. 新增 `StyledDiffView`（`src/renderer/components/diff/StyledDiffView.tsx`），统一支持 unified `'patch'`、完整文件 `'contents'`、原始 `DiffFileHunk[]`（`'hunks'`）或 `FileDiffMetadata`（`'file-diff'`），支持按需 `expandUnchanged` / `loadDiffFiles` 上下文展开与内联 `FileCommentBox` 行级评论。当真实文件坐标可证时（`'patch'`、`'contents'`、`'file-diff'`，或携带有效 `oldStartLine`/`newStartLine` 的 `'hunks'`），`StyledDiffView` 保留真实的 1-based 文件行号并派发 `{ coordinateSpace: 'file', side, startLine, endLine, lines, comment }`；对于缺少偏移量的片段 hunk，则隐藏相对行号并派发 `{ coordinateSpace: 'excerpt', side, lines, comment }`，避免把片段行号误标成文件第 1 行。
3. 将 [AgentFileDiffRenderer.tsx](../../../../src/renderer/components/chat/messages/tools/agent/AgentFileDiffRenderer.tsx) 重构为底层调用 `StyledDiffView`，同时保留 `AgentFileDiffView.tsx` 外层的 `lazy()` 动态加载边界。
4. 更新 [import-boundaries.mjs](../../../../scripts/lint/import-boundaries.mjs)，禁止 `plugins/**/*` 以及白名单适配器之外的渲染层模块直接导入 `@pierre/diffs`。

### 4. 内置回合/工具作用域、消息末尾摘要与宿主 `Changes` 面板

1. 纯模型 `agentTurnDiffModel.ts` 严格从已完成或进行中（非拒绝/失败）的文件编辑工具调用派生回合级与工具级 diff，聚合阶段不触碰磁盘或外部工具；在 harness 载荷提供行号时保留 1-based `oldStartLine`/`newStartLine` 偏移（unified diff `@@` 头或全文件 `write`，无偏移的 `Edit`/`MultiEdit` 片段不伪造坐标），并通过 `createBuiltInSessionDiffSource(...)` 实现与插件一致的 `AgentDiffSourceContribution` 契约。在 `DiffReviewPanel` 检视单文件时，可选的按需 `loadFileContents` 可从工作区文件严格逆推编辑前后全文（歧义或分歧时返回 `null`）。
2. `AgentChat` 中每个已完成助手轮次边界渲染紧凑、非阻塞的消息末尾变更摘要条（`AgentTurnDiffBar`），展示改动文件数、`+added -deleted` 行数、可折叠文件列表以及一键直达 `openDiffReview({ kind: 'turn', turnId })` 的 **Review** 按钮；内联文件编辑工具提供定位到 `{ kind: 'tool-call', toolCallId, filePath }` 的“在 Diff 面板中打开”入口。
3. `LazyDiffReviewPanel` 在 `AgentRightPane`（`'changes'`）中按需懒加载 `DiffReviewPanel`。当停用所有外部 diff 插件时，宿主内联工具 diff、消息末尾回合摘要与 `Changes` 面板均保持完整可用；当插件注册 `agentDiffSourcePoint` 时，其作用域与隔离容错的 `headerActions` / `fileActions` 自动融入同一审阅面板。评论经由 `AgentRightPane`（`selectionReferenceToken.ts`）回写输入框：`'file'` 坐标生成 `LineCommentReference`（`path:line`），而 `'excerpt'` 生成携带文件路径、围栏代码片段与评论正文的 `ExcerptCommentReference`，绝不附带伪造的 `:line` 或 `L1`。

### 选择渲染和数据的所有者

与[智能体客户端](2026-12-17-agent-plugin-client.md)一样，先决定谁控制页面，再决定谁提供数据。

| 页面意图 | Agent | Diff |
|---|---|---|
| 使用完整宿主体验 | 挂载 `AgentChatSlot` | 打开宿主 `DiffReviewPanel` |
| 保留自己的布局 | 为已有会话挂载 `AgentConversation` | 在插件工具栏下挂载 `PluginDiffView` |
| 自行组织数据 | 用 `api.agent.turns` 提交或取消任务 | 依赖公开差异数据组织文件列表和统计 |
| 向宿主贡献能力 | 注册会话 Slot 或回合 Hook | 向 `agentDiffSourcePoint` 注册数据源 |

例如 Git 可以控制目标分支、暂存、提交和回合筛选。文件内容交给宿主渲染，复用主题、选区、标注和工作线程。停用插件时撤销它的贡献，宿主仍能显示工具调用产生的差异。

## Alternatives considered

- **继续把 `@pierre/diffs` 与 `GitDiffPanel` 留在 `plugins/vcs-git` 和 `plugins/github`**：不采用，会导致跨包重复打入重型 diff Worker 与主题监听、工作区改动与 PR diff 体验不一致，且非 Git 工作区缺少右侧与回合级 diff 能力。
- **仅靠同步 Git 检查点驱动消息末尾 Turn Diff 卡片**：不采用，同步全仓索引会在大仓中拖慢回合结束结算，且普通非 Git 目录完全不可用；采用“宿主纯内存即时聚合 + 后续 VCS 后台异步增强”可彻底避免阻塞主交互链路。
- **在 `@cherrystudio/protocol/ui/diff` 中直接放入 VCS/Forge 专用作用域名称**：不采用，协议包必须维持严格领域中立，避免具体插件领域词汇泄漏到宿主核心与 SDK 边界。

## Acceptance criteria

- AC1 — Single host Pierre diff foundation (PierreWorkerPoolProvider and StyledDiffView) backs FileEditor, AgentFileDiffRenderer, and the host DiffReviewPanel using shared code theme/style preferences, while Oxlint rejects direct @pierre/diffs imports in plugins/* and unauthorized renderer modules. (verification: unit, lint)
- AC2 — Type-only @cherrystudio/protocol/ui/diff and @cherrystudio/plugin-sdk/ui/agent (agentDiffSourcePoint and openDiffReview) expose domain-neutral diff source contracts (including domain-neutral DiffScopeKind and optional 1-based oldStartLine/newStartLine on DiffFileHunk) with zero runtime protocol imports and zero VCS/forge token leaks across package boundary tests. (verification: unit)
- AC3 — Turn and tool-call diff summary aggregation derives file summaries, line counts, and hunks in memory from canonical edit/multi_edit/write and legacy Edit/MultiEdit/Write tool calls with zero filesystem or external CLI I/O (preserving 1-based oldStartLine/newStartLine when supplied by unified-diff @@ headers or full-file write), while optional on-demand loadFileContents may reconstruct full file contents strictly during individual file inspection with safe null fallback on ambiguity or divergence. (verification: unit)
- AC4 — Host DiffReviewPanel mounts as a built-in AgentRightPane capability ('changes'), merges built-in turn/tool-call scopes with plugin-contributed diff sources, supports scope switching, compacted file tree navigation, lazy per-file diff loading, split/unified and line-wrap controls, full-file context expansion when available, and coordinate-provenance composer comments (emitting path:line only when file coordinates are proven, and excerpt-based references without fabricated line numbers when offsets are unknown, verified end-to-end through the real composer serializer so an edit snippet from line 120 cannot emit :1 or L1). (verification: renderer)
- AC5 — Inline file-edit tool cards and completed run-boundary turn diff summaries open directly into the host DiffReviewPanel scoped to that tool call or turn, working in non-Git workspaces without delaying turn settlement. (verification: renderer)
- AC6 — Heavy @pierre/diffs rendering stays behind dynamic lazy() boundaries in both inline message tools and the right-panel diff view, preserving toolRenderBoundary.test.ts. (verification: unit)
- AC7 — Disabling all diff source plugins leaves host inline tool diffs, turn summaries, and the right-panel diff review fully functional with zero errors; registering a mock DiffSourceProvider dynamically surfaces its scopes, diffs, and error-isolated header/file actions in the host panel. (verification: renderer)
- AC8 — Scoped docs, lint, typecheck, i18n, and unit/renderer tests for the host diff foundation pass cleanly. (verification: docs gate, unit, renderer)
- AC9 — Git 和 GitHub 可以通过 `agentDiffSourcePoint` 贡献数据，或在自定义面板中组合 `PluginDiffView`，均无需直接导入 `@pierre/diffs` (verification: unit, renderer)

## Risks

- **嵌套或多实例 Pierre Worker 池**：若 `FileEditor` 与 `DiffReviewPanel` 同屏挂载，可能重复创建 Worker；`PierreWorkerPoolProvider` 必须检测已存在的祖先池（`useWorkerPool()`）或在渲染窗口内共享单引用计数池。
- **内存统计与真实 VCS diff 的覆盖差异**：纯内存聚合基于显式 `edit` / `multi_edit` / `write` 工具调用，无法感知任意 shell 命令对磁盘的修改；后续 `plugins/vcs-git` 接入时需通过后台异步仓库快照补齐权威 VCS 作用域，且仍不阻塞消息结束。
- **Oxlint flat-config 规则覆盖优先级**：在 `import-boundaries.mjs` 新增针对 `src/renderer/**/*.{ts,tsx}` 的 `no-restricted-imports` 覆盖项会静默顶掉同路径先前的 `no-restricted-imports` 规则，必须将该禁令合并到既有的渲染层限制规则数组中。
