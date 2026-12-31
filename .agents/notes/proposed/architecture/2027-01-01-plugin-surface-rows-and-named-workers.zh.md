# Agent Note: 结构化插件概览行与解耦槽位的命名 Worker 视图

Status: proposed

[English](2027-01-01-plugin-surface-rows-and-named-workers.md) | 中文

## 问题

插件开发者在构建桌面端集成时，目前会遇到 Cherry Studio 插槽架构里的两处结构性僵硬：

1. **宿主外壳（Chrome）泄漏进了通用 GenUI 文档。** 一个希望在会话概览中呈现单行可点击入口（带图标、标题、副标题、右侧统计值、悬停预览和紧凑快捷菜单，如 Git 的变更摘要行）的插件，必须启用 `summaryInline`、绕过 `OverviewSection`，并用通用 `ui.Row`、`ui.Button`、`ui.Icon`、`ui.Text` 手工拼出一条“长得像概览行”的 UI。由于插件不能也不应该感知宿主的私有间距与字号类，该行必然与相邻的宿主行在图标到文字间距、字号、对齐方式及兜底样式上发生漂移。
2. **交互式 Web Worker 被硬编码锁死在两个 UI 槽位名上。** [workerSlots.ts](../../../../packages/agent-plugin-format/src/workerSlots.ts) 把 `['summary', 'header']` 直接焊死进了包清单 Schema、归档文件路径、签名能力摘要顺序、快照结构（`viewProps.summary` / `viewProps.header`）以及主进程与渲染进程路由。每当需要为另一个宿主挂载点（如设置区、右侧面板、输入框工具栏或弹窗）开放 Worker，或者同一插件想在同一位置贡献两个独立交互区块时，都不得不联动修改归档格式、SDK、签名摘要和宿主发布链路。

## 当前行为与证据

- **概览弹窗里紧挨着三套不同的行实现。** [OverviewSection](../../../../src/renderer/pages/agents/components/AgentRightPane/OverviewSection.tsx) 与 [AgentSessionDetailsSections](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionDetailsSections.tsx) 中的工作区行使用 `px-3`、`min-h-7`、`gap-2`（`8px`）和 `14px` 图标；宿主兜底组件 [AgentSessionChangesSummary](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionChangesSummary.tsx) 使用 `px-2` + `px-1.5` 与 `gap-1.5`（`6px`）；官方 Git 插件的 [changesSummary.tsx](../../../../plugins/vcs/src/server/changesSummary.tsx) 使用 `summaryInline` 搭配单个扁平 `<ui.Row gap="xs" padding="xs">`，使图标与标题间距变为 `4px`（`gap-1`），字号为 `text-xs` 而相邻标题为 `text-[13px]`。与此同时，`@cherrystudio/ui` 的 [Item](../../../../packages/ui/src/components/primitives/item.tsx) 原语目前仅提供网页卡片密度（`p-4 gap-4` 和 `px-4 py-3 gap-2.5`），缺少桌面端紧凑行密度。
- **槽位名被写进归档格式与信任摘要。** [extension.ts](../../../../packages/agent-plugin-format/src/extension.ts) 与 [archive.ts](../../../../packages/agent-plugin-format/src/archive.ts) 固定要求 `./com.cherryai.studio/workers/summary.mjs` 和 `header.mjs`；[trust.ts](../../../../src/main/features/plugins/package/official/trust.ts) 按 `workerSlots` 顺序计算签名能力摘要；[SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts)、[surfaceBindings](../../../../src/main/services/plugins/surfaceBindings.ts)、[pluginSurfaces.ts](../../../../src/shared/utils/pluginSurfaces.ts)、[PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx) 与 [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx) 全都以 `WorkerSlot = 'summary' | 'header'` 为键索引 `workers`、`viewProps` 与绑定，限制每个插件最多只能提供一个 summary 和一个 header 贡献。
- **与现有架构决策的对账关系：**
  - [插槽 Web Worker](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md) — 部分替代：在 `protocol = 2` 中用不绑定槽位名的命名 Worker 视图替代按 `summary`/`header` 建键的打包与路由，同时保留验签官方包准入、单包 512 KiB 上限、单渲染进程最多 8 个 Worker、静态降级以及代次/挂载隔离。
  - [GenUI 实时视图](../../implemented/architecture/2026-12-27-gen-ui-live-views.md) — 持续有效：React 根复用、单去向手势分发、帧体积上限与局部状态隔离保持不变。
  - [插件插槽中的 GenUI 宿主布局约束](../../implemented/architecture/2026-12-31-gen-ui-slot-layout.md) — 部分替代：`badge`、`inline`、`flow` 布局继续服务 GenUI 画布与旧版 `summaryInline` 兼容，而结构化 `row` 贡献把概览行外壳收回宿主 `@cherrystudio/ui` 原语。
  - [插件插槽交互](../../implemented/architecture/2026-12-31-plugin-slot-interactions.md) 与 [独立仓库插件开发与发布](../../implemented/architecture/2026-12-31-plugin-authoring-and-publication.md) — 持续有效：命令与动作校验、草稿保留以及 CLI/注册表/宿主共用校验器保持权威，并推广到 `contributionId` 与 `protocol = 2`。

## 限界上下文与领域模型

本架构将原本揉进同一个槽位枚举的三个正交概念彻底拆开：

| 概念 | 身份与生命周期 | 职责 |
| --- | --- | --- |
| 挂载点（Placement） | 宿主拥有的稳定位置 ID（如 `agent.overview`、`agent.header`、`agent.session.badge`、`settings.section`） | 决定可接受哪些展示形态、是否允许运行交互 Worker，以及对应的宿主外壳样式规范。 |
| 表面贡献（Surface Contribution） | 插件服务端在 `setup(ctx)` 中注册的 `(pluginId, generation, contributionId)` | 声明 `placement`、`kind`（`row`、`section`、`badge`、`action`、`canvas`）、可选 `replaces` 与可选 `viewId`。同一插件在同一挂载点下可注册多个独立贡献。 |
| 命名 Worker 视图（Named Worker View） | 已验签包清单中声明的 `(pluginId, generation, viewId)`（`workers.protocol = 2`） | 自包含浏览器 Web Worker 产物（`./com.cherryai.studio/workers/<viewId>.mjs`），根据可序列化 props 计算 GenUI 帧，与挂载点名称无关。 |
| 结构化概览行（Structured Surface Row） | 宿主拥有的单行概览投影（`icon`、`title`、`subtitle`、`trailing`、`actionRef`、`hint`、`menu`） | 只携带语义字段；边距、图标槽、间距、字号、悬停态、提示浮层和紧凑菜单均由宿主通过 `@cherrystudio/ui` 渲染。 |
| 挂载点策略（Placement Policy） | 宿主侧按 `placement` 索引的静态规则表 | 统一规定每个位置允许的 `kind` 和 `allowWorker`，宿主新增挂载点时无需改动包格式或重签。 |

## 所有权与边界

| 负责人 | 职责 |
| --- | --- |
| `@cherrystudio/ui` | 拥有桌面端紧凑行原语（`Item` 紧凑密度 / 共享概览行结构）与共享 `Icon` 规范，使宿主行、兜底行与结构化插件行共用单一视觉来源。 |
| `@cherrystudio/agent-plugin-format` 与 `@cherrystudio/plugin-cli` | 同时校验 `workers.protocol = 1`（旧版 `{ summary, header }`）与 `workers.protocol = 2`（命名 `views[]`）归档，执行路径前缀、单文件体积与数量上限检查，并生成不依赖 UI 槽位名的规范能力输入。 |
| `@cherrystudio/protocol` 与 `@cherrystudio/plugin-sdk` | 定义强类型的结构化行投影、按 `contributionId` 索引的快照与绑定契约，以及按 `viewId` 编写 Worker 的开发接口；不暴露宿主 CSS 类或原始 DOM 属性。 |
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
  Proto -->|2 named views| LoadV2[Validate views[] under workers/<viewId>.mjs + sorted v2 digest]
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

- **未知或缺失的 `viewId`：** 激活校验阶段快速失败，阻止不完整代次发布，避免插件把悬空的 Worker 引用暴露给窗口。
- **在禁用 Worker 的挂载点声明 `viewId`：** 如向 `agent.session.badge` 附加 `viewId`，宿主按策略拒绝或降级为静态视图，绝不启动 Worker。
- **结构化行校验失败：** 主行或菜单项出现无效 `actionRef` 时仅禁用对应控件（若声明 `replaces` 且整行无效，则回退到宿主原区块）；非法 `hint` GenUI 内容会被丢弃，不影响主行与菜单交互。
- **Worker 故障或配额耗尽：** 单个 `contributionId` 的 Worker 异常或触达上限时，只终止该通道并回退到该贡献的静态降级文档，不影响同一插件下的兄弟贡献。

## 可证伪假设与重审条件

- **结构化行字段足以覆盖概览单行入口。** 若两个及以上独立插件确实需要在概览单行内直接放置主操作、统计值、悬停提示和快捷菜单之外的复杂交互控件，应重新评估行契约边界。
- **单归档最多 8 个 Worker、单渲染进程最多 8 个活跃 Worker 足以覆盖多贡献插件。** 若真实多贡献插件频繁触发 8 个上限，应评估在单插件隔离 Worker 内复用多个 `viewId` React 根的池化方案。
- **迁移期双协议共存（`protocol = 1` 与 `2`）维护成本可控。** 待所有已发布官方包完成向 `protocol = 2` 与结构化 `row` 的迁移、且旧版兼容窗口结束后，另起简化 Spec 评估退役 `protocol = 1` 与 `summaryInline`。

## 考虑过的替代方案

1. **沿用 `workerSlots` 并不断追加新槽位名（如 `['summary', 'header', 'settings', ...]`）。** 否决：因为 `workerSlots` 顺序嵌在签名能力摘要和归档路径中，每加一个新位置都会迫使包格式与 SDK 震荡、破坏前向兼容，且依然无法支持单插件同位置多贡献。
2. **保留 `summaryInline`，仅在 `plugins/vcs` 里用 `ui.Row gap="sm"` 嵌套 `ui.Row gap="xs"` 打补丁。** 否决：这要求每个插件作者去猜宿主的边距、间距、字号和菜单按钮样式，且宿主兜底组件 `AgentSessionChangesSummary` 仍然与概览行不一致。
3. **允许插件传自定义 CSS 或在宿主插槽里直接渲染外部 React 组件。** 否决：破坏渲染进程与 DOM 隔离，退回到[插件 UI 表面决策](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md)已淘汰的强耦合路径。
4. **把单行概览入口塞进 WebView。** 否决：会割裂宿主键盘焦点顺序、悬停提示、自适应高度与原生弹窗手感。

## 提案

按两条解耦轨道在该 Spec 之上叠栈交付：

### 轨道 1：`@cherrystudio/ui` 紧凑行原语与结构化概览行契约

1. **在 `@cherrystudio/ui` 沉淀桌面端紧凑行原语：**
   - 为 [Item](../../../../packages/ui/src/components/primitives/item.tsx) 补充桌面端 `compact` 密度（或提供同源 Token 的紧凑行原语），固化概览行标准规格：`min-h-7`、`px-3` 外部对齐、左侧 `Icon(sm)`（`14px`、`strokeWidth={1.5}`）与内容间距 `gap-2`（`8px`）、主标题 `text-[13px]` / 副信息 `text-xs text-muted-foreground`，以及对齐的右侧统计与菜单槽位。
   - 先将宿主自身所有概览行——工作区行（[AgentSessionDetailsSections](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionDetailsSections.tsx)）、[OverviewSection](../../../../src/renderer/pages/agents/components/AgentRightPane/OverviewSection.tsx) 标题栏与兜底 [AgentSessionChangesSummary](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionChangesSummary.tsx)——收口到这一套视觉规范，实现像素级一致。
2. **新增结构化概览行表面契约（`SurfaceRowData`）：**
   - 在 [surfaces.ts](../../../../packages/protocol/src/plugin/surfaces.ts) 与 [pluginSurfaces.ts](../../../../src/shared/utils/pluginSurfaces.ts) 增加结构化单行载荷：
     - `icon?: SurfaceIcon`
     - `title: string`
     - `subtitle?: string`
     - `trailing?: readonly { text: string; tone?: 'default' | 'muted' | 'success' | 'warning' | 'error' }[]`
     - `actionRef?: string`（绑定到主行按钮的宿主或路由动作）
     - `hint?: TContent`（主操作悬停/聚焦提示里的只读 GenUI 画布）
     - `menu?: { label: string; items: readonly { id: string; label: string; actionRef: string; disabled?: boolean }[] }`（由宿主用统一的紧凑菜单触发器与下拉菜单渲染）
   - 将 `plugins/vcs`（[changesSummary.tsx](../../../../plugins/vcs/src/server/changesSummary.tsx)）从 `summaryInline` 手拼 GenUI 迁移到结构化 `row` 契约，同时保留旧版 `summaryInline` 渲染路径兼容存量包。

### 轨道 2：解耦槽位的命名 Worker（`workers.protocol = 2`）与宿主 `PLACEMENT_POLICIES`

3. **包格式与 CLI 支持 `workers.protocol = 2`：**
   - 扩展 [extension.ts](../../../../packages/agent-plugin-format/src/extension.ts)、[archive.ts](../../../../packages/agent-plugin-format/src/archive.ts)、[community.ts](../../../../packages/agent-plugin-format/src/community.ts) 与 `@cherrystudio/plugin-cli`，同时支持：
     - `protocol: 1`（旧版 `{ summary?, header? }`，保持既有路径和 v1 能力摘要不变）；
     - `protocol: 2`（`views: readonly { id: ViewId; entry: './com.cherryai.studio/workers/<id>.mjs' }[]`，要求 `id` 唯一、总数 ≤ 8、单文件 ≤ 512 KiB、无外部依赖）。
   - 更新 [trust.ts](../../../../src/main/features/plugins/package/official/trust.ts)：`protocol: 1` 保持既有摘要不变，`protocol: 2` 对按 `id` 排序后的 `views` 计算确定性摘要，彻底脱离任何宿主槽位枚举。
4. **运行时改为按 `contributionId` 路由 + 宿主集中式 `PLACEMENT_POLICIES`：**
   - 将 [SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts)、[surfaceBindings](../../../../src/main/services/plugins/surfaceBindings.ts)、[SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts)、[PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx) 与 [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx) 从 `slot: 'summary' | 'header'` 泛化为 `contributionId: string`，支持同一插件在同一挂载点注册多个贡献，并按需绑定任意已声明的 `viewId`。
   - 在宿主侧集中维护 `PLACEMENT_POLICIES` 表（覆盖 `agent.session.badge`、`agent.overview`、`agent.header`、`settings.section` 等），声明允许的 `kind` 和 `allowWorker`。后续宿主新开放支持 Worker 的位置只需新增一条策略与挂载点，无需修改包格式或重签。
5. **迁移 `plugins/github` 并验证多贡献与跨挂载点场景：**
   - 将 [plugins/github](../../../../plugins/github/plugin.json) 的 `ReviewSummary.tsx` 迁移到 `workers.protocol = 2`（命名视图 `id: 'pr-review-list'`）。
   - 通过集成测试和打包试跑验证同位置多贡献隔离以及非概览位置（如 `settings.section`）的命名 Worker 挂载与回退。

## 兼容性与迁移

- **已发布 v1 签名包零强制重建：** 现有 `protocol: 1` 官方签名包（Git、GitHub）继续通过归档校验、产出完全一致的 v1 能力摘要，并在 `runtime.ts` / `SurfacePublication.ts` 中通过内部 v1→v2 适配层无缝运行。
- **旧版 `summaryInline` 保持可读：** 仍发送 `summaryInline` 的快照继续经由 `GenUiRenderer`（`layout="inline"`）渲染，直到所有消费方完成向结构化 `row` 迁移。
- **SDK 与 CLI 平滑切换：** `@cherrystudio/plugin-cli`（`init`、`build`、`validate`）对新项目默认生成 `workers.protocol = 2`，同时继续校验 `protocol = 1` 归档。
- **叠栈落地计划：** 在本 Spec 之上分 5 层实现 PR 推进（PR 1：`@cherrystudio/ui` 紧凑行与宿主概览对齐；PR 2：结构化 `row` 契约与 Git 迁移；PR 3：`workers.protocol = 2` 包格式/CLI/信任校验；PR 4：`contributionId` 运行时与 `PLACEMENT_POLICIES`；PR 5：GitHub 迁移、多贡献/跨挂载点验证并将本 Spec 转为 `implemented/`）。

## 验收标准

- AC1 — `@cherrystudio/ui` 提供桌面端紧凑行原语，宿主概览行（工作区行、`OverviewSection` 标题栏与兜底 `AgentSessionChangesSummary`）在浅色与深色主题下保持一致的左缩进（`12px`）、`14px` / `1.5` 描边前置图标和 `8px`（`gap-2`）图标到标题间距。（verification: `@cherrystudio/ui` 单元测试、renderer 测试与 Chromium 前后截图对比）
- AC2 — 插件表面协议可校验并渲染结构化 `row` 贡献（`icon`、`title`、`subtitle`、`trailing`、`actionRef`、只读 GenUI `hint`、宿主 `menu`），保证主行点击与菜单操作互不干扰，且非法 `hint` 内容被安全丢弃而不影响主行交互。（verification: shared schema 测试、main `SurfacePublication` 测试与 renderer `PluginSurface` 测试）
- AC3 — 官方 Git 插件（`plugins/vcs`）通过结构化 `row` 契约发布概览变更行，在浅色与深色主题下与相邻概览行视觉完全对齐，同时保留悬停分类预览、原生差异审阅打开和提交/推送菜单操作；旧版 `summaryInline` 夹具继续正常渲染。（verification: VCS 插件测试、renderer 测试与前后概览截图对比）
- AC4 — `agent-plugin-format`、`@cherrystudio/plugin-cli` 与 `trust.ts` 支持校验 `./com.cherryai.studio/workers/<viewId>.mjs` 下的 `workers.protocol = 2` 命名 `views[]`（强制数量 ≤ 8、单文件 ≤ 512 KiB、无外部导入、按 `id` 排序计算能力摘要），同时对既有 `protocol = 1` 清单产出逐字节一致的旧摘要。（verification: format、CLI 与官方信任单元测试）
- AC5 — 当 `protocol = 2` 包引用未声明、缺失、超限或重复的 `viewId`，或社区/未验签包尝试加载 Worker 时，归档校验与激活阶段均快速拒绝。（verification: format 归档测试与 main 插件激活测试）
- AC6 — 宿主 `PLACEMENT_POLICIES` 按挂载点强制校验允许的 `kind` 与 `allowWorker`：`agent.session.badge` 绝不启动 Worker 并剥离 `viewProps`，而允许交互的挂载点无需修改 `agent-plugin-format` 即可挂载已声明的命名 Worker。（verification: main `SurfacePublication` 测试与 renderer `PluginSurfaceWorker` 测试）
- AC7 — 单个插件可在同一挂载点注册两个独立贡献（拥有各自独立的 `contributionId` 绑定、草稿和 Worker React 根）；刷新、筛选或其中一个 Worker 崩溃均不影响兄弟贡献的状态与可用性。（verification: main 绑定测试与 renderer 多贡献 Worker 测试）
- AC8 — 位于宿主 `PLACEMENT_POLICIES` 允许的非概览挂载点（如 `settings.section`）的插件贡献可挂载其命名 Worker、在 props 刷新时保留局部状态，并在故障或超时时回退到静态 GenUI 文档。（verification: renderer 集成测试）
- AC9 — 官方 GitHub 插件（`plugins/github`）在 `workers.protocol = 2`（`viewId: 'pr-review-list'`）下正常运行 `ReviewSummary` 视图并保持筛选状态、过期点击拦截与静态降级一致性，同时 `protocol = 1` 官方夹具在同一宿主上无需改动即可继续运行。（verification: GitHub 构建测试、renderer 测试与打包版 Electron 试跑）
- AC10 — 跨多贡献与多挂载点场景下，单渲染进程最多 8 个活跃 Worker 的上限、卸载终止及代次撤回均严格生效，无泄漏 Worker 或过期回调。（verification: renderer Worker 生命周期测试与打包版 Electron 试跑）

## 风险

- **双协议并存增加清单与信任校验复杂度。** 同时维护 `protocol = 1` 与 `2` 若误将 v1 输入走 v2 规范化路径，可能导致既有签名摘要不匹配；须将 v1 摘要序列化逻辑完全隔离并用固定哈希测试锁定。
- **结构化 `row` 过度膨胀成第二套微 DSL。** 若不断向 `SurfaceRowData` 塞入自定义交互控件，会重新在行契约里造出一套 GenUI；须严格将其限定在标准概览行结构内，复杂交互统一引导至 `hint`、`menu`、`section` 展开区或右侧面板 WebView。
- **多贡献插件更容易触达单渲染进程 8 个 Worker 上限。** 允许单插件多贡献后，并发挂载的 Worker 数量会上升；触达配额时须确定性地回退至静态 GenUI 文档，并在插件开发指南中明确配额预期。
