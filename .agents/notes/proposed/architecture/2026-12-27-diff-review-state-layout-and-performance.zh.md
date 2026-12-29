# Agent Note: Diff 评审状态持久化、布局对齐、过滤、已审阅标记与性能优化

Status: proposed

[English](2026-12-27-diff-review-state-layout-and-performance.md) | 中文

## 问题

[宿主 Diff 表面](../../implemented/architecture/2026-12-15-host-diff-surface.md)将 Diff 渲染和右侧评审面板统一到 `DiffReviewPanel`，并确立了插件契约 `agentDiffSourcePoint`。但在大型仓库和多轮智能体会话的实际使用中，暴露出六个系统性的体验、数据模型与性能缺陷，无法靠零散的 UI 修补根治：

1. **初始化竞态导致默认范围落错**：打开变更面板时经常锁定到内置 `session:all` 范围（其中混入智能体工具写入且被 `.gitignore` 忽略的临时脚本，如 `.context/cherry-electron-dev/*`），而非优先级更高的 Git 工作区/分支对比范围。
2. **评审状态完全不持久化**：所选范围、搜索关键词、Diff 样式（`unified` / `split`）、自动换行、文件树显隐和过滤选项全部存在组件临时 `useState` 中，每次切换会话、关闭重开面板或重启应用都会重置。
3. **分支对比栏出现重复且歧义的控件**：处于分支对比模式时，左侧范围选择器（`对比 main ⌄`）与右侧 VCS 头部操作（`对比 ⎇ main ⌄`）显示几乎相同的文案，但背后是两套完全不同的菜单。
4. **布局与设置未和文件页面对齐**：与 `ArtifactPane` 相比，`DiffReviewPanel` 使用了不同的文件树切换图标（`PanelLeft` 而非 `List`），不支持将文件树放到右侧，左侧树宽写死 `w-64` 且不可拖拽持久化，缺少 `MoreHorizontal` 设置菜单（以及工作台 `renderHeaderMenu` 集成），且将不持久化的换行/布局按钮散落在顶栏。
5. **缺少评审工作流控制**：用户无法隐藏测试文件、生成/锁文件、会话范围中被 `.gitignore` 忽略的文件或已审阅文件；搜索目前只过滤文件树而不过滤右侧 Diff 区域；用户也无法按文件 section 标记已审阅并在内容变更时自动失效。
6. **严重的延迟与内存扩展瓶颈**：打开面板时会串行执行 3 轮 VCS RPC（含 50 条提交日志查询）；滚动浏览文件时每个文件都会各自触发全仓库未过滤的 `git diff --name-status` 与 `git status` 子进程，且无并发上限、插件 Diff 不进前端缓存；已激活的 Pierre ShadowDOM 区块常驻内存永不卸载。

本规范在[宿主 Diff 表面](../../implemented/architecture/2026-12-15-host-diff-surface.md)的基础上，为 `DiffReviewPanel`、`agentTurnDiffModel` 和 `plugins/vcs` 补齐领域模型、存储归属、协议扩展、不变量与性能边界。

## 现状与证据

基于 `main`（`893bf6295b39`）在 `src/renderer/components/diff/`、`src/renderer/components/chat/panes/`、`src/renderer/pages/agents/diff/` 与 `plugins/vcs/` 的当前实现：

| 领域 | 当前基线 | 观察到的缺陷 |
| --- | --- | --- |
| 范围收敛 | [`DiffReviewPanel.tsx`](../../../../src/renderer/components/diff/DiffReviewPanel.tsx) 写死 `SCOPE_INITIAL_SETTLE_GRACE_MS = 150`。[`vcsDiffSource.ts`](../../../../src/renderer/components/plugins/versionControl/vcsDiffSource.ts)（`order: 10`）串行执行 3 轮 RPC（`status` → `Promise.all([resolveTargetBranch, getCurrentBranch, turns])` → `commits(limit: 50)`），而内置 `host.session-turns`（`order: 100`）同步返回。 | 只要 VCS `listScopes` 超过 150ms，`graceTimer` 就会先发布 `session:all` 并锁定 `selectedScope`；随后 VCS 返回时 `flatScopes.find((item) => item.key === current?.key)` 会继续保留 `session:all`。 |
| 状态持久化 | `SessionDiffReviewPanel` 以 `[sessionId, workspaceId, workspacePath]` 为 key，并将 `selectedScope`、`searchQuery`、`showTree`、`diffStyle`、`overflow` 存在组件 `useState` 中。 | 每次切换会话、关闭重开面板或重启都会清空范围、过滤条件、布局与视图选项。 |
| 对比顶栏 | [`vcsDiffSource.ts`](../../../../src/renderer/components/plugins/versionControl/vcsDiffSource.ts) 将对比范围 `label` 设为 `${t('changes.compare_prefix')} ${displayRef}`，[`VcsDiffHeaderActions.tsx`](../../../../src/renderer/components/plugins/versionControl/VcsDiffHeaderActions.tsx) 又在右侧渲染 `${t('changes.compare_prefix')}` + `GitRefPicker`。 | 两个独立控件同时显示 `对比 main ⌄`，无法直观区分哪个切范围模式、哪个切对比基准分支。 |
| 文件页面对齐 | [`ArtifactPane.tsx`](../../../../src/renderer/components/chat/panes/ArtifactPane.tsx) 与 [`ArtifactPaneSettingsMenu.tsx`](../../../../src/renderer/components/chat/panes/ArtifactPaneSettingsMenu.tsx) 使用 `List` 图标、`SPLIT_MIN_WIDTH_PX = 672`、`ResizablePanelGroup`（`ui.agent.file_pane.tree_width`）、`ui.agent.file_pane.unpinned_tree_workspaces`、`feature.agent.file_pane.tree_position`（`left` / `right`）、`feature.agent.file_pane.word_wrap` 及工作台 `renderHeaderMenu`。 | `DiffReviewPanel` 使用 `PanelLeft`、`540px` 断点、固定 `w-64` 仅左侧文件树、内联不持久化的 `WrapText`，且缺少设置菜单与工作台头部菜单集成。 |
| 过滤与忽略文件 | [`DiffFileTree.tsx`](../../../../src/renderer/components/diff/DiffFileTree.tsx) 仅在内部调用 `filterDiffFiles(files, searchQuery)`；[`DiffReviewPanel.tsx`](../../../../src/renderer/components/diff/DiffReviewPanel.tsx) 直接把原始 `files` 映射为 `<DiffFileSection>`。[`agentTurnDiffModel.ts`](../../../../src/renderer/pages/agents/diff/agentTurnDiffModel.ts) 投影全部 `Write`/`Edit`/`MultiEdit` 工具调用且不做忽略检查。 | 搜索时文件树与 Diff 正文不一致；被 `.gitignore` 忽略的临时文件混入会话 Diff；缺少隐藏测试、生成文件、忽略文件与已审阅文件的开关。 |
| 已审阅跟踪 | 不存在已审阅状态或内容敏感摘要。[`vcsDiffSource.ts`](../../../../src/renderer/components/plugins/versionControl/vcsDiffSource.ts) 仅用 `${kind}:${previousPath}:${additions}:${deletions}:${binary}` 生成 `fingerprint`。 | 用户无法记录按区块的审阅进度；基于行数的指纹无法检测增删行数相同的修改。 |
| 单文件 Diff 拉取与缓存 | [`diff.ts`](../../../../plugins/vcs/src/server/diff.ts) 的 `readFileDiff` 对每个文件请求都重跑 `resolveRevision`（`git merge-base`）、未过滤的全仓库 `git diff --find-renames --name-status -z` 和 `readUntrackedPaths`（`git status --porcelain=v1`）。[`DiffReviewPanel.tsx`](../../../../src/renderer/components/diff/DiffReviewPanel.tsx) 只要 `owner.pluginId` 存在就跳过 `DiffFileCache`。 | 滚动 50 个文件会触发 150+ 个无限流 git 子进程，且渲染端完全不复用缓存。 |
| 渲染 DOM 与滚动联动 | [`DiffFileSection.tsx`](../../../../src/renderer/components/diff/DiffFileSection.tsx) 将 `activated` 单向锁存（`false → true`），离屏后永不卸载 `<StyledDiffView>`。`content-visibility: auto` 因 Chromium ShadowDOM 崩溃已在 `#30286` 移除。`syncSelectionToScroll` 滚动时循环对各 section 调用 `getBoundingClientRect()`。 | 大型 Diff 会持续累积数十棵活跃的 Pierre ShadowDOM 树并造成滚动卡顿。 |

## 限界上下文与领域模型

Diff 评审跨越四个正交状态平面，彼此不得混用：

1. **范围目录与收敛**：可用范围分为**主范围**（分支对比、工作区、已暂存/未暂存、会话聚合——轻量、打开时立即需要）与**历史范围**（提交列表、历史轮次快照——延迟到展开菜单或定向跳转时按需加载）。
2. **全局视图与过滤偏好**：跨工作区与会话生效的持久用户习惯（`diff_style`、`word_wrap`、`tree_position`、`hide_tests`、`hide_ignored`、`hide_generated`、`hide_reviewed`、`auto_collapse_reviewed`）。
3. **工作区布局几何**：同一桌面实例中跨会话共享的可再生 UI 几何状态（`tree_width`、`unpinned_tree_workspaces` 与全局回退 `last_scope_preference`）。
4. **会话评审连续性**：按会话/工作区隔离的工作态（`selectedScope`、`searchQuery` 以及按范围存储的 `reviewedByScope` 映射，将每个 `filePath` 绑定到内容敏感的 `contentDigest` 与 `reviewedAt` 时间戳）。

### 核心领域实体与存储模式

遵循[数据系统参考](../../../../docs/dev/references/data/README.md)：

| 状态平面 | 存储层级 | Schema 键与结构 | 生命周期与边界 |
| --- | --- | --- | --- |
| 用户视图与过滤设置 | `PreferenceService`（SQLite，跨窗口同步） | `feature.agent.diff_pane.diff_style`: `'unified' \| 'split'`（默认 `'unified'`）；`feature.agent.diff_pane.word_wrap`: `boolean`（默认 `true`）；`feature.agent.diff_pane.tree_position`: `'left' \| 'right'`（默认 `'left'`）；`feature.agent.diff_pane.hide_tests`: `boolean`（默认 `false`）；`feature.agent.diff_pane.hide_ignored`: `boolean`（默认 `true`）；`feature.agent.diff_pane.hide_generated`: `boolean`（默认 `false`）；`feature.agent.diff_pane.hide_reviewed`: `boolean`（默认 `false`）；`feature.agent.diff_pane.auto_collapse_reviewed`: `boolean`（默认 `true`） | 持久保存直到修改；通过 `pnpm data:generate` 校验生成。 |
| 面板布局与默认回退范围 | 渲染进程 Persist Cache（`CacheService` persist 层） | `ui.agent.diff_pane.tree_width`: `number`（默认 `256`，钳制于 `180..480`）；`ui.agent.diff_pane.unpinned_tree_workspaces`: `string[]`（默认 `[]`）；`ui.agent.diff_pane.last_scope_preference`: `{ sourceId: string; scopeKind: DiffScopeKind } \| null`（默认 `null`） | 跨重启保留；与 `ui.agent.file_pane.*` 对称的可再生 UI 状态。 |
| 会话评审状态与已审阅区块 | 渲染进程 Persist Cache（`CacheService` persist 层） | `ui.agent.diff_pane.session_review_state`：有界 LRU 映射 `Record<string, DiffSessionReviewRecord>`，以 `sessionId \|\| workspacePath` 为键 | 上限 64 个会话、每会话 16 个范围、每范围 500 个已审阅文件；按 `updatedAt` / `reviewedAt` 确定性淘汰最旧记录。 |
| 运行时 Diff 与解析 AST 缓存 | 进程内有界 LRU（`DiffFileCache` + `WeakMap`） | 以 `${ownerKey}\0${file.path}` 为键，以 `contentDigest`（或内置源的时间线对象身份）为版本 | 进程生命周期内有效；每面板实例 4 MiB / 32 条预算，卸载或显式刷新时清空。 |

```ts
export interface DiffReviewedFileEntry {
  readonly contentDigest: string
  readonly reviewedAt: number
}

export interface DiffSessionReviewRecord {
  readonly updatedAt: number
  readonly selectedScope?: {
    readonly sourceId: string
    readonly scopeId: string
    readonly scopeKind: DiffScopeKind
  }
  readonly searchQuery?: string
  readonly reviewedByScope?: Readonly<Record<string, Readonly<Record<string, DiffReviewedFileEntry>>>>
}
```

### 协议与 SDK 契约扩展

对 `@cherrystudio/protocol/ui/diff` 和 `@cherrystudio/plugin-sdk/ui/agent` 的全部新增字段严格保持领域中立（零 VCS 或代码托管平台术语）：

- **`DiffScopeDescriptor.triggerLabel?: string`**：显示在左侧范围选择器触发器中的简短模式标签（如 `对比分支`），而 `label` 在下拉菜单内保留完整说明（如 `对比分支 · main`）。
- **`DiffFileSummary.contentDigest?: string`**：内容敏感的版本摘要，只要文件 Diff 内容改变就会变化，绝不能仅由增删行数组成。
- **`AgentDiffSourceContribution.listHistoryScopes?(ctx)`**：面向历史快照与历史轮次的可选延迟加载器，仅在打开范围菜单或定向查询历史范围时触发。
- **`AgentDiffSourceContribution.scopeAdornment?: ComponentType<AgentDiffHeaderActionProps>`**：紧邻左侧范围选择器渲染的可选内联参数控件（例如不重复 `对比` 前缀的 VCS 基准引用选择器 `[⎇ main ⌄]`），与右侧 `headerActions` 清晰分离。
- **`AgentDiffSourceContribution.classifyIgnoredPaths?(ctx, paths)`**：可选批量忽略分类器，返回被工作区忽略规则排除的路径子集。

## 归属与边界

| 关注点 | 归属方 | 边界 |
| --- | --- | --- |
| 偏好键、持久化缓存 Schema 与 LRU 淘汰逻辑 | **宿主数据与 Diff 模型**（`src/shared/data/`、`src/renderer/components/diff/diffReviewStorage.ts`） | 所有键遵循 `INV-DATA-03`；存储辅助函数保持纯函数与 Schema 校验，不依赖 React 渲染。 |
| 确定性范围收敛、过滤管线、已审阅状态机、分栏布局、设置菜单、拉取调度与区块脱水 | **宿主 Diff 表面**（`src/renderer/components/diff/`） | 拥有 `DiffReviewPanel`、`DiffFileTree`、`DiffFileSection`、`DiffPaneSettingsMenu` 与 `StyledDiffView`；像 `ArtifactPane` 一样通过 `renderHeaderMenu` / `AgentResourceHeaderControls` 接入 `AgentRightPane`。 |
| 非 VCS 会话的工作区忽略回退 | **宿主主进程文件服务**（`src/main/services/file/tree/gitignore.ts`，经既有或窄范围 IPC） | 仅在没有插件提供 `classifyIgnoredPaths` 时回退使用；绝不引入 VCS 插件内部实现。 |
| 内置会话/轮次 Diff 聚合与确定性 hunk 摘要 | **宿主智能体 Diff 模型**（`src/renderer/pages/agents/diff/agentTurnDiffModel.ts`） | 基于规范编辑步骤在内存中计算内容敏感 `contentDigest`，轮次结算期间零磁盘/CLI I/O。 |
| 快速 VCS 主范围、延迟历史范围、批量忽略检测、内容敏感 git 摘要、路径级 `readFileDiff` 与 `scopeAdornment` | **VCS 插件**（`plugins/vcs/`） | 实现并行主 RPC `listScopes`、`listHistoryScopes`（提交 + 轮次快照）、`classifyIgnoredPaths`（`git check-ignore --stdin -z`）、无重复前缀的 `scopeAdornment` 及带上下文/提示的 `readFileDiff`，不触碰 `@pierre/diffs`。 |

## 不变量

本规范保持[数据系统参考](../../../../docs/dev/references/data/README.md)中的 `INV-DATA-01` 至 `INV-DATA-06`，并确立以下 Diff 评审不变量：

- **`INV-DIFF-01`（确定性无竞态范围收敛）**：初始范围选择严格按优先级收敛：（1）未消费的显式 `DiffReviewTarget`，（2）会话持久化的 `selectedScope`（若仍存在于已解析范围中），（3）全局 `last_scope_preference` 匹配的 `(sourceId, scopeKind)`，（4）按 `order` 升序的首个非历史主范围。当更高优先级或已记忆来源仍在加载时，较早返回的低优先级来源绝不能永久锁定初始选择，除非用户已主动交互（`userInteracted === true`）或待决来源超时/失败。
- **`INV-DIFF-02`（单一规范过滤文件列表）**：`DiffFileTree`、可滚动 `DiffFileSection` 列表、滚动联动高亮与已审阅计数必须消费同一纯过滤管线（`query`、`hideTests`、`hideIgnored`、`hideGenerated`、`hideReviewed`）产出的唯一 `visibleFiles` 数组。当 `files.length > 0 && visibleFiles.length === 0` 时，面板必须展示带有一键重置按钮的「已被过滤隐藏」空状态，而非「无变更」空状态。
- **`INV-DIFF-03`（单一无歧义对比顶栏）**：对比范围必须在范围选择器中仅显示一次模式标签（`triggerLabel`），并在相邻 `scopeAdornment` 中仅显示一次可编辑参数。插件不得在 `scopeAdornment` 内重复范围模式前缀，也不得在 `headerActions` 中重复范围选择器。
- **`INV-DIFF-04`（与文件页面布局和控件对齐）**：`DiffReviewPanel` 必须对齐 `ArtifactPane` 的文件树切换图标（`List`）、宽屏下跟随 `treePosition`（`left` / `right`）的按钮位置、`SPLIT_MIN_WIDTH_PX = 672` 断点、带持久化宽度与按工作区取消固定状态的 `ResizablePanelGroup`（`180px..480px`、`preserve-pixel-size`）以及 `MoreHorizontal` 设置菜单（含工作台 `renderHeaderMenu` 集成）。
- **`INV-DIFF-05`（内容敏感的已审阅失效）**：仅当持久化的 `DiffReviewedFileEntry.contentDigest` 与文件当前 `contentDigest` 严格相等时，文件 section 才处于 `reviewed` 状态。任何内容修改——即便 `+additions` 与 `-deletions` 行数不变——都必须产出不同的 `contentDigest`，自动清除已审阅标记，并在此前自动折叠的情况下重新展开该区块。
- **`INV-DIFF-06`（禁止单文件全仓库 git 扫描且全源统一缓存）**：当摘要元数据/修订上下文可用时，`plugins/vcs` 的 `readFileDiff` 不得对每个单文件 Diff 请求运行未过滤的全仓库 `git diff --name-status` 或 `git status`。宿主必须在 `DiffFileCache` 中以 `(ownerKey, file.path)` 为键、`contentDigest` 为版本缓存内置和插件两类 Diff，并限制并发 `loadFileDiff` 请求数（每面板在途 ≤ 4）。
- **`INV-DIFF-07`（无 `content-visibility` 的有界活跃 Pierre DOM）**：折叠和已审阅区块必须立即卸载 `<StyledDiffView>`。超出视口预渲染窗口的离屏区块必须脱水为保留高度的占位节点（严禁使用 CSS `content-visibility: auto`，保留 `#30286` 的防崩溃保证），同时将正在编辑评论草稿的区块固定免于脱水。滚动联动不得每帧遍历全量区块调用 `getBoundingClientRect()`。
- **`INV-DIFF-08`（有界存储与损坏恢复）**：持久化的会话评审状态必须在每次写入时强制执行确定性 LRU 上限，并在遇到畸形记录时平滑丢弃回退而不阻断面板渲染。

## 生命周期、故障与恢复

| 阶段 | 提交点与正常行为 | 故障 / 边界情形 | 恢复行为 |
| --- | --- | --- | --- |
| 面板打开与范围收敛 | 并行触发所有来源的 `listScopes`（`vcsDiffSource` 在一轮并行中完成 `status`、`resolveTargetBranch` 与 `getCurrentBranch`；历史范围延迟）。 | VCS 来源较慢（超过宽限期）或失败（`GIT_NOT_REPO`）。 | 当 VCS 仍待决且 `userInteracted === false` 时，面板短暂等待或先展示临时回退并在 VCS 就绪后平滑切换；遇 `GIT_NOT_REPO` 或错误时干净回退至 `host.session-turns`。 |
| 历史菜单展开 | 打开范围下拉菜单时在每个刷新周期内仅触发一次 `listHistoryScopes`（缓存至下次刷新或 VCS 事件）。 | 历史 RPC 失败或关闭菜单时被中止。 | 主范围保持可用；历史子菜单展示空态/重试，不影响主面板。 |
| 忽略分类（`hideIgnored`） | 对非 VCS 范围（如 `session:all`），宿主一次性将当前路径列表批量交给 `classifyIgnoredPaths`（VCS `git check-ignore --stdin -z` 或宿主 `.gitignore` 回退）。 | 非 Git 工作区、插件禁用或分类器抛错。 | 返回空忽略集合；文件保持可见，记录警告日志而不抛出异常。 |
| 单文件 Diff 加载 | 调度器按距视口近远优先级派发最多 4 个并发 `loadFileDiff`；结果按 `contentDigest` 写入 `DiffFileCache`。 | `listFiles` 与 `loadFileDiff` 之间文件被删，或加载中途切换范围。 | 在途请求通过 `AbortController` 中止；缺失文件在对应区块展示重试/刷新提示，不清空其他区块。 |
| 已审阅切换与内容变更 | 点击已审阅立即向有界持久化缓存写入 `{ contentDigest, reviewedAt }`，并在开启 `auto_collapse_reviewed` 时折叠区块。 | 智能体继续改文件或工作区发生改动，`listFiles` 返回新的 `contentDigest`。 | 摘要不匹配自动清除 `reviewed` 状态并恢复展开，下次写入时清理陈旧条目；若第三方插件未提供 `contentDigest`，宿主对已拉取 Diff 内容哈希或降级为仅当次会话有效的审阅标记。 |
| 离屏脱水与滚动 | 离开视口预渲染窗口（`±1200px`）时记录最后测量高度并卸载 `<StyledDiffView>`，同时在有界 `WeakMap`/LRU 缓存中保留 `FileDiffMetadata`。 | 用户正在编辑内联 `FileCommentBox`，或从文件树直接点击跳转。 | 含活跃评论草稿的区块免于脱水；点击文件树立即激活目标区块并在布局稳定后滚动定位。 |
| 存储损坏 / 配额超限 | 每次持久化写入校验结构并按 LRU 裁剪（`≤ 64` 会话、`≤ 16` 范围、`≤ 500` 文件）。 | JSON 损坏或 `localStorage` 配额耗尽。 | 畸形记录重置为空默认值；配额异常时丢弃最旧会话桶并降级为当前运行期的内存态。 |

## 可证伪假设与重访条件

- **渲染进程 Persist Cache 足以承载已审阅进度与过滤状态**：假设按区块的已审阅勾选和过滤预设属于单设备工作状态，有界 `localStorage` 持久化（64 个会话最坏约 200–400 KiB）足以满足持久性需求而无需 SQLite 迁移。*重访条件*：若未来需要多设备同步、跨机备份或与 GitHub PR 评审状态持久双向同步，则升级至 `DataApi`（SQLite）。
- **使用独立的 `feature.agent.diff_pane.*` 偏好而非直接共用 `feature.agent.file_pane.*`**：假设用户经常希望文件编辑器开启 `word_wrap: true`，但分栏对比代码时不换行，或分别设置左右文件树位置，同时仍期望两处拥有一致的菜单结构与默认值。*重访条件*：若用户反馈分别切换两个面板的文件树位置过于繁琐，则将 `tree_position` 合并为统一的右侧面板共享偏好。
- **保留高度的预渲染区脱水足以避免全量虚拟滚动列表复杂度**：假设常见智能体代码评审（1–300 个变更文件）中，仅渲染轻量折叠/脱水表头并限制活跃 Pierre ShadowDOM 树 ≤ 16 棵已足够流畅，且可规避展开 hunk 或评论框时虚拟列表动态测高抖动的问题。*重访条件*：若评审常态化超过 500+ 变更文件且仅表头 DOM 就超出帧预算，则引入动态高度虚拟滚动器（`@tanstack/react-virtual`）。
- **内置确定性路径规则覆盖「隐藏测试」与「隐藏生成文件」**：假设主流仓库约定（`__tests__/`、`*.test.*`、`*.spec.*`、`tests/`、`*.stories.*`、锁文件、`*.snap`、`*.min.*`、`*.map`、`dist/`、`generated/`）在首版即可覆盖绝大多数评审需求，无需立刻暴露自定义 glob 语法。*重访条件*：若团队持续遇到误判或漏判，则在偏好中增加用户可配置排除 glob 规则。

## 备选方案

- **仅把 `SCOPE_INITIAL_SETTLE_GRACE_MS` 从 150ms 调大到 1500ms 而不改造 VCS 与收敛规则**：否决，因为大仓库仍可能超过任何固定超时，首屏等待 1.5 秒严重拖慢体感，且超时后锁定临时范围的竞态本质未解决。
- **直接在 `agentTurnDiffModel.ts` 内过滤 `.gitignore` 路径**：否决，因为 `agentTurnDiffModel.ts` 是纯内存渲染模型（见[宿主 Diff 表面](../../implemented/architecture/2026-12-15-host-diff-surface.md) `AC3`），轮次结算期间不得做磁盘或 CLI I/O，且用户有时需要取消勾选「隐藏忽略文件」以查看临时脚本。
- **新增 DataApi SQLite 表存储已审阅状态**：首版否决，因为已审阅进度绑定于临时本地范围（`working`、`target:main`、`session:all`），属于可再生 UI 工作状态，新增迁移与 IPC CRUD 相比有界渲染进程 Persist Cache 复杂度过高。
- **仅用增删行数（`+additions -deletions`）或文件 mtime 判断已审阅失效**：否决，因为将一行替换为另一行会保持 `+1 -1`（静默漏审），而切分支等 git 操作可能改动 mtime 却未改动 blob 内容。
- **在 `DiffFileSection` 上重新启用 CSS `content-visibility: auto`**：否决，提交 `fd08d7ba6382`（`#30286`）已证实 Chromium 将 `content-visibility: auto` 与 Pierre ShadowDOM 组合会导致渲染进程崩溃。
- **把 `VcsDiffHeaderActions` 的基准分支选择器塞进范围下拉子菜单**：否决，评审分支时切换对比基准是高频一键操作；将 `[⎇ main ⌄]` 紧邻 `[对比分支 ⌄]` 放置既保留一键切换，又消除重复的 `对比` 文案。

## 方案

### 1. 确定性范围收敛与延迟历史范围

1. 在 [`packages/plugin-sdk/src/ui/agent/index.ts`](../../../../packages/plugin-sdk/src/ui/agent/index.ts) 的 `AgentDiffSourceContribution` 上增加可选 `listHistoryScopes?(ctx)`。
2. 重构 [`vcsDiffSource.ts`](../../../../src/renderer/components/plugins/versionControl/vcsDiffSource.ts)：
   - `listScopes(ctx)` 在单次 `Promise.all` 中并行执行 `status`、`resolveTargetBranch` 与 `getCurrentBranch`，只返回主范围（`comparison`、`working`、`staged`、`unstaged`）。
   - `listHistoryScopes(ctx)` 在用户展开范围下拉菜单（或直接请求某个历史范围）时延迟加载 `turns` 与 `commits`。
3. 更新 [`DiffReviewPanel.tsx`](../../../../src/renderer/components/diff/DiffReviewPanel.tsx) 的范围收敛逻辑：
   - 维护 `userInteractedRef`（仅在用户手动切换范围或触发显式 `DiffReviewTarget` 时置位）。
   - 执行 4 级优先级收敛（`INV-DIFF-01`）。若低优先级来源先返回而高优先级或已记忆来源仍在等待，则在 `userInteractedRef.current === false` 时允许前者待就绪后平滑升级切换。
   - 将手动选中的范围持久化到 `ui.agent.diff_pane.session_review_state[sessionKey].selectedScope`，并更新全局 `ui.agent.diff_pane.last_scope_preference`。

### 2. 无歧义对比顶栏（`triggerLabel` + `scopeAdornment`）

1. 在 [`packages/protocol/src/ui/diff.ts`](../../../../packages/protocol/src/ui/diff.ts) 的 `DiffScopeDescriptor` 增加可选 `triggerLabel?: string`，在 `AgentDiffSourceContribution` 增加可选 `scopeAdornment?: ComponentType<AgentDiffHeaderActionProps>`。
2. [`vcsDiffSource.ts`](../../../../src/renderer/components/plugins/versionControl/vcsDiffSource.ts) 对分支对比范围提供 `triggerLabel: t('changes.scope.compare_branch')` 与 `label: `${t('changes.compare_prefix')} ${displayRef}``。
3. 将 `VcsDiffHeaderActions` 中的基准分支 `GitRefPicker` 迁至 `scopeAdornment`，紧邻左侧范围选择器触发器渲染，并**移除**冗余的 `对比` 前缀文本，使顶栏清晰呈现为 `[对比分支 ⌄] [⎇ main ⌄]`。

### 3. 对齐文件页面的布局、可拖拽分栏与设置菜单

1. 通过数据 Schema 生成器（`pnpm data:generate`）新增 `feature.agent.diff_pane.*` 偏好键，并在 [`src/shared/data/cache/cacheSchemas.ts`](../../../../src/shared/data/cache/cacheSchemas.ts) 新增 `ui.agent.diff_pane.*` 持久化缓存键。
2. 新建对齐 [`ArtifactPaneSettingsMenu.tsx`](../../../../src/renderer/components/chat/panes/ArtifactPaneSettingsMenu.tsx) 的 `DiffPaneSettingsMenu`：
   - 包含文件树位置子菜单（`左侧` / `右侧`）、`自动换行` 开关、`Diff 视图` 单选（`合并` / `分栏`）以及 `自动折叠已审阅文件` 开关。
   - 在工作台分组中停靠时，与 `ArtifactPane` 一致接入 `AgentRightPane` 的 `renderHeaderMenu` / `AgentResourceHeaderControls`。
3. 将 [`DiffReviewPanel.tsx`](../../../../src/renderer/components/diff/DiffReviewPanel.tsx) 的布局机制对齐 [`ArtifactPane.tsx`](../../../../src/renderer/components/chat/panes/ArtifactPane.tsx)：
   - 将 `PanelLeft` 替换为 `<List size={16} />`，在宽屏模式（`SPLIT_MIN_WIDTH_PX = 672`）下跟随 `treePosition`（`left` / `right`）放置。
   - 将固定 `w-64` 替换为由 `ui.agent.diff_pane.tree_width` 与 `ui.agent.diff_pane.unpinned_tree_workspaces` 驱动的 `ResizablePanelGroup` + `ResizableHandle`（`180px..480px`、`preserve-pixel-size`）。

### 4. 统一过滤管线与工作区忽略分类

1. 新建纯过滤模块 `src/renderer/components/diff/diffFileFilters.ts`：
   - `isTestFilePath(path)`（匹配 `__tests__/`、`*.test.*`、`*.spec.*`、`tests/`、`test/`、`*.stories.*`）。
   - `isGeneratedFilePath(path)`（锁文件、`*.snap`、`*.min.*`、`*.map` 及常见生成产物路径）。
   - `filterDiffFiles(files, options)` 返回 `{ visibleFiles, hiddenCounts }`，供 `DiffFileTree`、`DiffFileSection` 列表、滚动联动与计数器共同消费（`INV-DIFF-02`）。
2. 在 Diff 工具栏增加紧凑的过滤弹出菜单（带已启用过滤数角标），控制 `hideTests`、`hideIgnored`、`hideGenerated` 与 `hideReviewed`，并在全部文件被隐藏时提供一键重置按钮。
3. 在 `AgentDiffSourceContribution` 增加可选 `classifyIgnoredPaths?(ctx, paths)`：
   - `plugins/vcs` 通过单次批量 `git check-ignore --stdin -z` RPC（`rpc.changes.checkIgnored`）实现。
   - 当内置会话/轮次范围（`host.session-turns`）开启 `hideIgnored` 时，宿主查询活跃插件分类器（或回退至工作区 `loadGitignorePredicate`），不阻塞首屏渲染。

### 5. 内容敏感的按区块已审阅跟踪

1. 升级各来源的内容摘要：
   - **`plugins/vcs`**：在 `readDiffSummary` 中通过 `git diff --raw -z` 获取 blob OID（组合 `oldBlobOid:newBlobOid`；对于 blob OID 为全零的未暂存/未跟踪工作区条目，结合基准 OID 与快速内容哈希或 `readUntrackedStat` 已读取缓冲区哈希 / `size:mtimeMs`）。
   - **`agentTurnDiffModel.ts`**：在内存中对每个文件的规范编辑 hunk 与 `changeKind` 计算确定性快速哈希（`contentDigest`）。
2. 在每个 [`DiffFileSection.tsx`](../../../../src/renderer/components/diff/DiffFileSection.tsx) 头部增加已审阅切换按钮，并在面板顶栏与 [`DiffFileTree.tsx`](../../../../src/renderer/components/diff/DiffFileTree.tsx) 中展示已审阅标记与总进度（`X/Y 已审阅`）。
3. 将已审阅记录持久化到 `ui.agent.diff_pane.session_review_state` 并执行确定性 LRU 清理（`diffReviewStorage.ts`）。一旦 `contentDigest` 变化，自动失效已审阅状态并重新展开区块（`INV-DIFF-05`）。

### 6. 端到端 Diff 性能优化

1. **消除 `plugins/vcs` 单文件全仓库 git 扫描**：
   - 为 `rpc.changes.fileDiff` 入参增加可选摘要提示（`previousPath`、`kind`）并在服务端维护短生命周期修订缓存（收到 VCS 变更事件即失效），使 [`readFileDiff`](../../../../plugins/vcs/src/server/diff.ts) 直接执行路径级 `git diff --patch -- [previousPath, filePath]`（未跟踪文件走 `readNoIndexPatch`），不再对每个文件重跑 `git merge-base`、全仓库 `git diff --name-status` 与 `git status`。
2. **全源统一 `DiffFileCache` 与并发限流**：
   - 内置与插件 Diff 均按 `(ownerKey, file.path)` 建键、按 `contentDigest` 校验版本存入 `DiffFileCache`。
   - 通过宿主并发调度器限制 `loadFileDiff` 并发数（最多 4 个在途请求，切范围或滚出时中止陈旧排队请求）。
3. **保留高度的离屏脱水与观察器滚动联动**：
   - 折叠与已审阅区块立即卸载 `<StyledDiffView>`。
   - 通过带较大预渲染边距（`±1200px`）的视口观察器追踪可见性；未锁定区块离开预渲染窗口时记录实测高度并卸载 `<StyledDiffView>`，以等高占位保持滚动位置不跳动且不使用 `content-visibility: auto`。
   - 正在编辑 `FileCommentBox` 草稿的区块固定免于脱水。
   - 将 `syncSelectionToScroll` 每帧循环 `getBoundingClientRect()` 替换为基于 `IntersectionObserver` 的活跃区块追踪。

## 兼容性与迁移

- **协议与 SDK**：所有新增字段（`triggerLabel`、`contentDigest`、`listHistoryScopes`、`scopeAdornment`、`classifyIgnoredPaths`）均为可选；既有插件（包括 `plugins/github` 与第三方 Diff 源）无需修改即可继续工作。
- **偏好与缓存**：新增的 `feature.agent.diff_pane.*` 偏好键与 `ui.agent.diff_pane.*` 持久化缓存键均具备安全默认值，无需 SQLite 表迁移（`PreferenceService` 在经校验的 Schema 下动态存储键值偏好）。
- **渐进式堆叠落地**：实现可拆分为清晰的堆叠 PR：
  1. Spec PR（本笔记）。
  2. 协议/SDK 扩展 + 数据 Schema + 存储与过滤纯模型。
  3. VCS 性能优化（`listScopes` 并行化、`listHistoryScopes`、`contentDigest`、路径级 `readFileDiff`、`checkIgnored`、`scopeAdornment`）。
  4. 宿主 `DiffReviewPanel` 对齐（`ArtifactPane` 布局/设置对齐、确定性范围收敛、统一过滤、已审阅跟踪、全源缓存、并发调度与离屏脱水）。

## 验收标准

- AC1 — 打开 Diff 面板按严格优先级确定性收敛初始范围（显式目标 → 会话记忆范围 → 全局上次范围偏好 → 最高优先级非历史主范围），在 VCS 主范围加载期间绝不因 150ms 竞态锁定到 `session:all`，也绝不覆盖用户的显式手动选择。 (verification: unit, renderer)
- AC2 — 持久化偏好（`feature.agent.diff_pane.*`）与有界持久化缓存（`ui.agent.diff_pane.*`）在切换会话、面板重挂载与重启后完整恢复 Diff 样式、自动换行、文件树位置、树宽、按工作区固定状态、过滤开关、自动折叠设置、会话所选范围、搜索词与按范围已审阅文件。 (verification: unit, renderer)
- AC3 — 分支对比范围仅展示一组清晰无歧义的内联顶栏控件（范围选择器内的 `triggerLabel` + 相邻无重复对比前缀的 `scopeAdornment` 基准引用选择器），同时保持 `@cherrystudio/protocol/ui/diff` 零 VCS/代码托管术语。 (verification: unit, renderer)
- AC4 — `DiffReviewPanel` 在 `List` 文件树切换按钮、跟随 `tree_position`（`left` / `right`）的定位、`ResizablePanelGroup`（`180px..480px`、`preserve-pixel-size`）、`672px` 宽屏断点以及 `MoreHorizontal` / 工作台 `renderHeaderMenu` 设置菜单上与 `ArtifactPane` 对齐。 (verification: renderer, Electron)
- AC5 — 单一规范过滤管线（`searchQuery`、`hideTests`、`hideIgnored`、`hideGenerated`、`hideReviewed`）统一驱动 `DiffFileTree`、`DiffFileSection` 列表、滚动联动与计数器，默认通过批量 `classifyIgnoredPaths`（含工作区 `.gitignore` 回退）在会话范围隐藏被忽略文件，并在全部文件被隐藏时展示带一键重置的过滤空态。 (verification: unit, renderer)
- AC6 — 按区块已审阅开关持久化 `{ contentDigest, reviewedAt }`、更新进度计数与文件树状态、开启时自动折叠已审阅区块，且在文件内容变化时（即便 `+additions`/`-deletions` 行数不变）自动失效已审阅状态并重新展开。 (verification: unit, renderer)
- AC7 — VCS `listScopes` 并行执行主检查并将历史项延迟至 `listHistoryScopes`，VCS `readFileDiff` 不再按文件执行未过滤的全仓库 `git diff --name-status` 与 `git status` 扫描，宿主 `DiffFileCache` 同时缓存内置与插件 Diff 且限制在途 `loadFileDiff` ≤ 4。 (verification: unit, renderer)
- AC8 — 折叠/已审阅区块立即卸载 `<StyledDiffView>`，超出预渲染窗口的离屏区块在不使用 `content-visibility: auto` 的前提下脱水为保高占位并固定活跃评论草稿，滚动联动不再每帧全量循环调用 `getBoundingClientRect()`。 (verification: renderer, Electron)
- AC9 — 超限或损坏的持久化评审状态记录能按确定性 LRU 上限安全恢复，禁用 `plugins/vcs` 后宿主会话 Diff、过滤、布局对齐与已审阅跟踪仍无报错正常工作。 (verification: unit, renderer)

## 风险

- **离屏脱水后的高度漂移**：若区块处于离屏脱水状态时用户切换 `unified`/`split`、`word_wrap` 或容器宽度发生变化，已缓存高度会过时直到重新水合。缓解措施：当 `diffStyle`、`word_wrap` 或容器宽度变化时清空高度缓存并在水合时重测。
- **未暂存工作区大文件的 `contentDigest` 计算开销**：在 `readDiffSummary` 中对超大已修改工作区文件计算完整 SHA 哈希可能增加 I/O 延迟。缓解措施：非零 blob OID 直接复用 `git diff --raw -z` 输出，仅对全零未暂存/未跟踪条目在 `MAX_UNTRACKED_STAT_BYTES` 阈值内做内容哈希（超限回退为 `size:mtimeMs`）。
- **`readFileDiff` 服务端修订提示过时竞态**：若文件在 `listFiles` 与 `loadFileDiff` 之间被重命名或删除，基于旧提示的路径级 git 命令可能返回空输出或失败。缓解措施：遇空结果或未命中时回退执行一次完整状态解析后再返回 `NOT_FOUND`。
- **窄右侧面板下的顶栏拥挤**：新增内联 `scopeAdornment`、过滤按钮、已审阅进度与设置菜单可能在窄屏（`< 460px`）下显得拥挤。缓解措施：在紧凑顶栏模式下将次要控件收拢至 `MoreHorizontal` / 过滤弹窗，始终保留范围切换与文件树切换可达。
