# Agent Note：编辑器重建时从实时 token 恢复草稿芯片

Status: implemented

[English](2026-11-03-composer-token-restore.md) | 中文

## 问题

从 `{ text, tokens: draftTokens ?? [] }` 重建输入框编辑器内容时，依赖的 token 种子只在挂载时读取一次（`ChatComposer` 对草稿缓存的 `useState` 初始化器）。当编辑器事后被重建——例如从设置页返回聊天——`text` 是最新的而种子为空或已过期，芯片折入正文的 `promptText` 就被物化成了普通文本。token 同步副作用随后又把受管芯片补回来，那句指令便以用户文本的形式留在草稿里，且每次重建都会复现。报告见 #23454。

空种子兜底（`resolveComposerRestoreTokens`，#23457）只能恢复经由 composer 实时 `tokens` 属性上报的文件与知识库两类，因此挂载后插入的引用、链接、笔记引用、`webviewAnnotation`、`messagePart` 等芯片仍会退化为纯文本。而 v2.2.6 起 `/app/chat` 通过 `<Activity>` 常驻，有损的重建结果会直接写回草稿缓存，不再经过重新挂载时的种子恢复。报告见 #26416（空种子）与 #25845（过期种子）。

## 决策

`ChatComposer.handleTokensChange` 让恢复种子始终与其序列化的文本配对：每次编辑器更新都把实时输入类 token 存入 `draftTokens`（与本就如此的 `AgentComposer` 一致），此后重建即可恢复全部芯片，包括非受管类型。空种子时的 `resolveComposerRestoreTokens` 兜底予以保留，用于配对机制覆盖不到的恢复路径（消息编辑草稿、从缓存首次挂载）。

## 备选方案

- 始终从实时 token 重建：不采用——消息编辑恢复时 `draftTokens` 才是权威来源，实时选择状态可能与持久化草稿不一致。
- 从 `text` 中剔除未被认领的提示词文本以治愈已损坏的草稿：不采用——那句话可能是用户有意输入的内容（比如引用本 bug），静默删除用户文本比留下一句可手动清空的多余文本更糟。
- 让 tiptap 实例跨 `<Activity>` 隐藏/显示不再销毁：不采用——需要深入编辑器内核与 `TabRouter` 保活行为，而种子配对已能解决问题。
- 在槽位重新出现时用 `getDraft()` 重设种子：不采用——有损重建之后，序列化结果本身已经损坏。

## 后果

仅 token 变化（序列化文本不变）的编辑仍通过 revision 计数器持久化。文本同步副作用在序列化文本无变化时直接返回，因此种子更新不会触发编辑器重建。修复前已损坏的草稿会保留那句多余文本，直到用户清空输入框；重建不再产生新的损坏。

## 验证

- 回归 — `pnpm vitest run --project renderer src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx`：174 个用例通过。
- `pnpm vitest run --project renderer src/renderer/components/composer/__tests__/ComposerSurface.test.tsx src/renderer/components/composer/variants/__tests__/agentDraftCache.test.ts`：200 个用例通过。
- 相关源文件的 `oxlint` 与 `oxfmt --check`：干净。
