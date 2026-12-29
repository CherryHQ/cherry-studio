# Agent Note: 让输入框恢复种子始终与其序列化文本配对

Status: implemented

[English](2026-12-29-composer-token-restore-seed-pairing.md) | 中文

## 问题

从 `{ text, tokens: resolveComposerRestoreTokens(text, draftTokens, tokens) }` 重建输入框编辑器内容（`ComposerSurfaceRuntime` 的挂载初始内容与文本同步副作用）依赖 `draftTokens`，而该种子只在 `ChatComposer` 挂载时从草稿缓存读取一次。挂载后插入的芯片——引用、引用对象、链接、笔记引用、`webviewAnnotation`、`messagePart`——只存在于编辑器中，因此后续重建（界面重新挂载，或切换话题、恢复已编辑消息等外部 `text` 变化）会拿着最新文本配上为空或已过期的种子，把芯片折入正文的 `promptText` 物化成普通文本。[最初的恢复种子决策](../../archived/bug-fix/2026-11-03-composer-token-restore.md)（#23457）的空种子兜底只能恢复经由实时 `tokens` 属性上报的文件与知识库两类，而非空的过期种子会直接绕过兜底：当受管的知识库同步在最前面插入其芯片时，它会上报新文本（偏移已变化）却不触发 `onTokensChange`，种子里只剩旧偏移的引用芯片。随后 token 同步又把受管芯片补回来，与那句多余文本并存，有损的草稿被写回草稿缓存。报告见 #26416（空种子）与 #25845（过期种子）。

自 #29524 起，单纯切换页面不再重建编辑器（`KeepAliveActivity` 会为隐藏路由保留存活编辑器），因此剩余的重建触发点是重新挂载与外部文本变化——下面的种子配对机制覆盖这些路径，空种子症状也不再仅靠离开再返回聊天页复现。

## 决策

`ChatComposer` 让恢复种子始终与其序列化的文本配对，与本就如此的 `AgentComposer` 一致：

- `handleTokensChange` 在每次编辑器更新时把实时输入类 token（`isComposerInputTokenKind`）存入 `draftTokens`。
- 当界面自行同步芯片（知识库）时，`onTextChange` 采用界面为该文本提供的 token（`surfaceGetDraftRef`，以 `areComposerSerializedTokensEqual` 守卫），使受管同步后的文本不会跑在种子前面。
- `draftTokens` 加入草稿缓存副作用的依赖数组，纯种子变化也能持久化。空种子时的 `resolveComposerRestoreTokens` 兜底予以保留，用于配对机制覆盖不到的恢复路径（消息编辑草稿、从缓存首次挂载）。

## 备选方案

- 始终从实时 token 重建：不采用——消息编辑恢复时 `draftTokens` 才是权威来源，实时选择状态可能与持久化草稿不一致。
- 从 `text` 中剔除未被认领的提示词文本以治愈已损坏的草稿：不采用——那句话可能是用户有意输入的内容（比如引用本 bug），静默删除用户文本比留下一句可手动清空的多余文本更糟。
- 让 tiptap 实例跨 `<Activity>` 隐藏/显示不再销毁：不作为本 bug 的修复——#29524 已让隐藏路由保留编辑器，但重新挂载与外部文本重建仍然存在，且该路径需要深入编辑器内核与 `TabRouter` 行为。
- 在槽位重新出现时用 `getDraft()` 重设种子：不采用——有损重建之后，序列化结果本身已经损坏。

## 后果

仅 token 变化（序列化文本不变）的编辑仍通过 revision 计数器持久化。文本同步副作用在序列化文本无变化时直接返回，因此种子更新不会触发编辑器重建。修复前已损坏的草稿会保留那句多余文本，直到用户清空输入框；重建不再产生新的损坏。

## 验证

- 回归 — `pnpm vitest run --project renderer src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx`：274 个用例通过，包括 `keeps draftTokens paired with the text when the surface syncs a knowledge chip itself`（引用 + 知识库混合重建）与 `leaves draftTokens alone when the reported text is not the surface draft`。
- `pnpm vitest run --project renderer src/renderer/components/composer/__tests__/ComposerSurface.test.tsx src/renderer/components/composer/variants/__tests__/agentDraftCache.test.ts src/renderer/components/composer/__tests__/composerDraft.test.ts`：234 个用例通过。
- 相关源文件的 `oxlint` 与 `oxfmt --check`：干净。
