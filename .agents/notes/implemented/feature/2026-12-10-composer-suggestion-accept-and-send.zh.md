# Agent Note：用一个快捷键采纳并发送提示建议

Status: implemented

[English](2026-12-10-composer-suggestion-accept-and-send.md) | 中文

## 问题

agent 空闲时，composer 会在输入框内联展示下一条提示建议。采纳并发送它需要两个动作：先按 `Tab` 填进草稿，再按 `Enter` 发送。建议右侧的提示渲染成带填充底的 `Tab` 键帽加一个本地化的短词，看起来像按钮；而该浮层是 `pointer-events-none`，点击没有任何反应。点过的用户会认为这个功能坏了。

产品方向已在 #27109 裁定：新增「采纳并发送」快捷键，并让提示不再像可点击控件。采纳后的可点击发送气泡、偏好开关、仅改文档三种方向被明确排除。

## 决定

`CommandOrControl+Enter`——macOS 上是 `Cmd+Return`，Windows 与 Linux 上是 `Ctrl+Enter`——一步把当前可见的建议作为纯文本草稿发送。两个 composer 表面都带这条分支：`ComposerSurface` 里冷启动降级的 `<textarea>`，以及 `ComposerSurfaceRuntime` 里的 Tiptap 运行时。

该分支让位给**当前生效**的发送、换行或 steer 快捷键，因此把发送键改成 `CommandOrControl+Enter` 的用户保持原有行为，空输入框也不会把建议发出去。它沿用建议块里已有的守卫（IME 组合输入、只读表面、空文档、QuickPanel 未打开）与该表面既有的发送阻塞反馈，并通过 `onSendDraft({ text, tokens: [] })` 发送，而不是先写编辑器再调 `submitDraft`。

绑定到同一快捷键且当前生效的渲染进程命令优先于采纳并发送。

提示改为一整句本地化文案（`Press Tab to accept` / `按 Tab 采纳`），以次要文本渲染、不再带键帽，因而不再像可交互控件。18 份 renderer 语言目录都已带上这句话；`pnpm i18n:sync` 不会重译已有值，所以每个语言都是逐份改的，不是同步出来的。

## 考虑过的替代方案

把提示做成真正的按钮，需要在两个表面各加一个采纳回调、处理冷启动到运行时的焦点交接，并决定 Tab 焦点序列；产品方向要的是「不再像按钮的明确标签」，而不加这些就已经明确。先写编辑器再发送会被空草稿的发送守卫挡住，且在同一 tick 清空草稿时可能留下已发送文本。发送失败后回填草稿，则为既有 toast 已经覆盖的场景新增一条重试路径。

## 后果

`Tab` 仍然只采纳不发送，普通 `Enter` 仍发送，`Escape` 仍驳回。未开启建议的用户看不到任何变化。用快捷键发送失败时 composer 保持为空：建议已 dismiss、草稿从未写入，表面通过既有反馈报告失败，而不是回填文本。

## 验证

- AC1 — `src/renderer/components/composer/__tests__/ComposerSurface.coldInput.test.tsx`（`sends the literal suggestion only once with Cmd+Return from the cold textarea`、`sends the literal suggestion with keypad Cmd+Enter from the real editor`）：冷 textarea 与真实 Tiptap 编辑器分别只发送一次建议原文，`<button>` 与 `**bold**` 保持字面，提示被 dismiss，之后键入的草稿不被清掉。
- AC2 — 同一文件（`renders a non-interactive, localized Tab instruction in en-US/zh-CN`）：提示来自真实语言目录，内部无 `kbd`、`button`、`[tabindex]` 或 `[role="button"]`，无 `aria-hidden`，点击无副作用，也不新增 Tab 焦点站。
- AC3 — 同一文件（`leaves Cmd+Return to the configured send shortcut…`、`inserts a line break when Cmd+Return is bound to newline…`、steer 用例、`shows the ordinary blocked-send feedback…`）：让位给发送、换行与 steer，以及阻塞发送路径、`repeat`、QuickPanel、只读与 IME 守卫。
- AC4 — `src/renderer/components/composer/__tests__/ComposerSurface.lazy.test.tsx`（`sends the literal suggestion on Windows Ctrl+Enter and ignores Meta+Enter`）与 `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx`：`win32` 平台 mock 在冷表面验证 `ctrlKey` 绑定，agent composer 用例证明空输入框下发送确实到达业务发送边界。
