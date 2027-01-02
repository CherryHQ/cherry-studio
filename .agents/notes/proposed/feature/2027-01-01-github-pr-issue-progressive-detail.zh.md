# Agent Note: GitHub PR 与 Issue 详情渐进加载与统一布局

Status: proposed

[English](2027-01-01-github-pr-issue-progressive-detail.md) | 中文

## 问题

目前在 Cherry Studio 中打开 GitHub Pull Request 或 Issue 详情存在加载慢、视觉缺乏重心和跨界面割裂四类问题：

1. **全量阻塞式加载拖慢首屏渲染。** 打开会话右侧 PR 面板（`route === 'detail'`）时，整个 WebView 会一直停留在单块通用 `<Skeleton>`，直到 `readPage` 串行等完鉴权检查、庞大的单体 GraphQL 详情查询（包含全部评论、评审线程、所有变更文件的分页列表以及最多 10 页 CI 检查明细），再加上整份 PR unified diff 的下载与服务端解析——即便用户默认停留在「概览」标签页。PR Inbox 与 Issues 启动页在加载列表前也存在冗余鉴权瀑布，切换 PR 时同样要等待整份单体详情。
2. **每次只读 RPC 都会触发重复的 CLI 鉴权与凭据子进程。** 宿主对每次只读查询都在前后强制调用 `identify(..., refresh = true)`，而 GitHub 插件忽略 `refresh` 参数，持续重复执行 `gh --version`、`gh auth status` 与 `gh auth token`。若不先解决只读路径的身份缓存，直接把详情拆成多个并发组件 fetch 反而会放大子进程开销。
3. **Artifacts 随无关交互反复清空重拉。** 在 `<Activity>` 间切换标签、触发宿主 60 秒页面失效心跳或发表无关 PR 评论时，都会清空 `verifiedKey` 并把已渲染的产物列表替换回加载状态。
4. **布局割裂、卡片多层套娃且代码与评审分离。** PR 侧栏与 PR Inbox 维护着两套结构不同的 5 等宽标签布局（`概览 / 检查 / 评审 / 代码 / 产物`）；CI 检查在顶栏胶囊、概览区块和独立标签三处重复出现；评论与评审线程存在多层圆角边框套娃，且活动流缺失 `commits`；同时侧栏「代码」标签仍在使用简陋手写的 [PinnedChanges.tsx](../../../../plugins/github/src/ui/PinnedChanges.tsx)，与宿主 Diff 样式割裂，而 Inbox 代码页则漏掉了把行内 `reviewThreads` 注入 `PatchDiff` 注解的调用。

## 当前行为与证据

- **`detail` 路由单体阻塞首屏：** [GitHubApp.tsx](../../../../plugins/github/src/ui/GitHubApp.tsx) 通过 [definePage](../../../../packages/plugin-sdk/src/page/react.ts) 渲染 `<Skeleton role="status" className="m-4 h-16 rounded-lg" />`，直到 [surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx) 的 `readPage` 依次跑完 `getAuthStatus(signal, true)`、`getRepoPullRequestDetail`、`getRepoPullRequestDiff` 与 `reviewFiles(diff, truncated)`。提前拉取 Diff 仅是为了让 [reviewDraft.ts](../../../../plugins/github/src/server/reviewDraft.ts) 的 `quoteReview` 能依据初始模型校验引用行号。
- **单体详情 GraphQL 与串行分页：** [githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts) 的 `getRepoPullRequestDetail` 一次请求 `REPO_PR_DETAIL_QUERY`（元信息、正文、标签、评审请求、100 条检查、100 条提交、50 条评审、100 条评论、100 条评审线程 × 50 条回复以及 100 个文件），随后串行循环拉完所有 `PR_FILES_PAGE_QUERY` 分页以及最多 `MAX_CHECK_CONTEXT_PAGES`（10）页 `PR_CHECK_CONTEXTS_PAGE_QUERY`。在 [pages.ts](../../../../plugins/github/src/server/pages.ts) 中，`inbox.detail` 还会额外串行等待 `agent.sessions(account, pr)` 后才返回。
- **只读路径重复拉起鉴权子进程：** [SurfacePublication.ts](../../../../src/main/services/plugins/SurfacePublication.ts) 在每次 `queryPage` 前后都执行 `revalidate(signal)`（即 `identify(signal, undefined, true)`）；[surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx) 的 `identity` 忽略 `refresh` 并总是执行 `getAuthStatus(signal, true)`（`gh --version` + `gh auth status`）与 `getPrArtifactCredential`（`staleTime: 0`，`gh auth token`）。此外，[GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx) 与 [GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx) 在 `readPage` 已返回 `{ account, host }` 的情况下，仍在首屏额外串行调用 `client.auth.status({})`（且 `pages.ts` 同样传了 `force = true`）。
- **Artifacts 在切标签与心跳时重置：** [PageActions.ts](../../../../src/main/services/plugins/PageActions.ts) 每 60 秒推送一次失效心跳，任意页面写操作也会触发 `onInvalidate`。[GitHubPrArtifactsTab.tsx](../../../../plugins/github/src/ui/GitHubPrArtifactsTab.tsx) 通过 `usePageInvalidation(() => setReload(v => v + 1))` 订阅并在每次 `<Activity>` 恢复或重载时执行 `setVerifiedKey(undefined)` + `setStatus('loading')`，即便服务端缓存命中也会把已展示的报告闪回加载中。
- **行内评审漏渲染与 Diff 外观割裂：** [GitHubPrCodeTab.tsx](../../../../plugins/github/src/ui/GitHubPrCodeTab.tsx) 遍历 `detail.reviewThreads` 收集 `orphans` 时漏掉了命中 diff 行的 `pushAnnotation` 调用，且为每个文件包裹了带阴影的圆角卡片，偏离了宿主 [DiffFileSection.tsx](../../../../src/renderer/components/diff/DiffFileSection.tsx) 的扁平分隔线分段与 [FileCommentBox.tsx](../../../../src/renderer/components/FileCommentBox.tsx) 风格；[GitHubPrRightPanel.tsx](../../../../plugins/github/src/ui/GitHubPrRightPanel.tsx) 仍使用 [PinnedChanges.tsx](../../../../plugins/github/src/ui/PinnedChanges.tsx) 而非 `@cherrystudio/ui/diff` 的 [PatchDiff](../../../../packages/ui/src/diff.tsx)；[prReviewLogic.ts](../../../../plugins/github/src/ui/prReviewLogic.ts) 的 `buildConversation` 缺少 `commits` 且过滤了无正文的审批记录。
- **与现有决策的对账关系：**
  - [Git 与 GitHub 插件](../../implemented/feature/2026-12-03-git-github-plugins.md) — 部分替代：用统一的 `概览 | 代码 | 产物` 结构、单处 Hover CI 展示、单轴时间线以及代码与评审合一标签替代原有 5 标签 PR 右侧面板（含独立检查与评审标签），同时保留 GitHub 鉴权隔离、写前校验、创建 PR 与 Agent 交接边界。
  - [宿主差异审阅表面](../../implemented/architecture/2026-12-15-host-diff-surface.md) — 持续有效并扩展：维持宿主对 `StyledDiffView` / `DiffReviewPanel` 的所有权及插件仅通过 `@cherrystudio/ui/diff` `PatchDiff` 渲染差异（`plugins/github` 零直接 `@pierre/diffs` 导入），扩展 `PatchDiff` 参数与外框视觉一致性使 PR Diff 与宿主完全一致。
  - [在两处审阅视图中读取 GitHub PR 产物](../../implemented/feature/2026-12-26-github-pr-artifacts.md) — 持续有效并细化：保留凭据隔离缓存、按需加载、2 分钟新鲜度、手动立即刷新、HTML 沙箱 CSP 与部分失败处理，细化 WebView 表现层为同一凭据与修订下的 SWR 稳定展示，避免切标签和无关失效清空已加载结果。
  - [宿主插槽与 WebView 中的外部插件 UI](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md) — 持续有效：保持隔离 WebView 执行模型、服务端校验后进入活跃输入框的 `quote` 审批链路以及账号/凭据变更撤回语义。
  - [服务端查询契约](../../implemented/architecture/2026-12-30-github-server-queries.md) — 持续有效并扩展：保留 `ctx.query` 所有权、按资源精确失效与作用域订阅，将单体 PR/Issue 详情拆分为独立查询切片（`pr.overview`、`pr.timeline`、`pr.checks`、`pr.files`、`issues.overview`、`issues.comments`）。
  - [官方插件单一 WebView 入口](../../implemented/simplification/2026-12-30-official-plugin-page-entry.md) — 持续有效：单一 `apps/index.html` 入口与路由分发不变。

## 限界上下文与领域模型

| 概念 | 身份与生命周期 | 职责 |
| --- | --- | --- |
| PR 种子投影（PR Seed） | 从服务端 `ctx.query` 缓存同步读取（`detail`）或列表行获取（`inbox`）的 `(host, owner, repo, number)` | 0 ms 立即渲染页面壳、Hero 标题、状态、分支名、增删行数与标签，零网络阻塞。 |
| PR 核心概览切片（`pr.overview`） | `ctx.query` 中的 `(host, identity, owner, repo, number, 'overview')` | 返回权威 PR 元信息、权限、可合并状态、`baseRefOid`/`headRefOid`、正文 `body`、评审人、标签、CI 聚合计数（不分页）以及各区计数徽标。 |
| PR 活动时间线切片（`pr.timeline`） | `ctx.query` 中的 `(host, identity, owner, repo, number, 'timeline')` | 返回 `commits`、`reviews`（含无正文审批决策）、`comments` 与 `reviewThreads`，驱动单轴时间线与代码行内注解。 |
| PR 检查明细切片（`pr.checks`） | `ctx.query` 中的 `(host, identity, owner, repo, number, 'checks')` | 仅在用户 Hover/打开 CI 浮层时按需拉取检查项明细及分页（存在失败项时可后台预取第一页）。 |
| PR 代码与评审切片（`inbox.diff` + `pr.files`） | `ctx.query` 中的 `(host, identity, owner, repo, number, revision)` | 仅在用户切换到「代码」标签时按需并发拉取 Unified Diff 与分页文件 `viewerViewedState`。 |
| 页内对比快照（Page-Scoped Comparison） | 驻留在 `pages.ts` 页内闭包的 `(owner, repo, number) -> ReviewComparison` 映射 | 在 `inbox.diff` 加载时缓存服务端解析出的 `reviewFiles` 行映射，供 `quoteReview` 校验行号与可选评论，无需在 `readPage` 预拉 Diff。 |
| 单处 Hover CI 入口 | 位于概览「状态决策卡」的唯一检查行及其悬停/聚焦/点击浮层 | 作为 PR 详情中展示 CI 的唯一入口（取消独立「检查」标签，去掉重复胶囊与概览区块）。 |
| 双目标代码行内评论 | 锚定在 `PatchDiff` 中 `(path, side, startLine, line, commitOid)` 的行内草稿 | 在同一宿主风格行内评论框中提供两个明确动作：将代码引用 + 可选评论「发送到输入框」（`quote`），或「发送到 GitHub」（单条评论 / 加入待提交评审）。 |
| Issue 概览与评论切片（`issues.overview`、`issues.comments`） | `ctx.query` 中的 `(host, identity, owner, repo, number, 'overview' | 'comments', cursor?)` | 分离 Issue 正文与分页评论；`commentsCount === 0` 或评论数较少（`<= 15`）时跳过额外请求，长贴支持游标分页。 |
| Artifacts SWR 视图态 | `GitHubPrArtifactsTab` 内按 `(credential, host, owner, repo, number, headRefOid)` 维护的快照 | 在切标签和后台校验期间保持已验证的产物列表可见，仅在凭据变化、提交变化或切换 PR 时清除。 |

## 所有权与边界

| 负责人 | 职责 |
| --- | --- |
| 主进程宿主（[SurfacePublication.ts](../../../../src/main/services/plugins/SurfacePublication.ts)、[PageActions.ts](../../../../src/main/services/plugins/PageActions.ts)） | 只读 `queryPage` 身份检查传入 `refresh = false`，写操作 `decide`/`invoke` 保持 `refresh = true`；继续执行 `quote` 确认与会话输入框投递。 |
| `@cherrystudio/ui/diff`（[diff.tsx](../../../../packages/ui/src/diff.tsx)） | 拥有共享 `PatchDiff` 渲染、主题 Token、行号槽 `+` 样式，并补齐 `formatUnmodifiedLines`、`fontSize`、`lineHeight`、`diffIndicators` 与宿主 [StyledDiffView.tsx](../../../../src/renderer/components/diff/StyledDiffView.tsx) 对齐。 |
| GitHub 插件服务端（[surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx)、[pages.ts](../../../../plugins/github/src/server/pages.ts)、[githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts)、[githubQueries.ts](../../../../plugins/github/src/server/githubQueries.ts)、[reviewDraft.ts](../../../../plugins/github/src/server/reviewDraft.ts)） | 负责身份与鉴权缓存、分片 GraphQL 加载器、按切片精准失效、同步种子读取、页内 `comparisons` 快照绑定与 `quoteReview`（含可选评论）校验，以及 [pageCalls.ts](../../../../plugins/github/src/pageCalls.ts) 中 `detail` 路由的细粒度权限控制。 |
| GitHub 插件 WebView UI（`plugins/github/src/ui/`） | 拥有共享 `GitHubPrDetailView`（供 `GitHubPrRightPanel` 与 `GitHubPrInboxPage` 共用）、`GitHubPrStatusCard`（含唯一 Hover CI 浮层）、`GitHubPrTimeline`、统一 `GitHubPrCodeTab`（宿主同款扁平 Diff + 内联评审线程 + 双按钮行内评论框）、SWR 版 `GitHubPrArtifactsTab` 以及对齐后的 `GitHubIssuesPage`。 |

## 不变量

1. **`readPage` 绝不阻塞在全量 Diff 或重分页数据上。** 打开 `route === 'detail'` 时，首屏模型返回前不得等待 unified diff、文件分页、检查分页或 PR 产物。
2. **只读路径复用温缓存，写路径始终校验实时身份。** 只读 `queryPage` 调用向 `identity()` 传递 `refresh = false` 并复用有界鉴权/版本缓存；所有写操作（`decide` / `invoke`）与显式刷新仍强制执行实时身份与凭据校验（`refresh = true`）。
3. **服务端校验 `quoteReview` 安全边界不降级。** `quoteReview` 绝不信任 WebView 传入的任意代码文本或行号，严格依据当前页在 `inbox.diff` 时缓存的服务端 `ReviewComparison` 校验 `(file, side, start, end)`，并限制可选 `comment` 长度以确保总预览不超过 `pageActionPreviewLimit`。
4. **CI 有且仅有一处 Hover 展示入口，不设独立标签。** `GitHubPrRightPanel` 与 `GitHubPrInboxPage` 均不得渲染独立的「检查」标签或在多处重复渲染 CI 摘要；CI 仅位于状态决策卡的检查行，通过悬停/聚焦/点击浮层展示明细。
5. **Artifacts 不跨凭据泄漏，也不因无关事件闪回加载中。** 在同一 `(credential, host, owner, repo, number, headRefOid)` 已挂载且通过校验期间，60 秒心跳或发表无关 PR 评论不得清空已渲染的产物快照；从 `<Activity>` 隐藏态重新进入时，内存保留快照但先隐藏内容直至实时合并的凭据检查确认当前 CLI 凭据有效，任何凭据变更、凭据探测失败或 `headRefOid` 变化均立即隐藏旧快照。
6. **`plugins/github` 零直接 `@pierre/diffs` 导入且与宿主 Diff 视觉一致。** `detail` 与 `inbox` 全部通过 `@cherrystudio/ui/diff` 的 `PatchDiff` 配合宿主 [DiffFileSection.tsx](../../../../src/renderer/components/diff/DiffFileSection.tsx) 同款扁平 `border-b` 文件分段渲染，移除 [PinnedChanges.tsx](../../../../plugins/github/src/ui/PinnedChanges.tsx)。
7. **锚定在当前 Diff 中的评审线程全部内联渲染并与时间线联动。** 命中当前 diff 的 `(path, line, side)` 线程以 `PatchDiff` 行注解呈现；无法锚定/已过期的线程归入顶部可折叠条；在时间线点击评审线程链接可直接切到「代码」标签并滚动定位到对应行。
8. **双目标行内评论遵守会话作用域约束。** 「发送到输入框」仅在存在活跃宿主会话作用域时可用（如 `route === 'detail'`，或存在关联会话兜底）；「发送到 GitHub」在 `detail` 与 `inbox` 中均支持直接发单条评论与加入待提交评审两种模式。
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
| 「发送到 GitHub」发送单条评论或评审失败 | 保留行内评论框（或 `reviewDraftStore`）中的用户输入草稿并弹出错误提示。 | 用户可继续修改或直接重试，不丢失内容。 |
| 查看 `Artifacts` 期间 `gh` CLI 凭据发生切换 | 凭据探测抛出 `PR_ARTIFACT_CREDENTIAL_CHANGED`；UI 立即隐藏旧账号报告并提示刷新/重新登录。 | 刷新或页面重新校验后加载新凭据下的报告。 |
| Issue 无评论或超过 100 条评论 | `commentsCount === 0` 时直接跳过 `issues.comments`（`<= 15` 条内联返回）；超长贴正文先行渲染，评论按游标分页加载。 | 点击加载更多仅拉取下一页评论，不重拉正文。 |

## 可证伪假设与重审条件

- **4 个 PR 切片（`overview`、`timeline`、`checks`、`files`+`diff`）在首屏体验与 `gh` 子进程开销间达到最优平衡。** 在冷/热缓存及小 PR 与百文件/百检查大 PR 下对比改造前后的首屏内容出现时间与总 `gh` 进程数；若在 Windows 等高进程启动成本环境下并发两次 GraphQL（`overview` + `timeline`）导致小 PR 总耗时劣化，应重审切片粒度（如小讨论量内联或评估在主进程改用直连已鉴权 HTTP 请求 GraphQL）。
- **单处 Hover/点击固定 CI 浮层足以覆盖日志查看与 Agent 修复。** 若存在几十个失败任务的大 PR 用户频繁需要在 Cherry 内做全屏日志搜索或多任务对比，再评估增加可按需展开的详情抽屉。
- **只读路径 `identify(signal, false)` 配合 30 秒鉴权缓存不会掩盖真实账号切换。** 若只读期间切换 CLI 账号造成超过一次刷新周期的陈旧展示，应核查失效路径；所有写操作仍强制 `refresh = true`，且手动刷新与 `viewerLogin` 不一致会立即触发重置。

## 考虑过的替代方案

1. **引入自动计算骨架屏的第三方库（如 `boneyard-js` 或 `react-zero-skeleton`）。** 否决：`boneyard-js` 需要构建期 Playwright 采集隔离 Electron 协议和任意拖拽宽度下的 DOM 快照，维护成本远高于收益；运行时 Fiber/DOM 骨架库会增大单文件 WebView 包体并带来 React 19 兼容风险。PR/Issue 详情中固定结构区由种子和状态卡承接，仅正文和评论区需要约 30 行现有 `@cherrystudio/ui` `<Skeleton>` 占位。
2. **为了 `quoteReview` 继续在 `detail` `readPage` 中预拉 Diff。** 否决：下载并解析最高 512 KiB Diff 是打开 PR 侧栏的最大首屏阻塞；将对比快照存入 `pages.ts` 页内闭包即可保持同等服务端校验强度，同时让「代码」标签彻底按需加载。
3. **保留独立的「检查」标签与多处 CI 摘要。** 否决：同一信息在顶栏胶囊、概览区块、检查标签三处重复既分散视觉重心又诱导提前拉取检查分页；收敛到状态决策卡单处 Hover/固定浮层后，顶栏保持极简（`概览 | 代码 | 产物`）且明细完全按需加载。
4. **不修复 `SurfacePublication` 只读鉴权强刷，直接在前端拆分多个并发请求。** 否决：当前每次 `queryPage` 前后都跑两次 `identify(refresh = true)`（`gh --version` + `gh auth status` + `gh auth token`），直接拆细会让子进程数翻倍、冷启动反而变慢。
5. **继续为侧栏保留 `PinnedChanges.tsx`、为 Inbox 保留 `GitHubPrCodeTab.tsx`。** 否决：两套代码造成维护分裂，侧栏缺少语法高亮与行内评审渲染，且与宿主 Diff 面板体验不一致。

## 提案

在本 Spec 之上分 3 个叠栈实现 PR 推进：

### 第 1 层：只读鉴权缓存与 Artifacts SWR 防误刷

1. **宿主只读重验降频（[SurfacePublication.ts](../../../../src/main/services/plugins/SurfacePublication.ts)）：** 保持 `identify(signal, starting?, refresh = true)` 默认 fail-closed，打开新账号作用域页面时先执行一次实时身份校验（`refresh = true`），仅在后续只读 `queryPage` 路径传入 `refresh = false`；写操作 `decide`/`invoke` 与显式刷新保持 `refresh = true`。
2. **GitHub 鉴权与凭据缓存（[surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx)、[githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts)、[GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx)、[GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx)）：**
   - `identity(signal, refresh)` 将 `refresh` 透传给 `observe(signal, host, refresh)`，首次打开完成实时校验后只读请求复用 30 秒 `AUTH_CACHE_TTL_MS`。
   - 按解析后的可执行文件路径缓存 `gh --version`。
   - 将产物实时授权与普通只读身份缓存分离：`readArtifactCredential` 保持实时探测（`staleTime: 0`，合并并发在途探测），且 `revoke()` 撤回账号时立即清除缓存凭据状态。
   - 去掉 `inbox` 与 `issues` 首屏在列表查询前多余的 `client.auth.status({})` 串行往返，直接基于 `readPage` 实时校验后返回的 `{ account, host }` 启动首屏列表。
3. **Artifacts SWR 稳定展示（[GitHubPrArtifactsTab.tsx](../../../../plugins/github/src/ui/GitHubPrArtifactsTab.tsx)）：**
   - 已挂载且通过校验时，对具有合法 40 位 `headRefOid` 的同一 PR 在 60 秒心跳与无关 PR 评论失效期间保持已验证快照可见，避免闪回加载中。
   - 从 `<Activity>` 隐藏态恢复时，内存保留快照但暂不展示内容，待实时 `artifactCredential` 探测确认当前凭据一致后重新绑定服务端活跃 reports 订阅（服务端 2 分钟内直接命中缓存），确保首次点击手动刷新立即回源；凭据变化、凭据探测失败或 `headRefOid` 变化立即隐藏旧快照，未知修订跳过新鲜度缓存。

### 第 2 层：后端数据分片、`detail` 壳子秒开与页内 `quoteReview`

4. **PR 与 Issue 分片 RPC（[rpcContract.ts](../../../../plugins/github/src/server/rpcContract.ts)、[pageContract.ts](../../../../plugins/github/src/server/pageContract.ts)、[pageCalls.ts](../../../../plugins/github/src/pageCalls.ts)、[githubAdapter.ts](../../../../plugins/github/src/server/githubAdapter.ts)、[githubQueries.ts](../../../../plugins/github/src/server/githubQueries.ts)）：**
   - 将 `REPO_PR_DETAIL_QUERY` 拆分为 `pr.overview`、`pr.timeline`、`pr.checks` 与 `pr.files`，在 `ctx.query` 与 `affectsItem` 中独立建键与失效。
   - 将 `getRepoIssueDetail` 拆分为 `issues.overview`（`<= 15` 条评论时内联返回）与游标分页的 `issues.comments`。
   - 将 `agent.sessions` 拆为独立异步查询，不再阻塞 `inbox.detail` 返回。
   - 在 `pageCalls.ts` 中向 `detail` 路由开放 `inbox.diff`、`pr.files`、`inbox.setFileViewed`、`inbox.editComment` 与 `inbox.react`，继续由 `pages.ts` 的 `requestedItem` 严格校验目标。
5. **`detail` 壳子秒开、最小壳子消费方与扩展 `quoteReview`（[surfaces.tsx](../../../../plugins/github/src/server/surfaces.tsx)、[pages.ts](../../../../plugins/github/src/server/pages.ts)、[reviewDraft.ts](../../../../plugins/github/src/server/reviewDraft.ts)、[review.ts](../../../../plugins/github/src/review.ts)、[GitHubApp.tsx](../../../../plugins/github/src/ui/GitHubApp.tsx)、[GitHubPrRightPanel.tsx](../../../../plugins/github/src/ui/GitHubPrRightPanel.tsx)）：**
   - `route === 'detail'` 的 `readPage` 立即返回 `{ labels, host, owner, repo, number, seed?, prDefaultMergeMethod }`（通过同步 `peekPullRequestSeed` 读取 `ctx.query` 已有摘要），不再等待完整详情与 Diff。
   - 在第 2 层同步更新 `GitHubApp.tsx` 路由判别（`'owner' in data && 'repo' in data && 'number' in data`）与 `GitHubPrRightPanel.tsx` 最小壳子消费逻辑，使新页面模型在第 3 层统一视觉重构前即可独立运行。
   - 仅在 `detail` 路由的 `pages.ts` 页内闭包缓存 `inbox.diff` 解析出的 `ReviewComparison`，供 `quoteReview` 校验。
   - 扩展 `quoteReview` / `quotePreview` 支持可选且长度受限的 `comment?: string`，将行内代码引用与用户评论一并送入宿主聊天输入框。

### 第 3 层：统一 PR/Issue 详情布局、单处 Hover CI、单轴时间线与宿主同款代码评审页

6. **`@cherrystudio/ui/diff` 宿主样式对齐（[packages/ui/src/diff.tsx](../../../../packages/ui/src/diff.tsx)）：**
   - 为 `PatchDiff` 补充可选 `formatUnmodifiedLines`、`fontSize`、`lineHeight` 与 `diffIndicators` 属性，使其与宿主 [StyledDiffView.tsx](../../../../src/renderer/components/diff/StyledDiffView.tsx) 渲染一致。
7. **统一 PR 详情视图与概览重心（`plugins/github/src/ui/`）：**
   - 新增共享 `GitHubPrDetailView`、`GitHubPrStatusCard` 与 `GitHubPrTimeline`，由 [GitHubPrRightPanel.tsx](../../../../plugins/github/src/ui/GitHubPrRightPanel.tsx) 与 [GitHubPrInboxPage.tsx](../../../../plugins/github/src/ui/GitHubPrInboxPage.tsx) 共用，并借 `@container` 自适应窄宽容器。
   - 顶栏收敛为 `概览 | 代码 (+N -M) | 产物` + 评论定位锚点 + 自适应主按钮。
   - `GitHubPrStatusCard` 聚合状态/冲突、评审人、标签与**唯一的 Hover/聚焦/点击 CI 检查行**（展示迷你分段进度条，浮层按需加载 `pr.checks` 明细、日志展开与 Agent 修复）；移除 `GitHubPrChecksTab`、`GitHubPrChecksSection` 及顶栏重复的 `GitHubPrChecksPill`。
   - `GitHubPrTimeline` 以 GitHub 官网式单轴竖线合并 `commits`、`reviews`（含无正文审批状态）、`comments` 与可跳转代码行的 `reviewThreads` 摘要，支持筛选、搜索、排序与单层扁平展示。
   - 将 `GitHubPrArtifactsTab` 调整为扁平分隔线折叠列表，去除多层嵌套卡片。
8. **代码与 Review 合一标签及双按钮行内评论（[GitHubPrCodeTab.tsx](../../../../plugins/github/src/ui/GitHubPrCodeTab.tsx)）：**
   - 删除 [PinnedChanges.tsx](../../../../plugins/github/src/ui/PinnedChanges.tsx)，`detail` 与 `inbox` 共用 `GitHubPrCodeTab`。
   - 修复漏写 `pushAnnotation` 的 Bug，让命中 Diff 的 `reviewThreads` 直接渲染在对应代码行下方，采用单层扁平样式，支持回复、Resolve、编辑、Reactions 与 Agent 交接。
   - 文件分段对齐宿主 [DiffFileSection.tsx](../../../../src/renderer/components/diff/DiffFileSection.tsx)（扁平 `border-b`、同款文件头与 `Reviewed` 轻绿胶囊、按 `672px` 断点响应式展示文件树）。
   - 行内评论框对齐宿主 [FileCommentBox.tsx](../../../../src/renderer/components/FileCommentBox.tsx) 视觉并提供双按钮：**「发送到输入框」**（支持空正文纯引用，会话内走 `propose` -> `quoteReview`，Inbox 中降级为复制引用/关联会话）与**「发送到 GitHub」**（默认发单条行内评论，下拉可加入待提交评审草稿）。
9. **Issue Page 布局对齐（[GitHubIssuesPage.tsx](../../../../plugins/github/src/ui/GitHubIssuesPage.tsx)）：**
   - 右侧详情同步升级为极简顶栏 + 0 ms Hero 标题 + 2 行紧凑属性卡（指派人/标签）+ 扁平描述 + 单轴分页评论流与底部评论框；以区块级 `<Skeleton>` 替代整页 Ghost 切换。
   - 同步更新 `plugins/github/src/locales/*.json` 全部语言文案。

## 兼容性与迁移

- **零 SQLite 迁移与零插件清单破坏性变更：** 所有新分片均复用现有 `ctx.query` 与 `pageContract` 通道，不新增数据库表，也不改变包签名或清单 Schema。
- **保留既有调用方兼容：** 供 MCP、Agent 上下文或既有测试使用的 `pr.detail` / `inbox.detail` 接口保持可用或在内部复用底层分片加载器，平滑过渡。
- **叠栈渐进交付：** 第 1 层（鉴权缓存 + Artifacts SWR）-> 第 2 层（后端分片 + `detail` 壳子秒开 + 页内 `quoteReview`）-> 第 3 层（统一 PR/Issue 布局 + 单处 Hover CI + 单轴时间线 + 宿主同款 Diff 与双按钮行内评论）。仅在最终一层累计覆盖全部 AC 时将本 Spec 迁移至 `implemented/`。

## 验收标准

- AC1 — 只读 `queryPage` 调用向 `identity()` 传递 `refresh = false`，写操作确认（`decide`/`invoke`）保持 `refresh = true`，且打开 Inbox 或 Issues 首屏在发起列表请求前不产生冗余 `auth.status` 往返。（verification: unit）
- AC2 — 在 `GitHubPrArtifactsTab` 打开产物列表后，60 秒宿主失效心跳或发表无关 PR 评论均保留已验证的报告视图不闪回加载中；从 `<Activity>` 隐藏态恢复时先暂隐内容待实时合并凭据检查通过后再展示并重新绑定活跃服务端订阅（缓存窗口内外部切换 CLI 凭据、凭据探测失败或 `headRefOid` 变化均立即隐藏旧视图），首次手动刷新即回源拉取，未知修订跳过新鲜度缓存。（verification: renderer）
- AC3 — 打开会话 PR 侧栏（`route === 'detail'`）时，`readPage` 立即返回并渲染页面壳与 Hero 标题，不拉取 unified diff、文件分页或检查分页；切到「代码」标签时按需拉取 Diff 与文件已阅状态并在服务端页内闭包记录 `ReviewComparison` 快照。（verification: unit）
- AC4 — 在会话侧栏或 PR Inbox 打开 PR 时，`pr.overview` 与 `pr.timeline` 独立加载，使状态决策卡与正文描述无需等待活动评论、评审线程、检查分页或代码 Diff 即可渲染；`agent.sessions` 异步加载不阻塞 PR 概览返回。（verification: unit）
- AC5 — 打开 Issue 时立即用列表种子渲染 Hero 标题，`issues.overview` 与长评论列表独立加载，`commentsCount === 0` 时跳过额外评论请求，超 100 条评论可通过 `issues.comments` 游标分页加载。（verification: unit）
- AC6 — PR 详情仅在状态决策卡的检查行一处展示 CI（含聚合进度条），仅在 Hover/聚焦/点击其浮层时按需展示检查明细、可展开日志与 Agent 修复入口，不再存在独立「检查」标签或重复的 CI 胶囊/区块。（verification: renderer）
- AC7 — PR「概览」活动区以 GitHub 官网式单轴竖线时间线合并展示 commits、reviews（含无正文审批记录）、comments 与可点击跳转到「代码」标签对应行的评审线程摘要，无多层嵌套边框卡片。（verification: renderer）
- AC8 — 会话 PR 侧栏（`detail`）与 PR Inbox（`inbox`）均通过 `@cherrystudio/ui/diff` 的 `PatchDiff` 配合宿主同款扁平 `DiffFileSection` 外观渲染 PR Diff（移除 `PinnedChanges.tsx`），锚定在 Diff 中的 `reviewThreads` 内联渲染到对应代码行下，未锚定线程收于顶部折叠条。（verification: renderer）
- AC9 — 在「代码」标签点击 Diff 行号 `+` 展开宿主风格行内评论框并提供双按钮：「发送到输入框」经服务端 `quoteReview` 校验行范围与可选评论后填入 `detail` 会话输入框（Inbox 中优雅降级），「发送到 GitHub」支持直接提交单条行内评论或加入待提交评审草稿。（verification: Electron）
- AC10 — 通过可对比的前后性能基准与浅/深色 UI 截图验证 PR 详情首屏显著提速、`detail` 首屏无 Diff 阻塞、PR Diff 与宿主 Diff 视觉一致，且 PR 侧栏、PR Inbox 与 Issues 无视觉回归。（verification: Electron）

## 风险

- **冷启动并发拉起多个 `gh` 子进程：** 并发请求 `pr.overview` 与 `pr.timeline` 会同时启动两个 `gh api graphql` 进程；若在 Windows 等平台上进程启动开销盖过小 PR 的服务端查询节省，需依据实测基准调整切片合并策略或评估主进程直连已鉴权 HTTP。
- **大型 CI 套件下的 Hover 浮层体验：** 将 CI 明细完全收敛进 Hover 浮层后，面对几十个检查或长失败日志可能显得局促；浮层必须支持点击固定、滚动列表、失败优先排序与浮层内稳定展开日志，防止鼠标微移导致误关闭。
- **「发送到输入框」的审批打断感：** 在 `route === 'detail'` 下「发送到输入框」复用宿主既有 `quote` 审批弹窗（`PageActions.propose`）；实现评审时需确保确认预览清晰呈现代码行范围与用户行内评论且不遮挡目标代码行。
- **force-push 后的 Diff 快照漂移：** 由于 `inbox.diff` 在 `pr.overview` 之后按需加载，期间发生 force-push 可能导致 `headRefOid` 前进；服务端必须固定 `baseRefOid...headRefOid` 对比，并在过期时展示明确提示，防止行内评论或代码引用错位到新提交。
