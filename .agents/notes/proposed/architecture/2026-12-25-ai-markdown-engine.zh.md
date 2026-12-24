# Agent Note: 使用 @ai-markdown/engine 增量解析 Markdown

Status: proposed

[English](2026-12-25-ai-markdown-engine.md) | 中文

## Problem

流式回复目前依次经过 `AppMarkdown` → `@cherrystudio/ui` 的 `StreamingMarkdown` → Streamdown 2.8.3 的 `remend` 修补、`parseMarkdownIntoBlocks` + `marked`、unified remark/rehype，最后交给 React 组件。已有多个局部机制尝试做增量：Streamdown 的 block 缓存、`parseLatexMarkdownBlocks.ts` 的方括号数学 splitter、`StreamingBlock` 的表格分批，以及段落尾部的 `plainSuffix`。

这些机制不共享同一份 parser 状态。Streamdown 只复用按修补后 source 记录 key 的完整 block。活跃的最后 block 会再次解析，单个增长段落结束后之前没有完整 block。未闭合语法修补可能改变上次修补后的尾段，使缓存的前缀匹配失败；block 拆分也会把最后三个 block 排除在复用之外。`parseLatexMarkdownBlocks` 仅在 `\[` 时替换默认 splitter，而自定义 splitter 会禁用 Streamdown 的增量 `remend` 路径。`StreamingBlock.plainSuffix` 只剥离最后一个句界后的尾段；前缀仍会在每个句界变化并再次解析，遇到换行、标点或 `<` 时还会退回全量解析。调用方提供段落或表格组件时，`StreamingBlock` 也会被绕过。结果就是多套失效规则不同的局部缓存，而不是一份 append-only 的文档状态。

使用固定 mock 流的生产构建实验隔离了成本。当前 Streamdown 路径在 40 KB 单段落回复中，V8 used heap 峰值约为 122 MB；相同文本的裸 `<p>` 峰值约为 65 MB。两条路径的 `embedderHeapUsedSize` 仍会达到峰值并在 GC 后回落到约 11 MB；把 Streamdown 换成裸 `<p>` 并没有消除这个峰值。reading mode 和 40 chunk 与 160 chunk 的对照也以相近速度增长，排除了 scroll-follow 和网络 chunk 数作为主要原因。这些测量是临时诊断，不是已提交的 benchmark。

| 观察项 | 结果 |
| --- | --- |
| Streamdown，40 KB 单段落，160 × 40 ms | V8 used heap 峰值约 122 MB；embedder 峰值 193 MB；GC 后 11.4 MB |
| 裸 `<p>`，相同输入 | V8 used heap 峰值约 65 MB；embedder 峰值 120 MB；GC 后 11.2 MB |
| 40 × 160 ms chunk | 每秒增长幅度接近；chunk 数不是驱动因素 |
| 保留滚动位置的 reading mode | 仍然增长，GC 后回落到约 11 MB；scroll-follow 不是驱动因素 |

因此 parser 替换的范围应限定在 JavaScript 解析、树复用和稳定 Markdown block 上；它不是对 `embedderHeapUsedSize` 所测 Blink 布局分配的修复。

## Proposal

### 1. 只引入引擎的解析能力

把 `@ai-markdown/engine`（固定当前 `3.13.x` 版本线；MIT；框架无关）加入 `packages/ui`；该包已经负责 Markdown 组合组件并依赖 Streamdown 和 unified。只使用引擎的 parser、增量状态和 mdast/hast 输出，不引入 `@ai-markdown/react`、它的 DOM renderer 或组件生命周期。Cherry 继续拥有 `AppMarkdown`、`ChatMarkdown`、`MarkdownRenderers`、`MarkdownTable`、`CodeBlock`、`Link`、`CitationSup`、文件路径渲染和全部现有交互 React 组件。

适配层放在现有 `packages/ui/src/components/composites/markdown` 旁边。renderer 继续提供应用专属插件列表、组件映射、URL 策略和宿主动作。适配层把引擎输出的稳定 mdast/hast block 转换为现有 React 渲染路径，并保留 `MarkdownBlockContext`、复制和导出动作需要的完整 block 源码。

### 2. 以每个消息唯一的会话为准

适配层为每个文档/消息 identity 维护一个增量会话。每次更新接收完整累积 source，但会话按 append-only 处理：新 source 以上次 source 开头时推进尾段；provider 纠错、编辑或替换导致分歧时从变化处重置。流状态只用于展示，不能改变解析规则。

已完成 block 在追加时保留 identity 和 source range。它们的 key 来自稳定的 block 位置/identity，而不是前面 block 拆分后会变化的 index。引擎的 `remend` 修补只作用于未完成尾段。不得用修补后的完整 source 字符串作为缓存 key，也不得使用跨消息共享的模块全局 parser 缓存。

完成时，适配层通过正常全量解析路径收尾最后一个 block，并在测试中对照静态渲染验证流式结果。由 [streamed-text 契约](../../implemented/feature/2026-12-14-streamed-text.md) 拥有的现有流式节奏和完成行为保持不变。

### 3. 保持插件、组件和安全行为一致

适配层必须把现有 remark 和 rehype 行为传入引擎插件槽，而不是悄悄启用引擎自带默认值。一致性清单包括 `remarkLiteralAutolinkFix`、`remarkLatexMath`、GFM/definition list/alert/mark 行为、`remarkHtmlArtifact`、`rehypeBareFilePaths`、sanitize schema 和 `rehypeHardenMarkdown`、heading ID、footnote、SVG prefix、代码高亮、URL transform、文件链接保留和外部协议限制。如果某个引擎 hook 无法表达 Cherry 插件，适配层保留经过测试的兼容 shim，而不是放宽 allow-list。

所有自定义组件必须从引擎树映射，且不能丢失事件处理器、context 或选择行为，包括 citation、可点击文件路径、代码块控件、表格复制/导出、图片、数学模式和 HTML artifact。不可信 HTML、script/style 处理和 URL 检查必须通过和当前管线相同的恶意输入测试。只启用引擎默认值而不落实这份清单是不可接受的。

### 4. 单独处理单段落边界

引擎的 verified prefix-freeze 边界要求开放结构之外存在确认过的空行。单个长段落没有安全边界时会退回全量解析。适配层可以保留针对单个已有段落的受限 append-only 纯文本 fast path：只有字母、数字、空格和普通句子标点会追加到已解析段落，未变化的 inline 节点保持 identity。Markdown 语法字符、结构变化、纠错和完成仍走引擎。这不是针对全文的标点正则，并且必须保持相同的 DOM 形状和 Markdown 语义。引擎的通用 fallback 仍然可用，并需要显式测量。

### 5. 通过 Spec 栈交付，只有对齐后才移除旧层

第一个实现层在 feature 边界后接入适配层和双路径一致性测试。下一层迁移流式 Markdown 消费者（Chat、Agent、reasoning、translation、plans 和 tool output），并记录生产构建测量结果。只有在一致性、安全和 benchmark 均通过后，清理层才移除 `patches/streamdown@2.8.3.patch`、`parseLatexMarkdownBlocks.ts`、`StreamingBlock` 的表格/plain-suffix 启发式、`useMarkdownStreaming.ts` 的 tail context 以及不再使用的 Streamdown 包。现有的 [streaming-markdown-blocks 记录](../../implemented/bug-fix/2026-12-20-streaming-markdown-blocks.md) 和 [streamed-text 记录](../../implemented/feature/2026-12-14-streamed-text.md) 在替换验证前继续保持有效并交叉链接。

### 6. 计入依赖、bundle 和测量影响

`@ai-markdown/engine` 当前携带较大的依赖树（包括 `micromark`、`parse5`、unified、remark 插件、一个版本的 `remend` 和 KaTeX peer）。需要固定引擎版本、尽可能去重、避免加载未使用 preset，并测量打包后的 renderer bundle 与启动成本。性能报告必须分别列出 JavaScript heap、CPU、DOM node 数量和 `embedderHeapUsedSize`；不能把替换 parser 描述为修复 Blink 布局峰值。

## Alternatives considered

- 继续扩展 Streamdown patch 和 `StreamingBlock` 启发式：拒绝，因为每层都增加不同的缓存 key 和失效规则，且仍受限于 Streamdown 的修补后 source 和最后 block 行为。
- 自研 Cherry 专属增量 CommonMark/GFM parser：本次变更拒绝，因为 delimiter、reference、fence、table、HTML 和数学的正确性本身就是一个独立 parser 项目，不是 Cherry 的核心领域。
- 引入 `@ai-markdown/react`：拒绝，因为其组件和 DOM 所有权会与 Cherry 的 React 组件树、context 和交互控件冲突。
- 引入 `@pierre/words`：拒绝，因为它输出 HTML/ANSI，没有 mdast/unified 插件面；采用它会要求重写自定义组件、安全策略、数学和表格交互，而不是只替换 parser。
- 引入 `safe-mdx`：拒绝，因为它面向 MDX，输入不完整时返回错误，且未覆盖当前 GFM/数学/插件管线。
- 引入 `@quirekit/incremark` 或 `@lezer/markdown`：初始步骤拒绝，因为 QuireKit 仍是 alpha 且输出 CST 而非 mdast，Lezer 则需要新的 renderer 和插件映射。如果引擎无法满足单段落或插件需求再重新评估。
- 把增量状态贡献给 Streamdown：仍是一个选项，但会继续保留 React 耦合的 streamdown 组件边界，并且需要等待上游接受 API。

## Acceptance criteria

- AC1 — 每个流式消息拥有一个增量解析会话；向尾部追加文本不会重新解析或重新挂载已完成的顶层 block，非追加纠错会从变化处重置且不残留旧输出。 (verification: renderer; owner: Markdown adapter)
- AC2 — 在每个测试 chunk 边界上，最终 Markdown 输出与一次性静态解析等价，覆盖段落、强调、链接、行内代码、围栏代码、列表、引用、GFM 表格、脚注和定义、原始 HTML、数学及文件路径转换。 (verification: renderer; owner: Markdown adapter)
- AC3 — 现有交互组件保持行为：citation、文件链接与路径打开、代码块控件和高亮、表格复制与导出、数学模式和 HTML artifact。 (verification: Electron; owner: markdown surfaces)
- AC4 — 安全行为保持一致：sanitize schema、harden 规则、原始 HTML 处理与外部 URL 协议对同一批恶意输入给出相同拒绝结果，并允许相同的可信链接。 (verification: unit and renderer; owner: markdown security)
- AC5 — 流式路径不再调用 Streamdown 的 block splitter 或 `remend` 修补缓存；`parseLatexMarkdownBlocks` 与 `StreamingBlock` 的表格/plain-suffix 启发式被移除或收敛为经过验证、由引擎支撑的 fallback。 (verification: renderer; owner: Markdown adapter)
- AC6 — 生产构建 benchmark 记录多 block、表格、代码围栏和单段落流的 baseline 与 candidate，包含 JS heap、CPU、DOM node 和 `embedderHeapUsedSize`；JavaScript 工作不退化，embedder 的任何变化单独报告。 (verification: Electron; owner: performance)
- AC7 — 没有 freeze-safe 空行边界的单段落保持正确；append-only 纯文本后缀可以复用未变化的 inline 节点和段落结构，而语法变化、纠错和完成通过引擎重置，而不是依赖全文正则启发式。 (verification: renderer and Electron; owner: streaming performance)
- AC8 — 所有流式 Markdown 消费者（Chat、Agent、reasoning、translation、plans 和 tool output）都使用适配层或明确记录的未变路径；现有 renderer 测试通过，受影响的消费者有覆盖。 (verification: renderer; owner: markdown surfaces)
- AC9 — 测量依赖和 bundle 影响；固定引擎版本，说明重复的 parser/插件依赖，并且只有在对齐后才移除 Streamdown 或其 patch。 (verification: packaged artifact; owner: build and dependencies)
- AC10 — 英文和中文的方案与实现记录保持配对，并且只描述已经验证的工作。 (verification: docs gate; owner: Spec author)

## Risks

- 引擎插件 API 可能无法覆盖 Cherry 的自定义 remark/rehype 转换，或使用与 prefix-freeze 冲突的整文档假设；迁移前必须用一致性测试证明。
- 引擎的单段落 fallback 意味着当前长段落 CPU 成本可能保留；本方案不承诺降低 embedder heap。
- 引擎携带重复的 parser 依赖和较大的解包体积；bundle 大小、启动和内存需要打包后测量，版本升级必须固定并审查。
- 两个实现的 sanitize、原始 HTML 和数学语义存在差异；任何不一致都可能导致安全或渲染回归。
- 流式消费者具有不同状态和生命周期规则（Chat、Agent、reasoning、translation、plans 和 tool output）；同时迁移可能引入 remount、选择或复制回归。
- feature-gated 双路径会暂时翻倍 Markdown 代码路径；清理层必须明确执行，避免旧启发式和 patch 作为隐藏 fallback 残留。
- 引擎维护和 API 演进不受 Cherry 控制；适配层边界应保留 fallback 或回滚路径，直到实现已经发布并通过打包验证。
