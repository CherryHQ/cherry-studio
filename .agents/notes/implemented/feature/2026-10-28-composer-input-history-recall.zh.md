# Agent Note: 输入框历史召回

Status: implemented

[English](2026-10-28-composer-input-history-recall.md) | 中文

## Problem

当草稿为空、被全选或光标到达现有历史导航边界时，普通上/下方向键会召回之前发送的输入文本。用户需要选择这些按键是否拦截历史导航，同时不改变历史存储和文本内部的常规光标移动。

## Decision

`chat.input.history_recall` 有三个值：`arrow` 使用普通上/下方向键，`ctrl_arrow` 使用平台主修饰键加上/下方向键，`off` 放弃历史拦截。默认值保持为 `arrow`，以保留未更改设置的用户的现有行为。外观设置中的可搜索输入设置独立于发送、换行和引导快捷键的互斥规则。

两个输入界面都使用现有快捷键绑定表示组合键，以 `CommandOrControl` 表示平台主修饰键。`matchesComposerShortcut` 归一化方向键名称并要求绑定完全相等，拒绝额外的修饰键。只有组合键边界了解策略值；纯导航守卫接收必填布尔值。输入法组合状态、QuickPanel 可见性、选区和边界资格均保留现有规则。

运行时通过在现有布局副作用中更新的 ref 读取最新策略，因此更改设置可更新保留的键盘处理器，而无需重建编辑器。延迟加载的回退界面使用同一守卫，但保留现有的 textarea 边界谓词，不尝试进行 ProseMirror 视觉行测量。

## Alternatives considered

- 通过命令/快捷键系统处理历史：不采用，因为 [CommandProvider.tsx](../../../../src/renderer/components/command/CommandProvider.tsx) 中的 `handleKeyDown` 会在可编辑目标获得焦点时跳过无修饰键快捷键，而 [useCommandContext.ts](../../../../src/renderer/hooks/command/useCommandContext.ts) 中的 `RendererCommandContextKey` 未声明输入框焦点上下文键。更改该系统会使此功能超出输入框历史的范围。
- 在本地解析修饰键标志：不采用，因为现有匹配器已负责平台归一化和精确组合键匹配。
- 更改默认值或承诺禁用时移动光标：不采用。现有用户保留普通方向键行为，而禁用仅表示放弃历史拦截；光标行为仍由编辑器和其他处理器负责。

## Consequences

历史存储和草稿恢复保持不变。用户可以避免普通方向键拦截，也可以完全禁用召回。只有成功导航历史时才阻止默认事件；运行时还保留现有的停止传播行为，而回退界面不添加该行为。两个界面保留各自不同的边界能力。

## Verification

- Regression — 定向 renderer Vitest 运行：5 个套件、306 项测试通过，0 项失败（`useInputHistory.test.ts`、`ComposerSurface.test.tsx`、`ComposerSurface.historyRecall.test.tsx`、`ChatPreferenceSections.test.tsx`、`searchEngine.test.ts`）。
- Regression — 短路回归探针（`ComposerSurface.test.tsx -t "skips endOfTextblock"`）：短路前失败（3 项失败：`off`/`{}`、`arrow`/`{shiftKey:true}`、`ctrl_arrow`/`{}` 下均调用了 1 次 `view.endOfTextblock`）；短路后通过（3 项通过，193 项跳过）。
- Regression — `pnpm i18n:check` 通过（已校验 161,922 条翻译）。`pnpm i18n:unused:check` 在移除 `settings.messages.input.enable_quick_triggers` 前失败（1 个未使用的 renderer 键），移除后通过（0 个未使用键：renderer 7,935、main 436、file-preview 44）。
- Regression — `pnpm typecheck:e2e` 通过（0 项错误）。运行 `pnpm run build:agent-runtimes` 后，`pnpm typecheck:web` 在本 PR 改动文件中报告 0 项错误，其余 3 项为无关文件的既有错误（`AssistantHistoryRecords.tsx`、`useSessionItemMenuActions.ts`、`Topics.tsx`）。变更文件的 `oxfmt --check` 与 `pnpm lint`（`oxlint --deny-warnings` 与 16,741 个跟踪文件的 `check:case-collisions`）通过。
- Acceptance — 真实 Electron smoke 运行 `tests/e2e/smoke/composerInputHistory.test.ts`（隔离 profile、英文界面、重新构建 `out/`）：修复前在 `chooseRecall` 等待已移除的侧边栏 Settings 按钮 30s 超时失败；改用 `openSettings`、`launchSmokeElectron`、`closeElectronApp` 及 renderer 入口路径选窗后通过（1 项通过，用例 13.4s / 总计 13.7s）。
