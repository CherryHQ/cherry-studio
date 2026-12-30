# Agent Note: 插件插槽中的表单、操作与按需读取

Status: proposed

[English](2026-12-31-plugin-slot-interactions.md) | 中文

## 问题

开发者在概览中取消勾选一个改动文件，打开它的差异，再提交其余文件。勾选改变的是草稿，点击文件需要宿主定位到对应的差异，提交则会写入特定的工作树。即使插件没有页面，用户也应该能在同一个紧凑的插槽中完成这三步。只显示工作树徽标的会话无需查询改动文件。

## 现状与证据

- [GenUiRenderer](../../../../packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx) 通过 `onValuesChange` 上报已输入的值。[PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx) 只接了动作。[Worker SDK](../../../../packages/plugin-sdk/src/worker/index.ts) 只绑定本地点击，[通信通道](../../../../src/renderer/services/SurfaceWorker.ts) 等待下一帧时可以忽略点击。若同样处理输入，草稿就可能丢掉最后一个字。用户没动过的默认勾选项也可能不在回调中，[表单求值](../../../../packages/gen-ui-protocol/src/form.ts)时才会补齐。
- 每个 [SurfaceAction](../../../../packages/plugin-sdk/src/server/surfaces.ts) 都带有路由和目标。[发布时](../../../../src/main/services/plugins/SurfacePublication.ts)要求声明面板，[SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts) 取得选择令牌，[插槽适配层](../../../../src/renderer/components/plugins/surfaceModule.tsx)据此打开面板。[发布测试](../../../../src/main/services/plugins/__tests__/SurfacePublication.test.ts)证明，独立摘要可以存在，缺少面板的页面动作会被拒绝。只移除一处校验，调用方仍然只懂页面导航。
- `SurfaceViews` 让多个插槽共享一次读取，服务端却不知道挂载了哪些插槽。Git 的[读取函数](../../../../plugins/vcs/src/server/worktreeBadge.tsx)目前只提供徽标。[声明](../../../../plugins/vcs/src/server/surfaces.ts)将 `git-changes` 交给[原生控件](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx)。[VcsChangesSection](../../../../src/renderer/components/plugins/versionControl/VcsChangesSection.tsx) 和 [useVcsActions](../../../../src/renderer/components/plugins/versionControl/useVcsActions.ts) 维护文件选择、提交说明、操作目标和执行反馈。把两项查询直接放进每次徽标读取，会让侧边栏的每个会话都承担额外开销。

## 限界上下文与领域模型

**插槽**是宿主提供的展示位置。服务端按同一作用域内所有已挂载位置的需求，给出一次**读取快照**。**修订号**标识共同发布的数据和操作。一次**挂载**拥有一个插槽的交互视图，同一修订下能产生多个本地**帧**。**草稿**归属一次挂载和一个业务目标。再次读取同一目标时可以保留草稿，旧的动作引用随旧修订失效。

| 手势 | 负责方 | 效果 |
| --- | --- | --- |
| 编辑、选择或筛选 | Worker 与原生控件 | 在本地更新当前视图 |
| 提交、推送或手动刷新 | 插件服务端 | 对已核验的目标执行一次绑定操作 |
| 查看文件 | 宿主 | 在当前会话定位到已注册的差异来源和文件 |
| 打开拉取请求 | 宿主导航 | 选择页面目标并打开插件面板 |

## 所有权与边界

[GenUI 内容](../../implemented/architecture/2026-12-28-gen-ui-content-protocol.md)和[布局](../../implemented/architecture/2026-12-30-gen-ui-layout-composition.md)描述可渲染的数据。渲染进程负责原生控件、焦点、键盘输入、无障碍和当前显示值。[实时视图](../../implemented/architecture/2026-12-27-gen-ui-live-views.md)负责 React 状态与组件编排。插件的插槽界面代码只在获得授权的[插槽 Worker](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md) 中执行。

插件服务端提供回退文档、展示数据和可用操作。主进程负责保管私有绑定、核验权限和管理每次[发布](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md)的生命周期。[宿主扩展机制](../../implemented/architecture/2026-12-28-plugin-host-extensions.md)继续管理位置、显隐、排序和外围控件。[差异查看器](../../implemented/architecture/2026-12-15-host-diff-surface.md)和工作区向导保留原生交互。

## 不变式

- 一次手势只有一个去向。本地回调与 `actionRef` 互斥。聊天的 `message`、已保存的文档和模型工具均不获得插件操作能力。收到 Worker 帧不会触发操作。
- 只有选择插件页面需要面板。服务端命令和原生宿主操作在没有 `panel`、`readPage` 和 `apps/index.html` 时仍可执行。提交前后都不要求页面导航。
- 当前插槽的回退文档绑定按钮 ID、无障碍标签、可见信息和精确的动作引用。Worker 可以进一步禁用操作，不能替换目标、追加提交字段、篡改已核准的选项或解禁操作。
- 本地编辑不会查询服务端。刷新可以替换可用操作，不能改变已有草稿的业务目标。用户点击时按界面上核对过的有效值提交，包括未编辑的默认值和主动清空的值。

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
  M -->|host action| D[Focus native diff]
  M -->|page selection| P[Open plugin panel]
  M -->|invalid or stale| X[Reject without effect]
```

加载新快照期间，当前修订仍可操作。新快照通过校验后，连同绑定一起替换。丢弃过期的读取结果和帧事件。最新读取失败时撤销绑定，保留的内容在恢复前只读。Worker 超时、校验失败或授权到期时，撤销其回调，回到可以执行相同已核验命令的静态表单。保留仍然适用的编辑，目标变化时要求用户重新核对。恢复时不得自动提交。

主进程拒绝执行中的重复提交。宿主在执行期间锁定相应表单，刷新或 Worker 降级时仍保持锁定，并向原挂载视图反馈进度。异步准备完成后、实际执行前重新检查权限。刷新数据不能取消已经开始的写入。成功时清空已提交的草稿，明确失败时保留草稿并提示本地化错误。结果未知时，先向服务端核实，再允许用户再次写入。本地提交成功而推送失败时，清空已提交的草稿，显示提交版本和推送错误。重试时只执行推送。

作用域失效时释放在途读取、订阅和回调，销毁时中止可取消的工作。已产生写入的操作仍需使相关数据失效。切换账号、替换插件、撤销权限或卸载后，丢弃过期的界面反馈。不得将旧结果应用到另一次挂载，也不得重放手势。

## 可证伪假设与重审条件

徽标与摘要同时出现时，一次共享读取应足够。统计查询次数，覆盖摘要不可见的情形，重复挂载相同消费者不应增加查询。若受限大小的整帧更新跟不上输入，先测量帧开销和编辑延迟，再评估是否调整传输方式。若改动文件过多，必须先在现有限额内保留跨全部文件的选择能力，才能替换原生交互。

## 考虑过的替代方案

直接转发 `onValuesChange` 会丢掉未编辑的默认值。提交时强制打开隐藏页面，会让本地表单依赖另一个页面的生命周期。给 Worker 提供 RPC 客户端，会让它脱离可见控件自行选择操作和目标。另建 VCS 渲染器、引入 Remote DOM 或设计表达式语言会重复建设 React、GenUI 与宿主已有的能力。

## 提案

### 先解析操作，再决定去向

将 `plugin.surface.select` 收敛为 IpcApi 中一个类型安全的 `plugin.surface.invoke` 入口。在发布时扩展[现有契约](../../../../src/shared/utils/pluginSurfaces.ts)。用可辨识联合类型区分页面、宿主操作和命令。发布时将现有路由绑定归入页面类型。目标、校验器和可执行回调保留在主进程，与序列化的快照分开。渲染进程只接收展示数据、引用和输入约束。Worker 拿不到 IPC 客户端、函数句柄或可任意调用的方法名。

| 主进程绑定 | 来自视图的输入 | 结果 |
| --- | --- | --- |
| 页面 | 精确引用 | 现有 `{ ref, route, target }` 绑定产生选择令牌。只有这条路径能调用 `rememberSelection` 并打开面板。以最后一次导航为准。 |
| 宿主 | 精确引用 | 返回类型和范围都受限的宿主请求。先支持 `openDiffReview`，定位已注册来源中的差异范围和文件。宿主在打开前再次核对当前会话。 |
| 命令 | 精确引用和允许提交的字段 | 服务端校验输入，执行已绑定的操作并接收取消信号。向原表单返回有大小限制的结果，不生成选择令牌。 |

渲染进程只接受用户对当前可见且可用控件的真实操作。主进程从发送方确定窗口，核验插件激活代次、账号生命周期、作用域、实例、修订号、插槽、引用、授权和资源归属。保留已有的宿主确认步骤。执行前拒绝混合效果、缺失或重复的绑定以及过期提交。调用方传入的方法、分支、路径和网址均不能作为授权依据。固定的标题栏路由、启动入口和 WebView 审批沿用原有流程。

### 让 Worker 控制表单字段

拟议的 Worker SDK 沿用 React 状态。服务端提供按钮的引用和标签。宿主提供执行状态，挂载时恢复表单。下面的片段只展示提交部分。

```tsx
function CommitForm({ commitRef, label, messageLabel, initialMessage, pending, hasSelection }: Props) {
  const [message, setMessage] = useState(initialMessage)
  return (
    <ui.Stack>
      <ui.Input id="message" name="message" label={messageLabel} multiline value={message} onChange={setMessage} />
      <ui.Button id="commit" label={label} actionRef={commitRef} disabled={pending || !hasSelection || !message.trim()} />
    </ui.Stack>
  )
}
```

`Input`、`Select`、`RadioGroup` 和 `CheckboxGroup` 支持带类型的 `value` 与 `onChange(value)`。多选值保留为数组。单个复选框与文件按钮并列，拥有独立的无障碍名称。回退表单复用相同的宿主控件和字段校验。宿主在两种模式下都强制执行忙碌和不可用状态。实时视图的 `disabled` 属性只能进一步限制控件。可移植文档中不包含闭包。

插槽适配层接入 `onValuesChange`，在原生控件编辑时识别发生变化的字段，只把该字段的值按类型交给已绑定的 Worker 回调。本地筛选可以只依赖 React 状态。对于命令字段，渲染进程在切换帧或降级时保留用户的实际编辑，Worker 回显不能覆盖这份记录。回调表按挂载、修订号和帧隔离。保留原生焦点、光标和输入法组合状态。等待新帧时，每个字段保留最后一次编辑，忽略过期回显，下一帧仅交给匹配的回调。点击不转交给新控件。输入法组词期间或编辑尚未得到确认时，先阻止提交，等控件与显示帧一致后再开放。

点击时用 `resolveGenUiForm` 对当前文档求值，再提取该绑定声明的字段。核对字段 ID、名称、类型、选项和默认值是否与已核准的表单一致。必填项缺失、大小越界、暗中替换字段或选项未知时拒绝提交。表格筛选留在本地。Worker 无权伪造用户勾选的文件。主进程按已发布的选项检查提交内容，服务端核对实际目标。同一目标多次读取时，表单沿用稳定的不透明标识。目标变化时，即使字段同名也要撤销旧标识。提交成功只重置 Worker 与渲染进程中对应的表单。

### 按已挂载的插槽读取

同一窗口、插件激活代次、会话、工作区 ID 与路径、环境和语言共用一个 `SurfaceViews` 数据源。分别统计 `badge`、`summary` 和动态 `header` 的订阅数，通过 `plugin.surface.read` 和 `SurfaceReader` 传递所需插槽的并集。需求由宿主观察，不参与查询键或授权判定。先确定需求，再读取内容，让暂时为空的摘要也能在有改动时出现。同一插槽的第二个订阅者复用当前快照。

合并同一轮需求变更。需求扩大时更新一次快照，缩小时撤销不再需要的绑定和订阅，忽略旧需求的迟到结果。最后一个订阅者离开时释放数据源。折叠的摘要可以读取仍在显示的统计值。只挂载徽标时绝不读取 `changes.working` 或 `changes.status`。摘要正文挂载后才启动对应 Worker。

遵循[服务端查询决策](../../implemented/architecture/2026-12-30-github-server-queries.md)，先订阅再读取。复用 [Git 服务端](../../../../plugins/vcs/src/server/index.ts)按规范化工作树路径和数据种类建立的查询键，保留并发读取合并及外部编辑后的重新检查。先让受影响工作树的两项查询失效，再通知消费者，部分写入也一样。插槽合并处理 `reader.changed()`。保留其他原生消费者需要的事件，避免同一插槽收到两次刷新。Worker 不接触 `force`、查询键或缓存。清除临时数据时保留 `ctx.storage`。

### 先迁移 Git 改动摘要

将 `git-changes` 的界面编排移入 [Git 包](../../../../plugins/vcs/plugin.json)。用一个常规 `summary` 替换 Git 的 `versionControl.summary`，保留 ID、顺序、显隐偏好、翻译、图标和折叠行为。包内提供静态 GenUI 回退文档和通过 `ui.worker` 授权的签名摘要 Worker。Git 无需面板。宿主绘制分区外框，原有计数位置允许展示受限的只读 GenUI 文本，分别着色显示增删行数，两者均为零时显示文件数。其他摘要仍可使用数字计数。

以[原生交互测试](../../../../src/renderer/components/plugins/versionControl/__tests__/VcsChangesSection.test.tsx)为起点。没有工作区、差异范围或文件时隐藏该分区。保留路径标签、每个文件的增删统计、文件与复选框的独立焦点、多行编辑和主次操作。新增文件默认选中，保留仍存在文件的排除状态，移除已消失文件的排除记录。点击文件名只打开对应差异，不改变勾选状态。

开始编辑时将草稿绑定到原工作树和分支。为每个文件下发稳定的不透明选项标识，提交时由服务端还原选择。复用 [Git 操作校验](../../../../plugins/vcs/src/server/actions.ts)和现有写入流程。说明为空白、未选文件、选项已过期或目标变化时，在写入前拒绝操作。切换分支后不得直接沿用旧草稿提交，应刷新界面，让用户明确核对新目标。

## 兼容性与迁移

1. 将操作分发与页面选择分开。沿用现有页面绑定和 GitHub 行为，统一走一条分发路径（AC1–AC3）。
2. 补齐本地字段事件、提交校验和异步反馈，实时视图与回退表单共用适用的能力（AC4–AC6）。
3. 通过共享读取传递挂载需求，先验证查询次数，再迁移文件读取（AC7–AC8）。
4. 打包验证交互等价后，只替换[原生 Git 摘要](../../implemented/architecture/2026-12-28-git-official-package.md)（AC9–AC12）。在最后一个消费者迁出时移除被替代的适配器和声明。快捷操作仍使用的共享 Hook 继续保留。

按照[现有兼容性策略](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)配套交付宿主与 SDK 契约，加载新包前核验支持范围。不依据未发布的工作区版本号推断能力，也不另建兼容分发路径。已有只处理点击的视图、路由绑定、聊天文档和保存的选择继续有效。

后续迁移由实际交互需求决定。快捷操作需要确认交互，分支选择需要键盘搜索和分页，设置需要项目上下文，克隆需要进度和取消。逐项验证交互等价后再迁移，本提案保留这些现有控件。

## 验收标准

- AC1 — 没有打包页面、面板或页面读取函数的插件，能执行已绑定的命令并打开原生差异视图。没有面板的页面操作仍会在发布时被拒绝。 (verification: unit)
- AC2 — 窗口、激活代次、账号、作用域、实例、修订号或插槽不符，授权被撤销或目标改变时均不产生副作用，覆盖准备期间撤权的情况。伪造的 Worker 消息无法分发命令。 (verification: unit)
- AC3 — 选择 GitHub PR 42 时打开对应 PR。先发起的选择即使更晚返回，也不能覆盖后一次选择。命令和原生差异操作既不会打开插件页面，也不会覆盖记住的 PR。 (verification: Electron)
- AC4 — 在帧延迟下，快速输入、中文组词和多选都保留最终值与焦点。本地编辑触发的服务端请求数为零。过期回调、混合效果按钮和被篡改标签的操作均不生效。 (verification: renderer)
- AC5 — 提交包含未编辑的默认勾选项和用户主动清空的值，排除筛选条件与无关字段，拒绝篡改的选项和缺失的必填值。聊天表单仍然只提交消息。 (verification: renderer)
- AC6 — 连续点击、执行中刷新、Worker 崩溃、授权过期和重新挂载都不会重复写入。执行结束后，回退表单能响应用户新发起的操作。读取失败后旧控件不可操作，迟到的结果不会更新替换后的表单。 (verification: renderer)
- AC7 — 只有徽标的会话不发出状态或文件查询。挂载摘要时每项所需数据只读一次，重复订阅不会增加读取。读取期间关闭摘要，后续迟到结果或失效通知都不能恢复其数据或绑定。 (verification: unit)
- AC8 — 两个窗口同时查看同一工作树时，一次写入只让各相关活动视图刷新一次，其他工作树不受影响，未提交的编辑仍在。首次加载期间的变化不会遗漏。清缓存保留持久化的评审会话关联。 (verification: Electron)
- AC9 — 安装 Git 包后，无论是否批准 Worker，都只在保存的位置显示一个本地化的 `git-changes`，无需页面资源。隐藏、无改动、折叠和展开状态与原生基线一致，覆盖统计值和键盘导航。 (verification: packaged artifact)
- AC10 — 在临时仓库取消勾选一个文件，打开其原生差异，增删文件并刷新。最终只有勾选的路径进入提交。说明为空白、没有勾选文件或切换分支时均不会产生提交。 (verification: Electron)
- AC11 — 提交失败保留编辑。提交成功后推送失败会显示提交版本并清空已提交的编辑。重试推送后历史中只有一次新提交。结果未知时主动核实，不自动重放。 (verification: Electron)
- AC12 — 用中英文在同一窄栏宽度对照原生摘要和打包摘要。在现有文档、帧和属性限制内，长路径和大量文件仍可完整选择，实际提交的文件与用户核对过的选择一致。 (verification: packaged artifact)

## 风险

文件数量和长路径可能使帧大小超限。用真实仓库覆盖边界，记录对照截图、勾选路径和最终提交历史。保留宿主校验与大小限制。窗口断开无法证明写入失败，应单独核实操作结果，不能根据发起操作的控件是否仍存在来判断。
