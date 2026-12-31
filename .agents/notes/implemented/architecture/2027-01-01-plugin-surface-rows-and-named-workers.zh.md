# Agent Note: 结构化插件概览行与解耦槽位的命名 Worker 视图

Status: implemented

[English](2027-01-01-plugin-surface-rows-and-named-workers.md) | 中文

## 问题

插件开发者在构建桌面端集成时，曾受制于 Cherry Studio 插槽架构里的两处结构性僵硬：

1. **宿主外壳（Chrome）泄漏进了通用 GenUI 文档。** 一个希望在会话概览中呈现单行可点击入口（带图标、标题、副标题、右侧统计值、悬停预览和紧凑快捷菜单，如 Git 的变更摘要行）的插件，此前必须启用 `summaryInline`、绕过 `OverviewSection`，并用通用 `ui.Row`、`ui.Button`、`ui.Icon`、`ui.Text` 手工拼出一条“长得像概览行”的 UI。由于插件无法跟踪宿主私有间距与字号类，该行与相邻宿主行在间距（`4px` 对比 `8px`）、字号（`text-xs` 对比 `text-[13px]`）及图标描边（`2px` 对比 `1.5px`）上发生漂移。
2. **交互式 Web Worker 被硬编码锁死在两个 UI 槽位名上。** [workerSlots.ts](../../../../packages/agent-plugin-format/src/workerSlots.ts) 曾把 `['summary', 'header']` 直接焊死进包清单 Schema、归档文件路径、签名能力摘要顺序、快照结构（`viewProps.summary` / `viewProps.header`）以及主进程与渲染进程路由。每当需要为其他宿主挂载点（如 `settings.section`）开放 Worker，或同一插件想在同一位置贡献两个独立交互区块时，都不得不联动修改归档格式、SDK、签名摘要和宿主发布链路。

## 当前行为与证据

- **共享紧凑概览行规范与结构化 `summaryRow` 契约。** `@cherrystudio/ui` 的 [Item](../../../../packages/ui/src/components/primitives/item.tsx) 原语现已提供 `size="compact"`（`itemVariants`）与 `ItemMedia variant="icon-compact"`，固化了 `min-h-7`、`px-3` 外边距（`12px` 内容缩进 / `13px` 含边框缩进）、`gap-2`（`8px`）与 `14px` / `1.5` 描边弱化图标。[OverviewSection](../../../../src/renderer/pages/agents/components/AgentRightPane/OverviewSection.tsx)、[AgentSessionDetailsSections](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionDetailsSections.tsx) 中的工作区行、宿主兜底组件 [AgentSessionChangesSummary](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionChangesSummary.tsx) 以及 [PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx) 渲染的插件 `summaryRow` 均共用同一视觉规范。官方 Git 插件（[changesSummary.tsx](../../../../plugins/vcs/src/server/changesSummary.tsx)）已迁移至 `summaryRow`，在浅色与深色主题下与相邻概览行像素级对齐。
- **与槽位解耦的 `workers.protocol = 2` 与宿主 `PLACEMENT_POLICIES`。** [extension.ts](../../../../packages/agent-plugin-format/src/extension.ts)、[archive.ts](../../../../packages/agent-plugin-format/src/archive.ts)、[manifest.ts](../../../../packages/agent-plugin-format/src/manifest.ts) 与 [trust.ts](../../../../src/main/features/plugins/package/official/trust.ts) 同时支持 `protocol = 1`（旧版 `{ summary, header }` 且 v1 能力摘要逐字节不变）和 `protocol = 2`（`./com.cherryai.studio/workers/<viewId>.mjs` 下的命名 `views[]` 与按 `id` 排序的摘要）。宿主挂载点规则集中定义在 [surfacePlacements.ts](../../../../src/shared/utils/surfacePlacements.ts)，而 [SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts)、[surfaceBindings](../../../../src/main/services/plugins/surfaceBindings.ts)、[SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts)、[PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx)、[SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx) 与 [surfaceModule](../../../../src/renderer/components/plugins/surfaceModule.tsx) 已按 `contributionId` 路由并执行 `PLACEMENT_POLICIES`。官方 GitHub 插件（[plugins/github](../../../../plugins/github/plugin.json)）已在 `workers.protocol = 2`（`viewId: 'pr-review-list'`）下运行 `ReviewSummary.tsx`。
- **与现有架构决策的对账关系：**
  - [插槽 Web Worker](./2026-12-27-plugin-slot-web-worker.md) — 部分替代：`workers.protocol = 2` 用不绑定槽位名的命名 Worker 视图替代按 `summary`/`header` 建键的打包与路由，同时保留验签官方包准入、单包 512 KiB 上限、单渲染进程最多 8 个 Worker、静态降级以及代次/挂载隔离。
  - [GenUI 实时视图](./2026-12-27-gen-ui-live-views.md) — 持续有效：React 根复用、单去向手势分发、帧体积上限与局部状态隔离保持不变。
  - [插件插槽中的 GenUI 宿主布局约束](./2026-12-31-gen-ui-slot-layout.md) — 部分替代：`badge`、`inline`、`flow` 布局继续服务 GenUI 画布与旧版 `summaryInline` 兼容，而结构化 `summaryRow` / `row` 贡献把概览行外壳收回宿主 `@cherrystudio/ui` 原语。
  - [插件插槽交互](./2026-12-31-plugin-slot-interactions.md) 与 [独立仓库插件开发与发布](./2026-12-31-plugin-authoring-and-publication.md) — 持续有效：命令与动作校验、草稿保留以及 CLI/注册表/宿主共用校验器保持权威，并已覆盖 `contributionId` 通道与 `workers.protocol = 2`。

## 限界上下文与领域模型

本架构将原本揉进同一个槽位枚举的三个正交概念彻底拆开：

| 概念 | 身份与生命周期 | 职责 |
| --- | --- | --- |
| 挂载点（Placement） | 宿主拥有的稳定位置 ID（`agent.session.badge`、`agent.overview`、`agent.header`、`settings.section`） | 决定可接受哪些展示形态、是否允许运行交互 Worker，以及对应的宿主外壳样式规范。 |
| 表面贡献（Surface Contribution） | 插件服务端在 `setup(ctx)` 中注册的 `(pluginId, generation, contributionId)` | 声明 `placement`、`kind`（`row`、`section`、`badge`、`action`、`canvas`）、可选 `replaces` 与可选 `viewId`。同一插件在同一挂载点下可注册多个独立贡献。 |
| 命名 Worker 视图（Named Worker View） | 已验签包清单中声明的 `(pluginId, generation, viewId)`（`workers.protocol = 2`） | 自包含浏览器 Web Worker 产物（`./com.cherryai.studio/workers/<viewId>.mjs`），根据可序列化 props 计算 GenUI 帧，与挂载点名称无关。 |
| 结构化概览行（Structured Surface Row） | 宿主拥有的单行概览投影（`icon`、`title`、`subtitle`、`trailing`、`actionRef`、`hint`、`menu`） | 只携带语义字段；边距、图标槽、间距、字号、悬停态、提示浮层和紧凑菜单均由宿主通过 `@cherrystudio/ui` 渲染。 |
| 挂载点策略（Placement Policy） | 宿主侧按 `placement` 索引的静态规则表（`PLACEMENT_POLICIES`） | 统一规定每个位置允许的 `kind` 和 `allowWorker`，宿主新增挂载点时无需改动包格式或重签。 |

## 所有权与边界

| 负责人 | 职责 |
| --- | --- |
| `@cherrystudio/ui` | 拥有桌面端紧凑行原语（`Item size="compact"`、`ItemMedia variant="icon-compact"` 及导出的 `itemVariants` / `itemMediaVariants`）与共享 `Icon` 规范，使宿主行、兜底行与结构化插件行共用单一视觉来源。 |
| `@cherrystudio/agent-plugin-format` 与 `@cherrystudio/plugin-cli` | 同时校验 `workers.protocol = 1`（旧版 `{ summary, header }`）与 `workers.protocol = 2`（命名 `views[]`）归档，执行路径前缀、单文件体积与数量上限检查，并生成不依赖 UI 槽位名的规范能力输入。 |
| `@cherrystudio/protocol` 与 `@cherrystudio/plugin-sdk` | 定义强类型的 `SurfaceRowData`、`SurfacePlacement`、`SurfaceContributionKind`、`SurfacePlacementContribution`、`SurfaceContributionSnapshotData` 与 `SurfaceChannel` 契约；不暴露宿主 CSS 类或原始 DOM 属性。 |
| 主进程（[SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts)、[trust.ts](../../../../src/main/features/plugins/package/official/trust.ts)、[runtime.ts](../../../../src/main/features/plugins/package/official/runtime.ts)） | 按 `viewId` 准入已验签的 Worker 产物、按协议版本计算能力摘要、执行宿主 `PLACEMENT_POLICIES`、按 `contributionId` 与版本校验绑定，并剥离不被允许的 `viewProps`。 |
| 渲染进程宿主（[PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx)、[SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx)、[surfaceModule](../../../../src/renderer/components/plugins/surfaceModule.tsx)、[OverviewSection](../../../../src/renderer/pages/agents/components/AgentRightPane/OverviewSection.tsx)） | 使用 `@cherrystudio/ui` 渲染结构化外壳（`row`、`section`、`badge`），按 `(contributionId, mountId)` 挂载 GenUI 画布及可选命名 Worker，并守住单渲染进程 8 个 Worker 的配额。 |
| 插件包（`plugins/vcs`、`plugins/github` 及后续插件） | 声明命名视图并注册语义贡献，不再耦合宿主间距 Token 或固定槽位文件名。 |

## 不变量

1. **宿主拥有外壳，插件只给语义。** 对于结构化外壳形态（`row`、`section` 标题栏、`badge`），插件只提供语义字段和动作引用；行内边距、图标到标题间距、字号梯度、悬停底色和菜单触发器完全由宿主渲染。
2. **`protocol = 2` 的包格式与挂载点无关。** 清单 `workers.protocol = 2` 及归档校验只涉及 `viewId` 和 `./com.cherryai.studio/workers/<viewId>.mjs`，不出现任何 UI 槽位名；宿主新增挂载点不会改动包 Schema 或破坏既有能力摘要。
3. **宿主 Placement Policy 是 Worker 资格的唯一裁决者。** 即使已验签包携带合法 `viewId`，绑定到 `allowWorker: false` 挂载点（如 `agent.session.badge`）的贡献也不能启动 Worker；宿主会剥离其 `viewProps`，只展示已校验的静态投影。
4. **绑定与局部状态严格隔离在 `(generation, contributionId, revision, mountId)` 内。** 同一插件在同一挂载点注册的两个贡献（或同一贡献的两处挂载）绝不共用 Worker React 根、不覆盖彼此草稿，也不交叉触发彼此的 `actionRef` 绑定。
5. **已签名的 v1 包保持向后兼容。** 使用 `workers.protocol = 1`（`summary` / `header`）和 `summaryInline` 的官方签名包无需重新打包或重签，仍能通过校验、产出完全一致的 v1 能力摘要并正常渲染。
6. **既有安全与资源红线不降级。** 仅验签官方包可执行 Worker；单产物仍 ≤ 512 KiB、单归档 Worker 总数有上限（≤ 8）、单渲染进程活跃 Worker 仍 ≤ 8；每个 Worker 视图必须提供已校验的静态降级文档，崩溃或超时均无缝回退。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  Pkg[Verified package archive] --> Proto{workers.protocol?}
  Proto -->|1 legacy| AdaptV1[Map summary/header to named views + v1 digest]
  Proto -->|2 named views| LoadV2["Validate views[] under workers/<viewId>.mjs + sorted v2 digest"]
  AdaptV1 --> Reg[Server setup registers contributions]
  LoadV2 --> Reg
  Reg --> Pol{Host PLACEMENT_POLICIES check}
  Pol -->|Kind disallowed| Reject[Reject invalid contribution registration]
  Pol -->|allowWorker: false| StaticOnly[Strip viewId/viewProps; serve static projection]
  Pol -->|allowWorker: true| Ready[Bind contributionId -> optional viewId]
  Ready --> Read[Read snapshot for contributionId + revision]
  Read --> Kind{Surface kind?}
  Kind -->|row| HostRow[Render host compact row primitive + optional GenUI hint + host menu]
  Kind -->|section / canvas| Mount{viewId + viewProps present?}
  Mount -->|No| Fallback[Render validated static GenUI fallback]
  Mount -->|Yes| Worker[Mount named Worker under contributionId + mountId]
  Worker -->|Valid frame| Render[Validate bindings for contributionId & render]
  Worker -->|Invalid / timeout / crash / cap reached| Fallback
```

- **清单条目校验与贡献 `viewId` 解析：** 清单 `workers.views[]` 出现缺失文件、超限、重复或路径不匹配时，归档检查阶段快速失败；贡献显式声明了 `viewId` 但找不到对应 Worker 产物时，在发布代次前拒绝激活；省略 `viewId` 则是合法的，并支持按贡献自身 `id` 隐式匹配（即 CLI 脚手架默认路径），无匹配产物时正常回退到静态 GenUI。
- **在禁用 Worker 的挂载点声明 `viewId`：** 若插件在 `allowWorker: false` 挂载点（如 `agent.session.badge`）提供 `viewId` 或 `viewProps`，主进程会剥离 `viewProps`、渲染进程拒绝创建 Worker，同时保持静态投影正常展示。
- **结构化行校验失败：** 主行或菜单项出现无效 `actionRef` 时由 `bindSurface` 拒绝或禁用未绑定控件；非法 `hint` GenUI 内容通过 `.catch(undefined)` 丢弃，不影响主行与菜单交互。
- **Worker 故障或配额耗尽：** 单个 `contributionId` 的 Worker 异常或触达上限时，只终止该通道并回退到该贡献的静态降级文档，不影响同一插件下的兄弟贡献。

## 可证伪假设与重审条件

- **结构化行字段足以覆盖概览单行入口。** 若两个及以上独立插件确实需要在概览单行内直接放置主操作、统计值、悬停提示和快捷菜单之外的复杂交互控件，应重新评估行契约边界。
- **单归档最多 8 个 Worker、单渲染进程最多 8 个活跃 Worker 足以覆盖多贡献插件。** 若真实多贡献插件频繁触发 8 个上限，应评估在单插件隔离 Worker 内复用多个 `viewId` React 根的池化方案。
- **迁移期双协议共存（`protocol = 1` 与 `2`）维护成本可控。** 待所有已发布官方包完成向 `protocol = 2` 与结构化 `row` 的迁移、且旧版兼容窗口结束后，另起简化 Spec 评估退役 `protocol = 1` 与 `summaryInline`。

## 考虑过的替代方案

1. **沿用 `workerSlots` 并不断追加新槽位名（如 `['summary', 'header', 'settings', ...]`）。** 否决：因为 `workerSlots` 顺序嵌在签名能力摘要和归档路径中，每加一个新位置都会迫使包格式与 SDK 震荡、破坏前向兼容，且依然无法支持单插件同位置多贡献。
2. **保留 `summaryInline`，仅在 `plugins/vcs` 里用 `ui.Row gap="sm"` 嵌套 `ui.Row gap="xs"` 打补丁。** 否决：这要求每个插件作者去猜宿主的边距、间距、字号和菜单按钮样式，且宿主兜底组件 `AgentSessionChangesSummary` 仍然与概览行不一致。
3. **允许插件传自定义 CSS 或在宿主插槽里直接渲染外部 React 组件。** 否决：破坏渲染进程与 DOM 隔离，退回到[插件 UI 表面决策](./2026-12-27-plugin-ui-surfaces.md)已淘汰的强耦合路径。
4. **把单行概览入口塞进 WebView。** 否决：会割裂宿主键盘焦点顺序、悬停提示、自适应高度与原生弹窗手感。

## 决策

已落地实现分两条解耦轨道构建在既有插件运行时之上：

1. **桌面端紧凑行原语与宿主概览行对齐：**
   - [Item](../../../../packages/ui/src/components/primitives/item.tsx) 提供 `size="compact"`（`min-h-7 px-3 py-1 gap-2`）与 `ItemMedia variant="icon-compact"`，并导出 `itemVariants` 与 `itemMediaVariants`。
   - [OverviewSection](../../../../src/renderer/pages/agents/components/AgentRightPane/OverviewSection.tsx)、[AgentSessionDetailsSections](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionDetailsSections.tsx) 与 [AgentSessionChangesSummary](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionChangesSummary.tsx) 全部对齐到该紧凑行原语。
2. **结构化 `summaryRow` 契约与 Git 插件迁移：**
   - [surfaces.ts](../../../../packages/protocol/src/plugin/surfaces.ts)、[pluginSurfaces.ts](../../../../src/shared/utils/pluginSurfaces.ts)、[surfaceBindings.ts](../../../../src/main/services/plugins/surfaceBindings.ts)、[SurfaceViews.ts](../../../../src/renderer/services/SurfaceViews.ts) 与 [PluginSurface.tsx](../../../../src/renderer/components/plugins/PluginSurface.tsx) 负责校验并通过 `SurfaceRow` 渲染 `SurfaceRowData`（`icon`、`title`、`subtitle`、`label`、`trailing`、`actionRef`、只读 GenUI `hint`、宿主 `menu`）。
   - 官方 Git（[changesSummary.tsx](../../../../plugins/vcs/src/server/changesSummary.tsx)）已改为发布 `summaryRow`，旧版 `summaryInline` 保持可读。
3. **与槽位解耦的 `workers.protocol = 2`、CLI 与签名摘要：**
   - [extension.ts](../../../../packages/agent-plugin-format/src/extension.ts)、[manifest.ts](../../../../packages/agent-plugin-format/src/manifest.ts)、[archive.ts](../../../../packages/agent-plugin-format/src/archive.ts)、[community.ts](../../../../packages/agent-plugin-format/src/community.ts) 与 `@cherrystudio/plugin-cli` 同时校验 `protocol = 1` 与 `protocol = 2`（`./com.cherryai.studio/workers/<viewId>.mjs` 下 1..8 个不区分大小写唯一 `id`、≤ 512 KiB、自包含 AST），并默认初始化 `protocol = 2`。
   - [trust.ts](../../../../src/main/features/plugins/package/official/trust.ts) 保留既有 v1 摘要，对 `protocol = 2` 按排序后的 `views[].id` 计算摘要。
4. **按 `contributionId` 路由的运行时与集中式 `PLACEMENT_POLICIES`：**
   - [surfacePlacements.ts](../../../../src/shared/utils/surfacePlacements.ts) 集中定义 `PLACEMENT_POLICIES`（`agent.session.badge`、`agent.overview`、`agent.header`、`settings.section`）。
   - [SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts)、[surfaceBindings](../../../../src/main/services/plugins/surfaceBindings.ts)、[SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts)、[PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx)、[SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx) 与 [surfaceModule](../../../../src/renderer/components/plugins/surfaceModule.tsx) 按 `contributionId` 路由，支持同位置多贡献并在 `settings.section` 挂载命名 Worker。
5. **官方 GitHub 插件迁移：**
   - [plugins/github](../../../../plugins/github/plugin.json) 在 `workers.protocol = 2`（`viewId: 'pr-review-list'`）下构建并运行 `ReviewSummary.tsx`，同时保留 `github-pr-summary` 贡献 ID 以兼容现有用户的概览可见性设置。

## 兼容性与迁移

- 不含 Worker 的旧版官方包（如使用 `summaryInline`、能力摘要中无 `workers` 键的 Git 1.2.3）继续通过校验并通过 `GenUiRenderer`（`layout="inline"`）正常渲染。
- 已签名的 `workers.protocol = 1` 官方包（如 GitHub 1.1.4）继续通过归档校验、产出逐字节一致的 v1 能力摘要，并可在同一宿主上与 `protocol = 2` 包并存运行。
- `workers.protocol = 2` 清单强制要求 `engines.sdk >= 1.2.0`（`hostSdkVersion = '1.2.0'`），因此 1.2.0 之前的旧版桌面宿主在发现阶段会直接跳过 protocol 2 发布并保持使用最新兼容的 `protocol = 1` 版本。
- `@cherrystudio/plugin-cli`（`init`）默认生成 `workers.protocol = 2` 清单（`engines.sdk: "^1.2.0"`），同时继续构建和校验 `protocol = 1` 包。

## 影响

- **收益：** 工作区行、宿主兜底变更行、Git `Changes` 行、GitHub `Pull Requests` 与订阅额度在浅色/深色模式下共享统一的 `13px` 含边框左缩进（`12px` 内容缩进）、`14px` / `1.5` 描边图标与 `8px` 间距。宿主未来开放新的交互挂载点只需新增一条策略与挂载点，无需修改包格式或重签。
- **权衡与后续：** `workers.protocol = 1` 与 `2`（以及旧版 `summaryInline`）在迁移期并存，待存量官方包全部迁移后再通过简化提案退役 v1；多贡献插件共享单渲染进程 8 个 Worker 的配额上限，触达时确定性回退到静态 GenUI。

## 验证

- AC1 — PR #31543（`feat/ui-compact-overview-row`，产物 `pull/31543/artifacts/1`）：`@cherrystudio/ui` `item.test.tsx`（2/2）、渲染进程 `AgentDetailsCustomize.test.tsx`（33/33）以及 Chromium 2x 浅色/深色前后截图对比，确认工作区行、`OverviewSection` 与 `AgentSessionChangesSummary` 均为 `13px` 含边框左缩进（`12px` 内容缩进）、`14x14` / `1.5` 描边图标与 `8px` `gap-2` 间距。
- AC2 — PR #31546（`feat/structured-overview-row`，产物 `pull/31546/artifacts/1`）：`SurfaceCommands.test.ts`、`SurfacePublication.test.ts`、`pluginSurfaces.contract.test.ts`、`PluginSurface.test.tsx`（37/37 渲染进程测试）与 `SurfaceSnapshotContractChecks`，验证 `summaryRow` 校验、主行与菜单动作隔离以及非法 `hint` 安全降级。
- AC3 — PR #31546（`feat/structured-overview-row`，产物 `pull/31546/artifacts/1`）：`plugins/vcs/src/server/__tests__/refs.test.ts`（40/40）与 Chromium 2x 浅色/深色前后截图对比，确认 Git `Changes` 从 `13px / 2px stroke / 4px gap / 12px title` 收齐为 `13px / 1.5px stroke / 8px gap / 13px title`，同时旧版 `summaryInline` 测试全部通过。
- AC4 — PR #31547（`feat/plugin-named-workers-format`，产物 `pull/31547/artifacts/1`）：`officialManifest.test.ts`、`officialArchive.test.ts`（锁定 v1 固定摘要 `9ae7ef89948e8a1330d9b8ab88746d3566a870356ced1f4006df539872f075b8`，并验证 v2 顺序无关排序摘要及 8 视图 / 512 KiB 上限）、`officialTrust.test.ts`、`schemas.test.ts`、`community.test.ts` 与 `packages/plugin-cli/tests/vite.test.ts`（46/46）。
- AC5 — PR #31547（`feat/plugin-named-workers-format`，产物 `pull/31547/artifacts/1`）：`officialArchive.test.ts`、`officialTrust.test.ts`、`officialWorkerActivation.test.ts` 与 `community.test.ts`，验证官方归档检查对未声明、缺失、超限、重复（含大小写折叠）及路径不匹配 Worker 条目的快速拒绝，同时明确社区归档静态检查（`inspectCommunityPackage`）与官方签名执行授权分属独立检查层。
- AC6 — PR #31552（`feat/plugin-contribution-routing-policies`，产物 `pull/31552/artifacts/1`）：`SurfacePlacementPolicies.test.ts` 与 `PluginSurfaceContributions.test.tsx`，验证 `PLACEMENT_POLICIES` 形态拒绝、`agent.session.badge` 剥离 `viewProps` 且零 Worker 启动，以及 `allowWorker: true` 挂载点正常挂载命名 Worker。
- AC7 — PR #31552（`feat/plugin-contribution-routing-policies`，产物 `pull/31552/artifacts/1`）：`SurfacePlacementPolicies.test.ts` 与 `PluginSurfaceContributions.test.tsx`，验证同一插件在 `agent.overview` 注册两个独立贡献时的绑定隔离、按需过滤、跨槽位拦截及单个 Worker 崩溃时兄弟贡献不受影响。
- AC8 — PR #31552（`feat/plugin-contribution-routing-policies`，产物 `pull/31552/artifacts/1`）：`PluginSurfaceContributions.test.tsx`，验证 `settings.section` 通过 `surfaceModule` 挂载命名 Worker、在 props 刷新间保留 `mountId` 并在 3000ms 超时时回退到静态 GenUI。
- AC9 — 最终 PR（`feat/github-named-workers-and-spec-finalize`）：`plugins/github/tests/build.test.ts`、`plugins/github/src/server/__tests__/surfaces.test.ts` 与 `PluginSurfaceContributions.test.tsx`，验证 `plugins/github` 的 `ReviewSummary.tsx` 在 `workers.protocol = 2`（`viewId: 'pr-review-list'`）下保留筛选状态、拦截过期点击并与 `protocol = 1` 官方夹具在同一宿主上并存运行。
- AC10 — PR #31552 与最终 PR（`PluginSurfaceContributions.test.tsx` 与 `PluginSurfaceWorker.test.tsx`）：验证跨 `agent.overview`、`settings.section` 与 `agent.header` 的单渲染进程 8-Worker 上限、卸载终止与 URL 回收释放配额，以及代次撤回（`views.dispose()`）后零泄漏 Worker 与零过期回调。
