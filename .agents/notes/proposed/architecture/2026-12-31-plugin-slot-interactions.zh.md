# Agent Note: 插件插槽中的表单、操作与按需读取

Status: proposed

[English](2026-12-31-plugin-slot-interactions.md) | 中文

## 问题

开发者希望先看比较基准和改动规模，按需查看差异，再生成提交信息。概览中的文件选择器和第二份提交表单挤占空间，也重复了原生差异查看器的工作。分支比较可以包含之前的提交，本次提交只涉及本地改动。单独的徽标无需查询差异或调用模型。

## 现状与证据

- [GenUiRenderer](../../../../packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx) 通过 `onValuesChange` 上报已输入的值。[PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx) 只接了动作。[Worker SDK](../../../../packages/plugin-sdk/src/worker/index.ts) 只绑定本地点击，[通信通道](../../../../src/renderer/services/SurfaceWorker.ts) 等待下一帧时可以忽略点击。若同样处理输入，草稿就可能丢掉最后一个字。用户没动过的默认勾选项也可能不在回调中，[表单求值](../../../../packages/gen-ui-protocol/src/form.ts)时才会补齐。
- 每个 [SurfaceAction](../../../../packages/plugin-sdk/src/server/surfaces.ts) 都带有路由和目标。[发布时](../../../../src/main/services/plugins/SurfacePublication.ts)要求声明面板，[SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts) 取得选择令牌，[插槽适配层](../../../../src/renderer/components/plugins/surfaceModule.tsx)据此打开面板。[发布测试](../../../../src/main/services/plugins/__tests__/SurfacePublication.test.ts)证明，独立摘要可以存在，缺少面板的页面动作会被拒绝。只移除一处校验，调用方仍然只懂页面导航。
- `SurfaceViews` 让多个插槽共享一次读取，服务端却不知道挂载了哪些插槽。Git 的[读取函数](../../../../plugins/vcs/src/server/worktreeBadge.tsx)目前只提供徽标。[声明](../../../../plugins/vcs/src/server/surfaces.ts)将 `git-changes` 交给[原生控件](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx)。[VcsChangesSection](../../../../src/renderer/components/plugins/versionControl/VcsChangesSection.tsx) 和 [useVcsActions](../../../../src/renderer/components/plugins/versionControl/useVcsActions.ts) 维护文件选择、提交说明、操作目标和执行反馈。把两项查询直接放进每次徽标读取，会让侧边栏的每个会话都承担额外开销。

## 限界上下文与领域模型

**插槽**是宿主提供的展示位置。服务端按同一作用域内所有已挂载位置的需求，给出一次**读取快照**。**修订号**标识共同发布的数据和操作。一次**挂载**拥有一个插槽的交互视图，同一修订下能产生多个本地**帧**。**草稿**归属一次挂载和一个业务目标。再次读取同一目标时可以保留草稿，旧的动作引用随旧修订失效。

| 手势 | 负责方 | 效果 |
| --- | --- | --- |
| 编辑、选择或筛选 | Worker 与原生控件 | 在本地更新当前视图 |
| 选择提交或提交并推送 | Git 服务端与宿主快速模型 | 根据本地改动生成可编辑的建议 |
| 确认操作 | Git 服务端 | 复核工作树并执行一次 |
| 查看变更 | 宿主 | 在已注册的差异来源打开摘要所示的比较范围 |
| 打开拉取请求 | 宿主导航 | 选择页面目标并打开插件面板 |

## 所有权与边界

[GenUI 内容](../../implemented/architecture/2026-12-28-gen-ui-content-protocol.md)和[布局](../../implemented/architecture/2026-12-30-gen-ui-layout-composition.md)描述可渲染的数据。渲染进程负责原生控件、焦点、键盘输入、无障碍和当前显示值。[实时视图](../../implemented/architecture/2026-12-27-gen-ui-live-views.md)负责 React 状态与组件编排。插件的插槽界面代码只在获得授权的[插槽 Worker](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md) 中执行。

插件服务端提供回退文档、展示数据和可用操作。主进程负责保管私有绑定、核验权限和管理每次[发布](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md)的生命周期。[宿主扩展机制](../../implemented/architecture/2026-12-28-plugin-host-extensions.md)继续管理位置、显隐、排序和外围控件。[差异查看器](../../implemented/architecture/2026-12-15-host-diff-surface.md)和工作区向导保留原生交互。

## 不变式

- 一次手势只有一个去向。本地回调与 `actionRef` 互斥。聊天的 `message`、已保存的文档和模型工具均不获得插件操作能力。收到 Worker 帧不会触发操作。
- 只有选择插件页面需要面板。服务端命令和原生宿主操作在没有 `panel`、`readPage` 和 `apps/index.html` 时仍可执行。提交既不得依赖页面跳转，也不得触发页面跳转。
- 当前插槽的回退文档绑定按钮 ID、无障碍标签、可见信息和精确的动作引用。Worker 可以进一步禁用操作，不能替换目标、追加提交字段、篡改已核准的选项或解禁操作。
- 本地编辑不会查询服务端。刷新可以替换可用操作，不能改变已有草稿的业务目标。用户点击时按界面上核对过的有效值提交，包括未编辑的默认值和主动清空的值。
- 对 Git 提交而言，模型只能建议文本。用户可核对、改写或取消草稿。比较结果、提示词、模型输出和 Worker 授权都不授权执行任何 Git 操作。流程不发起智能体轮次，也不调用工具。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  S[Mounted slots] -->|union of demand| R[Server read via ctx.query]
  R -->|fallback and approved props| V[Host renders current revision]
  V -->|local change or click| W[Worker React state]
  W -->|validated frame| V
  V -->|user activates a bound control| M{Main validates reference and scope}
  M -->|command and resolved fields| C[Server operation]
  C -->|invalidate affected queries| R
  M -->|inspect| D[Focus matching native diff]
  M -->|commit action| A[Open editable confirmation]
  A -->|explicit generation request| Q[Git Server uses the quick text model]
  Q -->|suggestion or manual fallback| A
  A -->|user confirms| T{Check live checkout and changes}
  T -->|match| C
  T -->|stale| X
  M -->|page selection| P[Open plugin panel]
  M -->|invalid or stale| X[Reject without effect]
```

加载新快照期间，当前修订仍可操作。新快照通过校验后，连同绑定一起替换。丢弃过期的读取结果和帧事件。最新读取失败时撤销绑定，保留的内容在恢复前只读。Worker 超时、校验失败或授权到期时，撤销其回调，回到可以执行相同已核验命令的静态表单。保留仍然适用的编辑，目标变化时要求用户重新核对。恢复时不得自动提交。

主进程拒绝执行中的重复提交。宿主在执行期间锁定相应表单，刷新或 Worker 降级时仍保持锁定，并向原挂载视图反馈进度。异步准备完成后、实际执行前重新检查权限。刷新数据不能取消已经开始的写入。成功时清空已提交的草稿，明确失败时保留草稿并提示本地化错误。结果未知时，先向服务端核实，再允许用户再次写入。本地提交成功而推送失败时，清空已提交的草稿，显示提交版本和推送错误。重试时只执行推送。

作用域失效时释放在途读取、订阅和回调，销毁时中止可取消的工作。已产生写入的操作仍需使相关数据失效。切换账号、替换插件、撤销权限或卸载后，丢弃过期的界面反馈。不得将旧结果应用到另一次挂载，也不得重放手势。

## 可证伪假设与重审条件

徽标与摘要同时出现时，一次共享读取应足够。统计查询次数，覆盖摘要不可见的情形，重复挂载相同消费者不应增加查询。若受限大小的整帧更新跟不上输入，先测量帧开销和编辑延迟，再评估是否调整传输方式。用大仓库验证摘要只传汇总计数，大小不随文件数量增长。

## 考虑过的替代方案

直接转发 `onValuesChange` 会丢掉未编辑的默认值。提交时强制打开隐藏页面，会让本地表单依赖另一个页面的生命周期。给 Worker 提供 RPC 客户端，会让它脱离可见控件自行选择操作和目标。另建 VCS 渲染器、引入 Remote DOM 或设计表达式语言会重复建设 React、GenUI 与宿主已有的能力。

逐文件提交表单需要分页、跨版本核对选项并维护路径授权。原生差异查看器已经承担查看职责。为生成一段建议引入模型工具或智能体会话，还要维护另一套交互与权限路径。让 Git 直连模型提供商会暴露凭据，并绕过宿主模型偏好。

## 提案

### 先解析操作，再决定去向

将 `plugin.surface.select` 收敛为 IpcApi 中一个类型安全的 `plugin.surface.invoke` 入口。在发布时扩展[现有契约](../../../../src/shared/utils/pluginSurfaces.ts)。用可辨识联合类型区分页面、宿主操作和命令。发布时将现有路由绑定归入页面类型。目标、校验器和可执行回调保留在主进程，与序列化的快照分开。渲染进程只接收展示数据、引用和输入约束。Worker 拿不到 IPC 客户端、函数句柄或可任意调用的方法名。

| 主进程绑定 | 来自视图的输入 | 结果 |
| --- | --- | --- |
| 页面 | 精确引用 | 现有 `{ ref, route, target }` 绑定产生选择令牌。只有这条路径能调用 `rememberSelection` 并打开面板。以最后一次导航为准。 |
| 宿主 | 精确引用 | 返回类型和范围受限的请求，打开已注册的差异范围或启动可用的版本控制操作。执行前再次核对来源会话。 |
| 命令 | 精确引用和允许提交的字段 | 服务端校验输入，执行已绑定的操作并接收取消信号。向原表单返回有大小限制的结果，不生成选择令牌。 |

渲染进程只接受用户对当前可见且可用控件的真实操作。主进程从发送方确定窗口，核验插件激活代次、账号生命周期、作用域、实例、修订号、插槽、引用、授权和资源归属。保留已有的宿主确认步骤。执行前拒绝混合效果、缺失或重复的绑定以及过期提交。调用方传入的方法、分支、路径和网址均不能作为授权依据。固定的标题栏路由、启动入口和 WebView 审批沿用原有流程。

### 让 Worker 控制表单字段

Worker 可以用常规 React 状态处理可编辑的插件表单。服务端提供引用与标签。Git 紧凑摘要无需可编辑字段。

```tsx
function RenameForm({ renameRef, label, fieldLabel, initialValue, pending }: Props) {
  const [name, setName] = useState(initialValue)
  return (
    <ui.Stack>
      <ui.Input id="name" name="name" label={fieldLabel} value={name} onChange={setName} />
      <ui.Button id="rename" label={label} actionRef={renameRef} disabled={pending || !name.trim()} />
    </ui.Stack>
  )
}
```

`Input`、`Select`、`RadioGroup` 和 `CheckboxGroup` 支持带类型的 `value` 与 `onChange(value)`。多选值保留为数组。单个复选框与独立的控件并列，拥有独立的无障碍名称。回退表单复用相同的宿主控件和字段校验。宿主在两种模式下都强制执行忙碌和不可用状态。实时视图的 `disabled` 属性只能进一步限制控件。可移植文档中不包含闭包。

插槽适配层接入 `onValuesChange`，在原生控件编辑时识别发生变化的字段，只把该字段的值按类型交给已绑定的 Worker 回调。本地筛选可以只依赖 React 状态。对于命令字段，渲染进程在切换帧或降级时保留用户的实际编辑，Worker 回显不能覆盖这份记录。回调表按挂载、修订号和帧隔离。保留原生焦点、光标和输入法组合状态。等待新帧时，每个字段保留最后一次编辑，忽略过期回显，下一帧仅交给匹配的回调。点击不转交给新控件。输入法组词期间或编辑尚未得到确认时，先阻止提交，等控件与显示帧一致后再开放。

点击时用 `resolveGenUiForm` 对当前文档求值，再提取该绑定声明的字段。核对字段 ID、名称、类型、选项和默认值是否与已核准的表单一致。必填项缺失、大小越界、暗中替换字段或选项未知时拒绝提交。表格筛选留在本地。主进程按已发布的选项检查提交内容，服务端核对实际目标。同一目标多次读取时，表单沿用稳定的不透明标识。目标变化时，即使字段同名也要撤销旧标识。提交成功只重置 Worker 与渲染进程中对应的表单。

### 按已挂载的插槽读取

同一窗口、插件激活代次、会话、工作区 ID 与路径、环境和语言共用一个 `SurfaceViews` 数据源。分别统计 `badge`、`summary` 和动态 `header` 的订阅数，通过 `plugin.surface.read` 和 `SurfaceReader` 传递所需插槽的并集。需求由宿主观察，不参与查询键或授权判定。先确定需求，再读取内容，让暂时为空的摘要也能在有改动时出现。同一插槽的第二个订阅者复用当前快照。

合并同一轮需求变更。需求扩大时更新一次快照，缩小时撤销不再需要的绑定和订阅，忽略旧需求的迟到结果。最后一个订阅者离开时释放数据源。折叠的摘要可以读取仍在显示的统计值。只挂载徽标时绝不读取状态、比较基准或文件。摘要正文挂载后才启动对应 Worker。

遵循[服务端查询决策](../../implemented/architecture/2026-12-30-github-server-queries.md)，先订阅再读取。复用 [Git 服务端](../../../../plugins/vcs/src/server/index.ts)按规范化工作树路径和数据种类建立的查询键，保留并发读取合并及外部编辑后的重新检查。先让受影响工作树的两项查询失效，再通知消费者，部分写入也一样。插槽合并处理 `reader.changed()`。保留其他原生消费者需要的事件，避免同一插槽收到两次刷新。Worker 不接触 `force`、查询键或缓存。清除临时数据时保留 `ctx.storage`。

### 用一行展示变更并核对提交信息建议

[Git 包](../../../../plugins/vcs/plugin.json)发布一行 `git-changes` 摘要，取代 `versionControl.summary` 和单独的快捷操作区。保留已保存的顺序与可见性。展示本地化标题、比较基准、增删行数和更多菜单。悬浮或键盘聚焦时展示代码、测试、文档、其他文件的分类与合计。每个路径只计一次。点击打开完全相同的原生差异范围。无可用比较基准时显示工作树。干净的工作树仍可能有分支差异或待推送提交。

完整文件集留在服务端。只传输有界的显示数据和操作引用。原生控件提供悬浮、焦点、菜单和可编辑的确认对话框。此行不要求选择路径、打包页面或授权 Worker。[Git 操作校验](../../../../plugins/vcs/src/server/actions.ts)负责可用性、目标核对、拉取、推送、提交和部分成功。仅针对当前全部本地改动确认提交。拒绝空信息、目标改变或过期的核对结果。单独拉取和推送不生成提交信息。

选择提交操作后生成一次建议。Git 插件在自己的偏好设置中提供默认提示词，并整理长度受限的工作树变更说明。服务端通过 `ctx.model.generateText` 调用快速模型。须在签名清单中声明 `model.generate` 并持有有效授权。主进程按宿主的快速模型偏好和默认模型回退规则，发起可取消的纯文本辅助请求，只返回文本，不暴露提供商身份或凭据。禁止后台调用、智能体轮次、工具调用和自动重试。权限被拒、未配置模型或请求失败时仍可手写。用户已编辑、关闭窗口、切换工作树或撤权后，忽略迟到结果。生成信息不会提交或推送。确认后只执行一次核对过的操作。

### 宿主模型

官方插件的 Server 使用 `ctx.model`，由宿主解析偏好、调用模型并管理凭据。界面、Worker 和网页只接收插件选择展示的结果。用户授权按生成内容区分。

- `model.generate` 允许调用 `generateText({ model, prompt, system?, signal? })`。`default` 使用默认聊天模型，`quick` 优先使用快速模型，未设置时回退到默认聊天模型。Git 仅申请此权限，并选择 `quick`。
- `model.image.generate` 单独允许调用 `generateImage({ prompt, signal? })`。只使用默认绘图模型，不回退到聊天模型。返回大小受限的图片列表，每项包含 `mimeType` 与 `base64`。宿主可回收临时文件，不向插件开放文件路径、文件读取接口或凭据。

每次激活最多同时生成一次。只接受指定用途和有长度上限的文本。模型未配置或服务失败时返回稳定的错误码。取消、停用或撤权会中止请求，此后重新授权也不接收旧结果。生成不会启动智能体会话或工具。

## 兼容性与迁移

1. 将操作分发与页面选择分开。沿用现有页面绑定和 GitHub 行为，统一走一条分发路径（AC1–AC3）。
2. 补齐本地字段事件、提交校验和异步反馈，实时视图与回退表单共用适用的能力（AC4–AC6）。
3. 通过共享读取传递挂载需求，先验证查询次数，再迁移文件读取（AC7–AC8）。
4. 增加受权限约束的宿主模型接口，迁移[原生 Git 摘要](../../implemented/architecture/2026-12-28-git-official-package.md)及快捷操作（AC9–AC14）。验证打包交互后退役原有独立区块和逐文件选择契约。

按照[现有兼容性策略](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)配套交付宿主与 SDK 契约，加载新包前核验支持范围。不依据未发布的工作区版本号推断能力，也不另建兼容分发路径。已有只处理点击的视图、路由绑定、聊天文档和保存的选择继续有效。

分支选择、项目设置、工作树创建、克隆与原生差异查看器保留现有控件。分发声明模型访问权的包之前需先发布新扩展清单架构。未申请该权限的现有包继续有效。

## 验收标准

- AC1 — 没有打包页面、面板或页面读取函数的插件，能执行已绑定的命令并打开原生差异视图。没有面板的页面操作仍会在发布时被拒绝。 (verification: unit)
- AC2 — 窗口、激活代次、账号、作用域、实例、修订号或插槽不符，授权被撤销或目标改变时均不产生副作用，覆盖准备期间撤权的情况。伪造的 Worker 消息无法分发命令。 (verification: unit)
- AC3 — 选择 GitHub PR 42 时打开对应 PR。先发起的选择即使更晚返回，也不能覆盖后一次选择。命令和原生差异操作既不会打开插件页面，也不会覆盖记住的 PR。 (verification: Electron)
- AC4 — 在帧延迟下，快速输入、中文组词和多选都保留最终值与焦点。本地编辑触发的服务端请求数为零。过期回调、混合效果按钮和被篡改标签的操作均不生效。 (verification: renderer)
- AC5 — 提交包含未编辑的默认勾选项和用户主动清空的值，排除筛选条件与无关字段，拒绝篡改的选项和缺失的必填值。聊天表单仍然只提交消息。 (verification: renderer)
- AC6 — 连续点击、执行中刷新、Worker 崩溃、授权过期和重新挂载都不会重复写入。执行结束后，回退表单能响应用户新发起的操作。读取失败后旧控件不可操作，迟到的结果不会更新替换后的表单。 (verification: renderer)
- AC7 — 只有徽标的会话不发出状态或文件查询。挂载摘要时每项所需数据只读一次，重复订阅不会增加读取。读取期间关闭摘要，后续迟到结果或失效通知都不能恢复其数据或绑定。 (verification: unit)
- AC8 — 两个窗口同时查看同一工作树时，一次写入只让各相关活动视图刷新一次，其他工作树不受影响，未提交的编辑仍在。首次加载期间的变化不会遗漏。清缓存保留持久化的评审会话关联。 (verification: Electron)
- AC9 — 安装后的 Git 包无需 Worker 或页面权限即可在已保存的位置显示唯一的本地化 `git-changes`。单行展示比较范围和合计，支持键盘与可见性偏好。无文件选择器、第二个快捷操作区或行内编辑器。 (verification: packaged artifact)
- AC10 — 悬浮和聚焦展示可汇总为比较总数的分类，包含测试、文档和其他文件。点击定位到相同的差异范围。提交或提交并推送各生成一次针对工作树的可编辑建议，不写入仓库。确认后全部本地改动只提交一次。取消、空信息和过期工作树均不提交。 (verification: Electron)
- AC11 — 提交被拒时保留信息。提交后推送失败显示修订号，重试只推送。结果未知时不自动重放写操作。 (verification: Electron)
- AC12 — 在相同窄宽度下对比英文、中文的原生概览与打包概览。大量文件与长路径不会扩大文档或要求分页选择。 (verification: packaged artifact)
- AC13 — 有作用域的快速请求使用配置的提示词与快速模型或其默认回退。拒绝、停用、取消和提供商失败均不暴露凭据，也不会覆盖手写内容。徽标、悬浮、单独推送和普通刷新不调用模型。 (verification: unit)
- AC14 — 默认文本请求只使用默认聊天模型。生图须单独授权，只使用绘图模型，返回可用图片数据。无授权、无模型、撤权后重新授权、无效输出或响应超限均不泄露数据或触发其他模型。 (verification: unit)

## 风险

比较结果可能包含已提交的历史。提交建议只使用本地变更上下文。尽量减少发送的元数据，仅由用户发起生成，最终信息交用户确认。不得推断中断的写操作一定失败。
