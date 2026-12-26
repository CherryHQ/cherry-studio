# Agent Note: 高亮智能体文件面板区域评论的完整行区间

Status: implemented

[English](2026-12-25-agent-file-region-comment-range.md) | 中文

## Problem

在智能体右侧文件查看器与编辑器（`src/renderer/components/FileEditor.tsx`）中，拖拽 `@pierre/diffs` 行首 `+` 工具手柄跨越多行时，拖拽过程与评论框打开期间都看不到选区高亮。原因是 `FileEditor` 向 `<File>` 传入了 `selectedLines={commentable && !location ? null : undefined}`，且未订阅 `onLineSelectionStart`、`onLineSelectionChange` 或 `onLineSelectionEnd`。同时，`src/renderer/utils/pierreCodeTheme.ts` 中的 `CHERRY_EDITOR_CSS` 无条件对 `[data-editor-active-line]` 设置 `--diffs-computed-editor-active-line-bg: var(--accent)`，导致编辑器光标所在行的高亮被覆盖。

区域评论提交后，`FileEditor` 会清空草稿注解，文件内不再保留完整行区间的标记或锚点，输入框和消息中的 `line-comment:` 芯片也无法点击回跳并高亮整段区间。修复过程中还暴露出两类生命周期问题：其一，当受控 `SelectedLineRange` 回落为 `undefined` 时，`@pierre/diffs` 的 `useFileInstance` 会跳过 `setSelectedLines`，导致旧 `[data-selected-line]` DOM 节点残留；其二，`ComposerSurfaceRuntime` 的 `renderComposerToken` 若直接读取 `onLocateFileRange` prop，在会话操作异步就绪前 Tiptap 复用的 NodeView 会永久捕获 `undefined`。

## Decision

在 `FileEditor.tsx` 中以受控优先级链驱动 `<File selectedLines={activeSelectionRange}>`（`dragSelection ?? commentDraft ?? focusedCommentRange ?? activeLocationRange ?? null`），始终传入 `SelectedLineRange | null` 而从不传 `undefined`，确保瞬态选区、评论或 `location` 清空时 Pierre 必然调用 `setSelectedLines(null)`。使用稳定回调绑定 `onLineSelectionStart`、`onLineSelectionChange`、`onLineSelectionEnd` 与 `onGutterUtilityClick`，并在 `window` 的 `pointercancel` 与 `blur` 事件上清理 `dragSelection`（因为 Pierre 的 `InteractionManager` 不会在这些事件上触发 `onLineSelectionEnd`）。通过渲染态（`prevLocation` / `locationDismissed`）跟踪 `location` 变化，使新 `location` 立即清除 `focusedCommentRange`；在原地切换 `fileName` 时清空 `dragSelection`、`commentDraft` 和 `focusedCommentRange`；在点击评论控件外区域或无草稿框时按 `Escape` 清除瞬态聚焦/定位选区，避免锁死 `+` 手柄。

在 `AgentRightPaneStateProvider`（`src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx`）中以按会话隔离、按归一化文件路径索引的内存态保存已提交区域评论（切换工作区时清空），并经由 `ArtifactPane`、`FilePreview` 和 `TextFilePreview` 透传，使标记在编辑/预览模式切换后得以保留。`FileEditor.tsx` 通过 `syncCommittedCommentRanges`（在 `onPostRender` 与 `useLayoutEffect` 中触发）同步可见 Shadow DOM 的 `[data-line]` 与 `[data-column-number]` 节点，写入 `data-comment-range`（`single`、`first`、`last` 或 `""`），仅合并重叠区间以保留相邻评论的独立边界，并在 `comments.length === 0` 时走快速清理路径。按 `lineNumber` 分组生成带 `FileAnnotationMetadata`（`committedIds`、`hasDraft`）的 `lineAnnotations`，避免 Pierre 对同一行渲染重复 slot；在 `endLine` 下方渲染可点击锚点胶囊与带 `rangeLabel`（来自 `formatLineRangeLabel`）的 `FileCommentBox`，并在 `handleChange` 中分别重映射草稿与已提交评论的行号。

在 `src/renderer/utils/pierreCodeTheme.ts` 中为 `CHERRY_EDITOR_CSS` 的活动行背景与行号颜色规则增加 `:not([data-selected-line]):not([data-comment-range])`，让光标所在行与拖拽、聚焦或已提交区间视觉一致，同时不改变普通单行活动高亮。扩展 `COMMENT_BUTTON_CSS`，在 `[data-selected-line]` 下保持 `[data-line-annotation]` 与 `[data-gutter-buffer="annotation"]` 背景透明，并为 `[data-comment-range]` 绘制淡色底、左侧 `3px` 主色竖条与上下边线。

在 `src/renderer/components/composer/selectionReferenceToken.ts` 中导出 `formatLineRangeLabel` 与 `parseLineCommentTokenTarget`（贪婪路径匹配以兼容 Windows 盘符与路径中的冒号）。在 `ReferenceComposerToken` 中为 `line-comment:` 芯片启用可点击与键盘激活（`role="link"`、`Enter`/`Space`），已发送消息经由 `MainTextBlock` 接入，草稿芯片经由 `AgentComposerSlot` → `AgentComposer` → `ComposerSurfaceRuntime` 接入。`ComposerSurfaceRuntime.tsx` 在 `renderComposerToken` 中改为读取 `onLocateFileRangeRef.current`（在 `useLayoutEffect` 中同步）并传入稳定包装回调 `locateFileRange`，避免直接闭包捕获 `onLocateFileRange` prop 或将其加入 `renderComposerToken` 依赖数组。

## Alternatives considered

- 在无评论 UI 且无 `location` 时传入 `selectedLines={undefined}`：被否决，因为 `@pierre/diffs` 的 `useFileInstance` 会忽略 `undefined` 而不清除旧选区，导致切换文件或删除最后一条聚焦评论后残留 `[data-selected-line]` 节点。
- 修改 `patches/@pierre__diffs@1.6.1.patch` 定制 Pierre 的行槽拖拽与装饰生命周期：被否决，避免增加上游补丁维护成本，受控 `selectedLines`、`onPostRender` Shadow DOM 同步与 `unsafeCSS` 已可在渲染进程中干净解决。
- 将已提交区域评论持久化到 SQLite 以跨重启恢复：本次修复否决该方案，因为区域评论属于绑定实时编辑的会话内审阅上下文，采用会话内内存态可避免数据库迁移及跨重启后的行号漂移。
- 在 `ComposerSurfaceRuntime.tsx` 中将 `onLocateFileRange` 直接加入 `renderComposerToken` 的 `useCallback` 依赖数组：被否决，因为会话操作就绪时会触发渲染器与编辑器扩展无谓重建，且相比读取 `onLocateFileRangeRef.current` 仍存在 Tiptap NodeView 旧闭包风险。
- 在 `mergeOverlappingRanges` 中合并相邻紧贴的评论区间：被否决，因为相邻评论（如 `L4–6` 与 `L7–9`）会丢失彼此之间的视觉边界。

## Consequences

拖拽 `+` 手柄时，编辑态与只读文本预览态均会实时高亮完整行区间；评论框显示准确区间（`L4–8` / `L4`）；已提交评论在同一会话内切换编辑/预览时保留完整区间标记与可点击锚点；草稿与已发送消息中的 `line-comment:` 芯片均可回跳并高亮整段区间。已提交区域评论保存在渲染进程的会话内存态中，刷新页面、切换会话或切换工作区后重置；不改变 SQLite Schema、IPC/共享契约或上游依赖补丁。

当某一行同时处于 `[data-editor-active-line]` 且为 `[data-comment-range]` 首行或末行时，Pierre 未分层（unlayered）的活动行 `::after` 边框规则仍会覆盖该行 `1px` 上下边线，但不影响 `10%` 主色底与 `3px` 左侧竖条。`StyledDiffView.tsx`、原生划词转区域评论与 `+` 手柄首次引导保持在范围之外。

## Verification

- Regression — `pnpm test:renderer src/renderer/components/__tests__/FileEditor.comment.test.tsx`：真实 `@pierre/diffs` Shadow DOM 测试验证拖拽实时高亮、`pointercancel` 清理、`L4–8` 草稿区间标签、完整 `data-comment-range` 标记与锚点点击、点击外部释放选区并恢复 `+` 手柄、从聚焦锚点立即切换到新 `location`，以及原地切换 `fileName` 后 `[data-selected-line]` 与 `[data-comment-range]` 全部清零。
- Regression — `pnpm test:renderer src/renderer/components/__tests__/FileCommentBox.test.tsx src/renderer/components/composer/__tests__/selectionReferenceToken.test.ts src/renderer/components/composer/__tests__/ComposerToken.test.tsx src/renderer/components/chat/messages/blocks/__tests__/MainTextBlock.test.tsx`：验证 `FileCommentBox` 区间胶囊渲染、`formatLineRangeLabel` 与 `parseLineCommentTokenTarget`（POSIX、Windows 盘符路径、单/多行）、`line-comment:` 芯片点击/`Enter`/`Space` 链接激活，以及已发送消息芯片经 `openArtifactFile(path, { line, endLine })` 定位。
- Regression — `pnpm test:renderer src/renderer/components/composer/__tests__/ComposerSurface.test.tsx`：验证 `line-comment:` 草稿芯片在异步就绪后无需重建 `renderToken` 即可调用最新的 `onLocateFileRange`。
- Regression — `pnpm test:renderer src/renderer/components/chat/panes/__tests__/ArtifactPane.test.tsx src/renderer/pages/agents/components/AgentRightPane/__tests__/AgentRightPane.test.tsx src/renderer/components/diff/__tests__/StyledDiffView.gutter.test.tsx src/renderer/components/__tests__/CodeViewer.test.tsx`：验证文件面板、智能体右侧面板、diff 行槽与 `CodeViewer` 无回归（9 个测试套件共 338 项测试与 `ComposerSurface.test.tsx` 191 项测试全部通过，同时通过 `pnpm typecheck:web` 与 `pnpm lint:changed --base 87b68c7b920dd059bd50aca08906f21c5430b515`）。
- Regression — Electron 真机实测（macOS arm64，深色与浅色主题，可编辑 `demo.md` 与只读预览 `notes.txt`）：确认拖拽高亮均匀、`L4–8` 评论框无底色污染、含光标行在内的 5 行 `data-comment-range` 底色统一、悬停释放 `+` 手柄、锚点聚焦以及点击草稿芯片立即切换聚焦区间。
