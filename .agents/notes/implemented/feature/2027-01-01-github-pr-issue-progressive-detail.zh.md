# Agent Note: GitHub PR 与 Issue 详情渐进加载与统一布局

Status: implemented

[English](2027-01-01-github-pr-issue-progressive-detail.md) | 中文

## 问题

此前在 Cherry Studio 中打开 GitHub Pull Request 或 Issue 详情存在四类耦合的延迟与体验瓶颈：

1. **全量阻塞式加载拖慢首屏渲染。** 打开会话右侧 PR 面板（`route === 'detail'`）时，整个 WebView 会停留在单块通用 `<Skeleton>`，直到 `readPage` 串行等完鉴权检查、庞大的单体 GraphQL 详情查询（全部评论、评审线程、所有变更文件分页以及最多 10 页 CI 检查明细），再加上整份 PR unified diff 下载与服务端解析——即便用户默认停留在「概览」标签页。PR Inbox 与 Issues 在首屏列表前同样存在冗余鉴权瀑布。
2. **每次只读 RPC 都会触发重复的 CLI 鉴权与凭据子进程。** 宿主对每次只读查询都在前后强制调用 `identify(..., refresh = true)`，而 GitHub 插件忽略 `refresh`，持续重复执行 `gh --version`、`gh auth status` 与 `gh auth token`。若不先解决只读路径的身份缓存，拆分并发请求只会放大子进程开销。
3. **Artifacts 随无关交互反复清空重拉。** 在 `<Activity>` 间切换标签、触发宿主 60 秒页面失效心跳或发表无关 PR 评论时，都会清空 `verifiedKey` 并把已渲染的产物列表替换回加载状态。
4. **布局割裂、卡片多层套娃且代码与评审分离。** PR 侧栏与 PR Inbox 维护着两套不同的 5 标签布局（`概览 / 检查 / 评审 / 代码 / 产物`），CI 检查在三处重复出现，评论与评审线程存在多层边框套娃，活动流缺失 `commits` 与无正文审批记录，侧栏代码页仍在使用手写 `PinnedChanges.tsx`，而 Inbox 代码页则漏掉了把行内 `reviewThreads` 注入 `PatchDiff` 注解的调用。

## 当前行为与证据

- **与现有决策的对账关系：**
  - [Git 与 GitHub 插件](2026-12-03-git-github-plugins.md) — 部分替代：用统一的 `概览 | 代码 | 产物` 结构、单处 Hover CI 展示、单轴时间线以及代码与评审合一标签替代原有 5 标签 PR 右侧面板（含独立检查与评审标签），同时保留 GitHub 鉴权隔离、写前校验、创建 PR 与 Agent 交接边界。
  - [宿主差异审阅表面](../architecture/2026-12-15-host-diff-surface.md) — 持续有效并扩展：维持宿主对 `StyledDiffView` / `DiffReviewPanel` 的所有权及插件仅通过 `@cherrystudio/ui/diff` `PatchDiff` 渲染差异（`plugins/github` 零直接 `@pierre/diffs` 导入），扩展 `PatchDiff` 参数与外框视觉一致性，并在插件 WebView CSP 禁止 WebAssembly 时自动回退到 `shiki-js` 与 Cherry TextMate 主题。
  - [在两处审阅视图中读取 GitHub PR 产物](2026-12-26-github-pr-artifacts.md) — 持续有效并细化：保留凭据隔离缓存、按需加载、2 分钟新鲜度、手动立即刷新、HTML 沙箱 CSP 与部分失败处理，并在 WebView 表现层保留同一凭据与修订下的 SWR 稳定快照。
  - [宿主插槽与 WebView 中的外部插件 UI](../architecture/2026-12-27-plugin-ui-surfaces.md) — 持续有效：保持隔离 WebView 执行模型、服务端校验后进入活跃输入框的 `quote` 审批链路以及账号/凭据变更撤回语义。
  - [服务端查询契约](../architecture/2026-12-30-github-server-queries.md) — 持续有效并扩展：保留 `ctx.query` 所有权、按资源精确失效与作用域订阅，围绕分片后的 PR/Issue 查询切片（`pr.overview`、`pr.timeline`、`pr.checks`、`pr.files`、`issues.overview`、`issues.comments`）运作。
  - [官方插件单一 WebView 入口](../simplification/2026-12-30-official-plugin-page-entry.md) — 持续有效：单一 `apps/index.html` 入口与路由分发不变。

## 限界上下文与领域模型

| 概念 | 身份与生命周期 | 职责 |
| --- | --- | --- |
| PR 种子投影（PR Seed） | 从服务端 `ctx.query` 缓存同步读取（`detail`）或列表行获取（`inbox`）的 `(host, owner, repo, number)` | 0 ms 立即渲染页面壳、Hero 标题、状态、分支名、增删行数与标签，零网络阻塞。 |
| PR 核心概览切片（`pr.overview`） | `ctx.query` 中的 `(host, identity, owner, repo, number, 'overview')` | 返回权威 PR 元信息、权限、可合并状态、`baseRefOid`/`headRefOid`、正文 `body`、评审人、标签、CI 聚合计数（不分页）以及各区计数徽标。 |
| PR 活动时间线切片（`pr.timeline`） | `ctx.query` 中的 `(host, identity, owner, repo, number, 'timeline')` | 返回 `commits`、`reviews`（含无正文审批决策）、`comments` 与 `reviewThreads`，驱动单轴时间线与代码行内注解。 |
| PR 检查明细切片（`pr.checks`） | `ctx.query` 中的 `(host, identity, owner, repo, number, 'checks')` | 仅在用户 Hover/聚焦/点击打开 CI 浮层时按需拉取检查项明细及分页。 |
| PR 代码与评审切片（`inbox.diff` + `pr.files`） | `ctx.query` 中的 `(host, identity, owner, repo, number, revision)` | 仅在用户切换到「代码」标签时按需并发拉取 Unified Diff 与分页文件 `viewerViewedState`。 |
| 页内对比快照（Page-Scoped Comparison） | 驻留在 `pages.ts` 页内闭包的 `(owner, repo, number) -> ReviewComparison` 映射 | 在 `inbox.diff` 加载时缓存服务端解析出的 `reviewFiles` 行映射，供 `quoteReview` 校验行号与可选评论，无需在 `readPage` 预拉 Diff。 |
| 单处 Hover CI 入口 | 位于概览「状态决策卡」的唯一检查行（`GitHubPrChecksHoverRow`）及其悬停/聚焦/点击浮层 | 作为 PR 详情中展示 CI 的唯一入口（取消独立「检查」标签，去掉重复胶囊与概览区块）。 |
| 双目标代码行内评论 | 锚定在 `PatchDiff` 中 `(path, side, startLine, line, commitOid)` 的 `GitHubPrInlineComposer` | 在同一宿主风格行内评论框中提供两个明确动作：将代码引用 + 可选评论「发送到输入框」（`quote`），或「发送到 GitHub」（单条评论 / 加入待提交评审）。 |
| Issue 概览与评论切片（`issues.overview`、`issues.comments`） | `ctx.query` 中的 `(host, identity, owner, repo, number, 'overview' \| 'comments', cursor?)` | 分离 Issue 正文与分页评论；`commentsCount === 0` 或评论数较少（`<= 15`）时跳过额外请求，长贴支持游标分页。 |
| Artifacts SWR 视图态 | `GitHubPrArtifactsTab` 内按 `(credential, host, owner, repo, number, headRefOid)` 维护的快照 | 在切标签和后台校验期间保持已验证的产物列表可见，仅在凭据变化、提交变化或切换 PR 时清除。 |

## 所有权与边界

| 负责人 | 职责 |
| --- | --- |
| 主进程宿主（[SurfacePublication.ts](../../../../src/main/services/plugins/SurfacePublication.ts)、[PageActions.ts](../../../../src/main/services/plugins/PageActions.ts)） | 只读 `queryPage` 身份检查传入 `refresh = false`，写操作 `decide`/`invoke` 保持 `refresh = true`；继续执行 `quote` 确认与会话输入框投递。 |
| `@cherrystudio/ui/diff`（[diff.tsx](../../../../packages/ui/src/diff.tsx)） | 拥有共享 `PatchDiff` 渲染、主题 Token、行号槽 `+` 样式、`formatUnmodifiedLines` / `fontSize` / `lineHeight` / `diffIndicators` 与宿主 [StyledDiffView.tsx](../../../../src/renderer/components/diff/StyledDiffView.tsx) 对齐，并在 WebAssembly 被 CSP 禁止时自动切换到 `shiki-js` 与 Cherry TextMate CSS 变量主题。 |
| GitHub 插件服务端（[surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx)、[pages.ts](../../../../plugins/github/src/server/pages.ts)、[githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts)、[githubQueries.ts](../../../../plugins/github/src/server/githubQueries.ts)、[reviewDraft.ts](../../../../plugins/github/src/server/reviewDraft.ts)） | 负责身份与鉴权缓存、分片 GraphQL 加载器、按切片精准失效、同步种子读取、页内 `comparisons` 快照绑定与 `quoteReview`（含可选评论）校验，以及 [pageCalls.ts](../../../../plugins/github/src/pageCalls.ts) 中 `detail` 路由的细粒度权限控制。 |
| GitHub 插件 WebView UI（`plugins/github/src/ui/`） | 拥有共享 [GitHubPrDetailView.tsx](../../../../plugins/github/src/ui/GitHubPrDetailView.tsx)（供 [GitHubPrRightPanel.tsx](../../../../plugins/github/src/ui/GitHubPrRightPanel.tsx) 与 [GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx) 共用）、[GitHubPrStatusCard.tsx](../../../../plugins/github/src/ui/GitHubPrStatusCard.tsx)、[GitHubPrChecksPopover.tsx](../../../../plugins/github/src/ui/GitHubPrChecksPopover.tsx)、[GitHubPrTimeline.tsx](../../../../plugins/github/src/ui/GitHubPrTimeline.tsx)、[GitHubPrCodeTab.tsx](../../../../plugins/github/src/ui/GitHubPrCodeTab.tsx)、[GitHubPrArtifactsTab.tsx](../../../../plugins/github/src/ui/GitHubPrArtifactsTab.tsx) 以及对齐后的 [GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx)。 |

## 不变量

1. **`readPage` 绝不阻塞在全量 Diff 或重分页数据上。** 打开 `route === 'detail'` 时立即携带种子元信息返回，首屏渲染前绝不等待 unified diff、文件分页、检查分页或 PR 产物。
2. **只读路径复用温缓存，写路径始终校验实时身份。** 只读 `queryPage` 调用向 `identity()` 传递 `refresh = false` 并复用有界鉴权/版本缓存；所有写操作（`decide` / `invoke`）与显式刷新强制执行实时身份与凭据校验（`refresh = true`）。
3. **服务端校验 `quoteReview` 安全边界不降级。** `quoteReview` 严格依据当前页在 `inbox.diff` 时缓存的服务端 `ReviewComparison` 校验 `(file, side, start, end)`，并限制可选 `comment` 长度以确保总预览不超过 `pageActionPreviewLimit`。
4. **CI 有且仅有一处 Hover 展示入口，不设独立标签。** `GitHubPrRightPanel` 与 `GitHubPrInboxPage` 均不渲染独立的「检查」标签或重复 CI 摘要；CI 仅位于 `GitHubPrStatusCard` 的 `GitHubPrChecksHoverRow`，通过悬停/聚焦/点击浮层展示明细。
5. **Artifacts 不跨凭据泄漏，也不因无关事件闪回加载中。** 在活跃挂载且已针对同一已知 40 位 SHA 的 `(credential, host, owner, repo, number, headRefOid)` 校验通过期间，60 秒心跳或无关 PR 评论保留已渲染的产物快照；`<Activity>` 隐藏后重新进入时，保留内存快照但先隐藏内容直至实时合并的凭据探测验证通过，同时重新绑定服务端 `reports` 活跃订阅以保证首次手动刷新直达上游；任何凭据不匹配、凭据探测失败（即便无类型化错误码）或 `headRefOid` 变化均立即隐藏旧快照；未知修订绕过前端新鲜度缓存。
6. **`plugins/github` 零直接 `@pierre/diffs` 导入且与宿主 Diff 视觉一致。** `detail` 与 `inbox` 全部通过 `@cherrystudio/ui/diff` 的 `PatchDiff` 配合宿主 [DiffFileSection.tsx](../../../../src/renderer/components/diff/DiffFileSection.tsx) 同款扁平 `border-b` 文件分段渲染；`PinnedChanges.tsx` 已移除。
7. **锚定在当前 Diff 中的评审线程全部内联渲染并与时间线联动。** 命中当前 diff 的 `(path, line, side)` 线程通过 `GitHubPrInlineThread` 作为 `PatchDiff` 行注解呈现；未锚定/已过期线程归入顶部可折叠条；在时间线点击评审线程链接直接切到「代码」标签并定位到对应行。
8. **双目标行内评论遵守会话作用域与 Pierre Portal 状态隔离。** `GitHubPrInlineComposer` 在 Pierre React Portal 内部独立持有输入草稿与提交状态，保证键入实时更新按钮可用态；「发送到输入框」在 `detail` 中经服务端 `quoteReview` 填入活跃会话输入框（`inbox` 中降级为复制引用），「发送到 GitHub」支持直接提交单条行内评论或加入 `reviewDraftStore`。
9. **扁平单层视觉层级，禁止卡片套娃。** 概览区仅状态决策卡使用单层圆角容器；时间线中的提交与无正文审批为无边框紧凑事件行；有正文的评论、评审总结与行内线程最多使用一层干净边界。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  Open["Open PR detail or select PR in Inbox"] --> Seed["Layer 0: 0ms shell and Hero header from seed"]
  Seed --> Core["Layer 1: fetch pr.overview"]
  Seed --> Timeline["Layer 2a: parallel fetch pr.timeline"]
  Core --> StatusCard["Render status decision card, description, and action bar"]
  Timeline --> Rail["Render single-rail timeline: commits, reviews, and comments"]
  StatusCard -->|Hover or click CI row| Checks["Layer 2b: lazy fetch pr.checks"]
  Checks --> Popover["Show check list, log viewer, and Agent autofix"]
  StatusCard -->|Switch to Code tab| CodeLoad["Layer 2c: parallel fetch inbox.diff and pr.files"]
  CodeLoad --> BindCmp["Server caches parsed ReviewComparison in page closure"]
  BindCmp --> DiffUI["Render host-aligned PatchDiff and inline reviewThreads"]
  DiffUI -->|Click gutter +| Box["Dual-button inline comment box"]
  Box -->|Send to input| Quote["Server quoteReview validates snapshot and optional comment"]
  Box -->|Send to GitHub| Submit["Submit single review comment or add to reviewDraftStore"]
  StatusCard -->|Switch to Artifacts tab| Art["Layer 2d: SWR fetch pr.artifacts"]
  Art -->|Tab switch or 60s tick| Keep["Keep verified snapshot visible; revalidate silently"]
```

| 故障或边界场景 | 负责人响应 | 恢复方式 |
| --- | --- | --- |
| 已有种子时 `pr.overview` 请求失败 | 保留 Hero 标题可见；在状态卡与正文区域展示局部重试提示，不坍塌整个页面壳。 | 用户点击重试仅重拉 `pr.overview`（及相关切片）。 |
| `pr.overview` 成功但 `pr.timeline` 失败 | 状态决策卡、描述、合并/评审操作与「代码」标签保持完整可用；活动区展示局部错误与重试按钮。 | 局部重试仅重新请求 `pr.timeline`。 |
| CI 浮层内 `pr.checks` 失败或截断 | 状态决策卡继续保留 `pr.overview` 中的聚合计数与进度条；浮层展示已有结果或重试及外部 GitHub Actions 链接。 | 在浮层内重试或直接跳转外部日志页。 |
| 尚未加载 `inbox.diff` 或 force-push 后点击「发送到输入框」 | 服务端 `quoteReview` 拒绝缺失或 `headRefOid` 不匹配的对比快照；UI 提示刷新「代码」视图，绝不静默错位引用行号。 | 刷新「代码」标签绑定新 `headRefOid` 对应的 `ReviewComparison`。 |
| 「发送到 GitHub」发送单条评论或评审失败 | 在 `GitHubPrInlineComposer`（或 `reviewDraftStore`）中保留用户输入草稿并弹出错误提示。 | 用户可继续修改或直接重试，不丢失内容。 |
| 查看 `Artifacts` 期间 `gh` CLI 凭据发生切换 | 凭据探测抛出 `PR_ARTIFACT_CREDENTIAL_CHANGED`；UI 立即隐藏旧账号报告并提示刷新/重新登录。 | 刷新或页面重新校验后加载新凭据下的报告。 |
| 插件 WebView CSP 禁止 WebAssembly | `PatchDiff` 检测 `!canUseWASM()` 后自动选用 `shiki-js` 与注册好的 Cherry TextMate CSS 变量主题。 | 完整语法高亮 Diff、行内注解与行号槽按钮零 CSP 报错渲染。 |
| Issue 无评论或超过 100 条评论 | `commentsCount === 0` 时直接跳过 `issues.comments`（`<= 15` 条内联返回）；超长贴正文先行渲染，评论按游标分页加载。 | 点击加载更多仅拉取下一页评论，不重拉正文。 |

## 可证伪假设与重审条件

- **4 个 PR 切片（`overview`、`timeline`、`checks`、`files`+`diff`）在首屏体验与 `gh` 子进程开销间达到最优平衡。** 6 轮交替基准测试（115 文件 / 110 检查 PR）实测首屏时间由 943.7 ms 降至 155.8 ms（−83.5%），概览就绪降至 260.2 ms（−72.4%），概览 + 时间线就绪降至 285.4 ms（−69.8%），`gh` 子进程数由 9 次降至 5 次（首屏前仅 3 次）。若在 Windows 极小 PR 上并发 `overview` + `timeline` 的进程启动开销超过收益，应重审小 PR 合并策略。
- **单处 Hover/点击固定 CI 浮层足以覆盖日志查看与 Agent 修复。** 若存在几十个失败任务的大 PR 用户频繁需要在 Cherry 内做全屏日志搜索或多任务对比，再评估增加可按需展开的详情抽屉。
- **只读路径 `identify(signal, false)` 配合 30 秒鉴权缓存不会掩盖真实账号切换。** 若只读期间切换 CLI 账号造成超过一次刷新周期的陈旧展示，应核查失效路径；所有写操作仍强制 `refresh = true`，且手动刷新与 `viewerLogin` 不一致会立即触发重置。

## 考虑过的替代方案

1. **引入自动计算骨架屏的第三方库（如 `boneyard-js` 或 `react-zero-skeleton`）。** 否决：`boneyard-js` 需要构建期 Playwright 采集隔离 Electron 协议和任意拖拽宽度下的 DOM 快照，维护成本远高于收益；运行时 Fiber/DOM 骨架库会增大单文件 WebView 包体并带来 React 19 兼容风险，仅用本地 `@cherrystudio/ui` `<Skeleton>` 占位即可满足区块级加载需求。
2. **为了 `quoteReview` 继续在 `detail` `readPage` 中预拉 Diff。** 否决：下载并解析最高 512 KiB Diff 是打开 PR 侧栏的最大首屏阻塞；将对比快照存入 `pages.ts` 页内闭包即可保持同等服务端校验强度，同时让「代码」标签彻底按需加载。
3. **保留独立的「检查」标签与多处 CI 摘要。** 否决：同一信息在三处重复既分散视觉重心又诱导提前拉取检查分页；收敛到 `GitHubPrStatusCard` 单处 Hover/固定浮层后，顶栏保持极简（`概览 | 代码 | 产物`）且明细完全按需加载。
4. **不修复 `SurfacePublication` 只读鉴权强刷，直接在前端拆分多个并发请求。** 否决：原有每次 `queryPage` 前后都跑两次 `identify(refresh = true)`，直接拆细会让子进程数翻倍、冷启动反而变慢。
5. **继续为侧栏保留 `PinnedChanges.tsx`、为 Inbox 保留 `GitHubPrCodeTab.tsx`。** 否决：两套代码造成维护分裂，侧栏缺少语法高亮与行内评审渲染，且与宿主 Diff 面板体验不一致。

## 决策

本方案分三层叠栈实现落地：

1. **第 1 层（PR #31569 — 只读鉴权缓存与 Artifacts SWR）：**
   - [SurfacePublication.ts](../../../../src/main/services/plugins/SurfacePublication.ts) 将 `identify(signal, starting?, refresh = true)` 默认值保持为 fail-closed（`true`），在打开新账号绑定页面（`openPage`）时执行一次实时身份验证，仅在只读 `queryPage`/`read` 路径显式传入 `refresh = false`，写操作审批（`decide`/`invoke`）、`page.revalidate` 与显式重试始终保持 `refresh = true`。
   - [surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx) 与 [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts) 透传 `refresh` 复用 30 秒鉴权缓存、按可执行文件路径缓存 `gh --version`、在 `revoke()` 中同步清理 `{ kind: 'credential', host }` 查询缓存使新账号立即可获取新凭据、保持直接 PR 产物凭据探测为实时检查（`refresh = true`、`staleTime: 0`）；[GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx) 与 [GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx) 首屏不再额外发起冗余 `auth.status`。
   - [GitHubPrArtifactsTab.tsx](../../../../plugins/github/src/ui/GitHubPrArtifactsTab.tsx) 在已知 40 位 SHA 的被动 60 秒心跳与无关 PR 评论期间保留已验证快照，在 `<Activity>` 隐藏/恢复期间先隐藏内容直至实时凭据验证通过（任何凭据探测错误均清除验证态），恢复时重新绑定服务端 `reports` 活跃读取（命中服务端 120 秒缓存，零额外上游请求）以保证首次手动刷新直达上游，并在 `headRefOid` 缺失时绕过新鲜度缓存。
2. **第 2 层（PR #31574 — 后端分片、`detail` 壳子秒开与页内 `quoteReview`）：**
   - [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts)、[githubQueries.ts](../../../../plugins/github/src/server/githubQueries.ts)、[rpcContract.ts](../../../../plugins/github/src/server/rpcContract.ts)、[pageContract.ts](../../../../plugins/github/src/server/pageContract.ts) 与 [pageCalls.ts](../../../../plugins/github/src/pageCalls.ts) 将单体详情拆分为 `pr.overview`、`pr.timeline`、`pr.checks`、`pr.files`、`issues.overview`、`issues.comments` 与异步 `agent.sessions`，并在 `requestedItem` 守卫下向 `detail` 路由开放 Diff、文件已阅、编辑评论与 Reactions。
   - [surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx) 让 `route === 'detail'` 通过同步 `peekPullRequestSeed` 立即返回；[pages.ts](../../../../plugins/github/src/server/pages.ts) 仅在 `detail` 路由的 `inbox.diff` 返回时缓存页内 `ReviewComparison`、统一规范化切片观察者目标与刷新焦点键、在兼容切片到达时保持 item 引用稳定并在执行时重新校验目标/修订/权限，且拒绝修订不一致的 `pr.files` 避免将存储的 `headRefOid` 推前于概览与 Diff；[reviewView.ts](../../../../plugins/github/src/ui/reviewView.ts)、[GitHubPrRightPanel.tsx](../../../../plugins/github/src/ui/GitHubPrRightPanel.tsx) 与 [GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx) 保障修订一致性、防止懒加载失败循环重试并展示带显式重试的局部错误态。
   - [reviewDraft.ts](../../../../plugins/github/src/server/reviewDraft.ts) 与 [review.ts](../../../../plugins/github/src/review.ts) 为 `quoteReview` / `quotePreview` 扩展可选受限长度的 `comment`。
3. **第 3 层（统一 PR/Issue 布局、单处 Hover CI、单轴时间线与宿主同款代码评审页）：**
   - [packages/ui/src/diff.tsx](../../../../packages/ui/src/diff.tsx) 为 `PatchDiff` 补充 `diffIndicators`、`formatUnmodifiedLines`、`fontSize`、`lineHeight` 与 `@container` 包装，并通过 `canUseWASM()` 在受 CSP 限制的插件 WebView 中自动回退到 `shiki-js` 与 Cherry TextMate CSS 变量主题。
   - [GitHubPrDetailView.tsx](../../../../plugins/github/src/ui/GitHubPrDetailView.tsx)、[GitHubPrStatusCard.tsx](../../../../plugins/github/src/ui/GitHubPrStatusCard.tsx)、[GitHubPrChecksPopover.tsx](../../../../plugins/github/src/ui/GitHubPrChecksPopover.tsx) 与 [GitHubPrTimeline.tsx](../../../../plugins/github/src/ui/GitHubPrTimeline.tsx) 统一了 [GitHubPrRightPanel.tsx](../../../../plugins/github/src/ui/GitHubPrRightPanel.tsx) 与 [GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx) 的顶栏（`概览 | 代码 | 产物`）、单处 Hover CI 状态决策卡与单轴时间线。
   - [GitHubPrCodeTab.tsx](../../../../plugins/github/src/ui/GitHubPrCodeTab.tsx) 替代并删除了 `PinnedChanges.tsx`，通过 `GitHubPrInlineThread` 内联渲染锚定评审线程、对齐宿主 `DiffFileSection` / `FileCommentBox` 视觉，并通过 `GitHubPrInlineComposer` 提供「发送到输入框」与「发送到 GitHub」（单条评论 + 加入待提交评审下拉）双按钮。
   - [GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx) 对齐极简顶栏、0 ms 种子 Hero 标题、2 行属性卡、扁平正文、单轴分页评论与区块级 `<Skeleton>`；18 份 `plugins/github/src/locales/*.json` 多语言文案已同步并通过校验。

## 兼容性与迁移

- **零 SQLite 迁移与零插件清单破坏性变更：** 所有新分片均复用现有 `ctx.query` 与 `pageContract` 通道，不新增数据库表，也不改变包签名或清单 Schema。
- **保留既有调用方兼容：** `pr.detail` 与 `inbox.detail` 接口继续为 MCP 工具、Agent 上下文与既有调用方保留可用。

## 影响

- 打开会话 PR 侧栏不再阻塞在全量 Diff、文件分页或检查分页上（首屏中位耗时下降 83.5%，概览就绪下降 72.4%，首屏前 `gh` 子进程从 9 次降至冷启动 3 次 / 热缓存 0 次）。
- 两处 PR 详情统一共用一套 `@container` 响应式 UI 与 `@cherrystudio/ui/diff` `PatchDiff`，消除重复的侧栏 Diff 代码（`PinnedChanges.tsx`）并修复行内评审线程漏渲染问题。
- 受 CSP 限制的插件 WebView 内部回退到 `shiki-js` 纯 JS 高亮引擎，宿主窗口在 `canUseWASM()` 为真时仍继续使用 `highlights`。
- `scripts/official-plugins/trialGh.mjs` 兼容匿名与具名 GraphQL 操作，确保本地打包试运行夹具支持分片查询。

## 验证

- AC1 — `pnpm exec vitest run src/main/services/plugins/__tests__/SurfacePublication.test.ts plugins/github/src/server/__tests__/surfaces.test.ts plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx`：验证只读 `queryPage` 传入 `refresh = false`、写操作审批 `decide`/`invoke` 保持 `refresh = true`，且 Inbox/Issues 首屏跳过冗余 `auth.status` 往返（PR #31569）。
- AC2 — `pnpm exec vitest run plugins/github/src/server/__tests__/surfaces.test.ts plugins/github/src/server/__tests__/githubAdapter.test.ts plugins/github/src/ui/__tests__/GitHubPrRightPanel.test.tsx plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx`：验证 `GitHubPrArtifactsTab` 在已知修订的 60 秒心跳与无关评论更新下保持已验证快照、在 `<Activity>` 隐藏/恢复时先隐藏内容直至实时凭据校验通过（任意凭据探测失败即隐藏）、恢复后重绑服务端活跃订阅使首次手动刷新直达上游、`revoke()` 清理凭据缓存，以及未知修订绕过前端新鲜度缓存（PR #31569）。
- AC3 — `pnpm exec vitest run plugins/github/src/server/__tests__/surfaces.test.ts plugins/github/src/server/__tests__/pages.test.ts plugins/github/src/server/__tests__/reviewDraft.test.ts`：验证 `detail` `readPage` 通过同步 `peekPullRequestSeed` 立即返回且不拉取 Diff/文件/检查，按需 `inbox.diff` 为 `quoteReview` 绑定页内 `ReviewComparison`（PR #31574）。
- AC4 — `pnpm exec vitest run plugins/github/src/server/__tests__/githubAdapter.test.ts plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx plugins/github/src/ui/__tests__/GitHubPrRightPanel.test.tsx`：验证 `pr.overview`、`pr.timeline`、`pr.checks`、`pr.files` 与 `agent.sessions` 独立解析，不阻塞 PR 概览渲染（PR #31574）。
- AC5 — `pnpm exec vitest run plugins/github/src/server/__tests__/githubAdapter.test.ts plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx`：验证 `issues.overview` 从列表种子立即渲染、`commentsCount === 0` 时跳过 `issues.comments`、超 100 条评论通过游标分页加载（PR #31574）。
- AC6 — `pnpm exec vitest run plugins/github/src/ui/__tests__/GitHubPrChecksPopover.test.tsx plugins/github/tests/reviewPage.test.ts plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx`：验证无独立 `Checks` 标签或重复 CI 胶囊/区块，仅保留 `GitHubPrChecksHoverRow` 及进度条，悬停/聚焦/点击按需加载 `pr.checks`、日志展开与 `Autofix with Agent`。
- AC7 — `pnpm exec vitest run plugins/github/src/ui/__tests__/prReviewLogic.test.ts plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx`：验证 `buildActivityTimeline` 与 `GitHubPrTimeline` 在单条扁平竖轴中合并 commits、reviews（含无正文审批决策）、comments 与可跳转「代码」标签的评审线程链接。
- AC8 — `pnpm exec vitest run packages/ui/src/diff.test.tsx plugins/github/src/ui/__tests__/GitHubPrRightPanel.test.tsx plugins/github/src/ui/__tests__/GitHubInboxAndIssues.test.tsx src/renderer/components/diff/__tests__/StyledDiffView.test.tsx src/renderer/components/diff/__tests__/StyledDiffView.gutter.test.tsx src/renderer/components/diff/__tests__/DiffReviewPanel.test.tsx`：验证 `plugins/github` 零直接 `@pierre/diffs` 导入、移除 `PinnedChanges.tsx`、CSP 安全 `PatchDiff` 回退、宿主同款扁平 `DiffFileSection` 外观、内联锚定 `reviewThreads` 及顶部未锚定条。
- AC9 — 基于隔离 `PluginTrial.app` 运行 `node --import tsx .context/verification/github-pr-progressive-detail/verify-electron.mjs`：在 Electron 实机验证点击 Diff 行号 `+` 弹出宿主同款双按钮评论框，「发送到输入框」经 `quoteReview` 校验后向会话聊天输入框写入活跃 `.node-composerToken」，「发送到 GitHub」经宿主确认后通过 GraphQL `addPullRequestReview` 提交单条行内评论。
- AC10 — 运行 `node --import tsx .context/verification/github-pr-progressive-detail/bench-before-after.mjs`（6 轮交替基准，基线 `ce29c8d35b16` 对比第 3 层）与 PR 侧栏、PR Inbox、Issues 的 Electron 浅/深色截图：首屏耗时 943.7 ms -> 155.8 ms（−83.5%），概览就绪 943.7 ms -> 260.2 ms（−72.4%），概览 + 时间线 943.7 ms -> 285.4 ms（−69.8%），首屏前 `gh` 子进程 9 -> 3，彻底消除首屏前 Diff 阻塞（`true` -> `false`），浅/深色截图无视觉回归。
