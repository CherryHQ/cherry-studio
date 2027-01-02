# Agent Note: 为单美元行内数学启用 Pandoc 定界符边界

Status: implemented

[English](2027-01-02-currency-adjacent-single-dollar-math.md) | 中文

## Problem

在开启 `chat.message.math.single_dollar`（默认值 `true`）时，`remark-math@6.0.0` / `micromark-extension-math@3.1.0` 会无条件将任意单个 `$` 当作行内数学的开闭定界符，不检查前后空白或紧随数字。在混合货币与公式的文本如 `It costs US$ 50 for each $n$ item.` 中，货币 `$` 会与 `$n$` 的开定界符配对，错误输出文本 `It costs US`、行内公式 `50 for each` 和尾部文本 `n$ item.`。`origin/main` 上常见价格区间（`$5 to $10`、`$5-$10`、`US$5 to US$10`、`$5 ($10)`）同样会被误解析。

## Decision

在 `packages/ui/src/components/composites/markdown/plugins/remark-safe-math.ts` 中新增自包含的 `remarkSafeMath` 包装插件，并在 `presets.ts` 的 `withMath()` 中用它替代直接调用 `remarkMath`。当 `singleDollarTextMath` 未关闭时，它仅替换 `remarkMath` 刚注册的 `micromarkExtensions.at(-1).text[36]` construct，保留 `name`、`resolve`、`previous` 以及全部 `$$` 行为，并执行 Pandoc 风格的单美元边界规则：

- 单个开定界符 `$` 之后不能是空白、行结束符或 EOF。
- 单个闭定界符 `$` 之前不能是空白、内容不能为空/纯空白，且其后不能紧跟 ASCII 数字。
- 单美元候选在遇到 `$$` 时立即中止（`nok`），使回溯将前面的货币 `$` 保留为字面文本，并让后续 `$n$` 或 `$$...$$` 正常解析。

`chat.message.math.single_dollar` 偏好项及其默认值 `true`、持久化消息、模型输入、`remarkLatexMath` 和 `RichEditor` 均保持不变。本次改动采用纯 Pandoc 规则，不额外禁止开 `$` 前紧邻 ASCII 字母，且仅修改 `packages/ui` 的 `withMath()` 路径。

## Alternatives considered

- 通过 pnpm patch 修改 `micromark-extension-math@3.1.0`：拒绝，因为上游 dist 补丁维护风险高、与 open PR #27356 冲突，且在 `@cherrystudio/ui` 的 ESM 构建中 `remark-math` 保持为外部依赖，补丁无法随包自包含。
- 升级 `remark-math`：不可行，`6.0.0` / `micromark-extension-math@3.1.0` 已是最新主版本，上游不做货币定界符启发式处理。
- 额外禁止开 `$` 前紧邻 `[A-Za-z]`：暂不加入，以保持纯 Pandoc 边界并保留 `a$b$c` 兼容；中文紧邻 `计算$n$的值` 在两种规则下均正常。
- 同单同步修改 `readableText.ts` 和 `ExportService.ts`：暂不纳入，将改动收敛在 `packages/ui` 渲染链路。

## Consequences

- `It costs US$ 50 for each $n$ item.`、`$50 for each $n$`、`Pay $5 $x$` 等混合文本会保留货币 `$` 为普通文本，并将 `$n$` / `$x$` 渲染为 KaTeX 行内公式。
- 价格区间（`$5 to $10`、`$5-$10`、`US$5 to US$10`、`$5 ($10)`、`$5\n$10`）保持为纯文本。
- 单美元内侧带空白的写法（如 `$ x + y $`）按 Pandoc 规则不再作为行内数学渲染（`$$ x + y $$` 不受影响）。这是明确接受的产品边界取舍，后续维护者不应在未解决货币配对问题时回退。
- 无空格且第二个 `$` 后紧跟非数字的混合写法（如 `Pay $5 ($x$)`）仍属于纯 Pandoc 规则下的已知限制。
- 绕过 `withMath()` 直接调用 `remark-math` 的消费者（`readableText.ts`、`ExportService.ts`）本次未变动。

## Verification

- Regression — `node node_modules/vitest/vitest.mjs run --project ui packages/ui/src/components/composites/markdown/__tests__/plugins/remark-safe-math.test.ts packages/ui/src/components/composites/markdown/__tests__/markdown.test.tsx packages/ui/src/components/composites/markdown/__tests__/streaming-markdown.test.tsx packages/ui/src/components/composites/markdown/__tests__/streaming-math.test.tsx packages/ui/src/components/composites/markdown/__tests__/markdown-copy-tex.test.tsx` 验证 AST 边界、价格区间、转义美元、代码跨度、有效行内数学、`$$` 数学及 `singleDollarTextMath: false`。
- Regression — `node node_modules/vitest/vitest.mjs run --project renderer src/renderer/components/markdown/__tests__/remarkLatexMath.test.ts src/renderer/components/markdown/__tests__/AppMarkdown.test.tsx src/renderer/components/chat/messages/markdown/__tests__/ChatMarkdown.test.tsx src/renderer/components/__tests__/SelectionContextMenu.math.test.tsx` 验证通过 `AppMarkdown` 与 `ChatMarkdownRuntime` 的静态和流式 KaTeX DOM 渲染。
