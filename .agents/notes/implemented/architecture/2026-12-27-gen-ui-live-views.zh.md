# Agent Note: GenUI 实时视图中的 React 状态与事件

Status: implemented

[English](2026-12-27-gen-ui-live-views.md) | 中文

## 问题

评审者在概览中点击“只看失败项”，列表刷新后从剩余条目中打开一条评审。筛选条件属于当前视图，评审列表由插件服务端提供，点击能打开哪条评审由宿主决定。离线查看昨天的回答时，读者仍应看到当时的失败记录。怎样让作者用 React 写一次筛选逻辑，同时让这些状态各自按需更新和失效？

## 现状与证据

[GenUI 组合与交互](2026-12-27-gen-ui-composition.md)已经支持局部字段编辑、标签页与表格排序。[服务端 JSX 运行时](../../../../packages/plugin-sdk/src/server/genUi.ts)调用节点构造函数并移除 JSX 元数据。它发布的是数据，没有能保留 Hook 状态的 React 根。[Button](../../../../packages/gen-ui-protocol/src/schema.ts) 必须在 `message` 和 `actionRef` 中二选一。把 `onClick` 塞进文档无法保留闭包。

Chromium 原型在 Web Worker 中生成筛选后的列表，交给宿主的 [GenUiRenderer](../../../../packages/ui/src/components/composites/gen-ui/gen-ui-renderer.tsx) 渲染。在同一个 React 根上更新 props 能保留筛选条件。独立的插槽测试复现了替换根时筛选条件被重置的问题。[插件插槽决策](2026-12-27-plugin-slot-web-worker.md)记录了两次实验，并负责包准入、挂载、账号生命周期与 Worker 终止。

## 限界上下文与领域模型

| 概念 | 含义 |
| --- | --- |
| 数据快照 | 宿主为一组不可变的展示数据与已批准动作分配 `revision`。刷新可以替换这组数据。 |
| 视图 | 每个 `mountId` 拥有一个 React 根及其局部状态。多个视图可以共用一份快照。 |
| 帧 | 某份快照的一次完整呈现。局部编辑可在同一版本上产生多帧。只有已接纳的当前帧可交互。 |
| 元素 | 排序变化后，稳定的 `id` 仍指向同一个对象。React 的 `key` 控制 Worker 内的组件身份。两者都不授予权限。 |
| 事件 | 一帧中的某个控件可以调用局部处理函数，或请求已绑定的宿主动作。宿主接纳该帧时就确定事件去向。 |

## 所有权与边界

- 插件服务端提供数据、已翻译的标签和不透明引用。限定权限的 RPC 上下文留在服务端。
- 插件作者在独立的 Web Worker 入口中使用常规 React TSX。React 在此管理 Hook 状态、计算派生值并保留回调。
- 宿主将完整帧接入现有的[组件目录](../../../../packages/gen-ui-protocol/src/catalog.ts)、[结构校验](../../../../packages/gen-ui-protocol/src/checks.ts)和 [json-render 注册表](../../../../packages/ui/src/components/composites/gen-ui/registry.tsx)。Cherry 控件负责布局、主题、焦点、键盘输入和无障碍支持。
- 聊天保留原始 `render_ui` 输入。可移植的[协议核心](2026-12-14-gen-ui-protocol-core-module.md)继续独立于 React、Worker 和插件身份。

## 不变量

1. 一次手势只有一个去向。局部处理函数不能分发业务动作。缺失的绑定不能变成聊天消息提交。
2. 同一范围内更新 props 时保留 React 根。展示树与事件映射一起替换。执行前先排除已失效的挂载实例、版本或帧。
3. 只有可序列化数据能跨越边界。可移植文档不接收函数、React 元素、DOM 事件、CSS 或可执行字符串。
4. 局部状态不能修改数据快照、改变另一个挂载实例或隐式触发服务端读取。历史回放与文本导出都不能恢复实时绑定。

## 生命周期、故障与恢复

```mermaid
flowchart TD
  Chat[Chat or saved input] --> Check[GenUI checks for the source]
  Server[Plugin server TSX] -->|fallback| Check
  Server -->|display props| Root[React root in Web Worker]
  Root -->|complete frame| Host[Host checks mount and binds events]
  Server -->|approved button contents| Host
  Host --> Check
  Check --> UI[Cherry controls via GenUiRenderer]
  UI -->|local click| Local[Host checks current event]
  Local -->|event ID| Root
  UI -->|business click| Select[Host validates current selection]
  UI -->|chat message| Reply[Chat checks submission]
```

接纳新快照时，撤销上一帧的回调，在同一个根上更新 props，首个有效帧到达前展示当前快照的降级文档。仅发生局部变化时，保留已接纳帧，直到替代帧通过校验。丢弃迟到的输出。当前帧格式错误或 Worker 无响应时，按[插槽恢复策略](2026-12-27-plugin-slot-web-worker.md)处理。重新挂载时从最新数据和全新的局部状态开始，不重放事件。

## 可证伪假设与重审条件

短摘要采用完整帧。在打包版 Electron 中，用合成数据将展示属性和投影后节点数分别推到 65,536 个 UTF-16 码元和 1,024 个节点的上限，连续切换 20 次后原按钮仍保留焦点。提高上限或引入增量更新前要复测延迟与元素复用。图表缺少的编码能力仍需在组件目录中解决。

## 考虑过的替代方案

为派生值设计 `Computed` 表达式语言会重复 JavaScript 已有的功能。远程 DOM 还需要复现 Cherry 控件已经提供的浏览器行为。自带样式的编辑器仍适合 WebView。即使迁移到 OpenUI，宿主仍需决定事件归属与回放规则。

## 决策

### 编写交互

[Worker SDK](../../../../packages/plugin-sdk/src/worker/index.ts) 使用常规 React JSX 转换。服务端提供本地化标签与稳定的条目 ID。下面简化的 [GitHub 视图](../../../../plugins/github/src/worker/ReviewSummary.tsx)直接筛选当前快照，无需查询服务端。

```tsx
import { useState } from 'react'
import { mountView, ui } from '@cherrystudio/plugin-sdk/gen-ui/worker'

type Props = {
  items: { id: string; label: string; openRef: string; failed: boolean }[]
  showFailed: string
  showAll: string
}

function Summary({ items, showFailed, showAll }: Props) {
  const [filtered, setFiltered] = useState(false)
  return (
    <ui.Stack id="list">
      <ui.Button id="filter" label={filtered ? showAll : showFailed} onClick={() => setFiltered((v) => !v)} />
      {items.filter((row) => !filtered || row.failed).map(({ id, label, openRef }) => (
        <ui.Button key={id} id={id} label={label} actionRef={openRef} />
      ))}
    </ui.Stack>
  )
}

mountView(Summary)
```

Worker 入口把 React 和配套的自定义渲染器打进同一个包。每次 React 提交后，适配器通过 `postMessage` 发送完整的组件树和临时事件表，闭包留在 Worker 内。宿主在原有插槽中创建真实控件。整个流程无需在 Worker 中模拟 DOM，也无需单独部署 JSX 编译服务或后端。

### 分发一次手势

Worker 可按[布局规则](2026-12-30-gen-ui-layout-composition.md)在已绑定动作内对获批内容重新分组。帧替换、手势分发和回调失效继续遵循本文规则。

| 作者输入 | 宿主接纳的表示与效果 |
| --- | --- |
| `onClick` | Worker 在临时表中发送按钮 ID 与 `eventId`。该按钮不带业务引用或消息。用户实际激活控件后，宿主只向 Worker 回送限定在当前视图的事件。React 可以据此提交下一帧。 |
| `actionRef` | 按钮 ID、无障碍标签和完整引用必须与当前插槽降级文档中的同一个已绑定按钮一致。宿主恢复省略的内容，只有按顺序保留全部获批叶节点时才接受重新分组。只有用户激活控件才能进入 `plugin.surface.select`，由主进程解析目标。 |
| `message` | 聊天校验字段并提交用户消息。插件帧拒绝这种效果。聊天拒绝插件引用与事件表。 |

宿主将每帧和每个事件绑定到 `mountId`、`revision` 以及在该版本内单调递增的 `frame`，根据通道确定归属。用户操作时，宿主检查对应帧是否仍在显示。Worker 在调用闭包前也要核对当前事件处理表。

对于局部按钮，宿主先检查表项，分配与全部业务引用互不冲突的私有引用，沿用 `actionRef` 形式接入渲染器的 `actions` 映射，然后执行严格的文档校验。拒绝重复、悬空或混合的绑定。完整投影通过结构定义、组合与来源校验后才能发布。私有引用不发给主进程，也不写入存储。替换或卸载时撤销过期回调。

## 兼容性与迁移

[插件插槽交互提案](../../proposed/architecture/2026-12-31-plugin-slot-interactions.md)计划将本地点击扩展到受控字段，并为已绑定的操作求出表单有效值。交付前仍沿用只支持点击的回调契约。React 状态继续留在本地，可移植的聊天文档保持现有行为。

静态文档与降级文档继续使用现有服务端 JSX 导入源。只有需要自定义交互的视图才启用 Worker 入口。现有字段、标签页和排序继续由原来的组件管理。首个新增回调为 `Button.onClick`。本次不引入受控字段回调、通用服务端命令或模型编写的程序。临时帧不写入历史，也不扩展模型工具的输入结构。

## 后果

[React 自定义渲染器 API](https://github.com/react/react/blob/main/packages/react-reconciler/README.md) 仍处于实验阶段。Worker 适配器应配套管理 React 与协调器的版本。升级任一依赖前验证状态保留、焦点和事件失效。限制队列长度并丢弃已被替代的帧，避免局部交互导致任务无限积压。

[宿主通道](../../../../src/renderer/services/SurfaceWorker.ts)接收完整的 JSON 帧，每帧最多 262,144 个 UTF-16 码元。它只保留最新的待处理快照，不会把点击排到将来的帧中。即使 React 保持原状态，适配器也会确认收到点击。

## 验证

- AC1 — 在打包版 Electron 中，`trialCheck.mjs` 用鼠标、回车键和空格键切换筛选。按钮保留焦点，徽标不变，未增加读取或选择。
- AC2 — `plugins/github/tests/build.test.ts` 用两个独立 Worker 处理重新排序的属性。`PluginSurfaceWorker.test.tsx` 验证重新挂载、合并更新和过期事件。测试中故意在刷新时重建 React 根会丢失筛选条件。
- AC3 — `PluginSurfaceWorker.test.tsx` 拒绝互换的引用、其他插槽的按钮、被修改的标签和伪造的子节点。在双视图 Electron 试跑中，主动发送导航消息未打开页面，下一次获准的点击只打开 PR 17。
- AC4 — 同一组渲染测试拒绝混合用途按钮、重复或悬空的事件、非法树和超限帧，并验证宿主终止 Worker、释放其 URL，只保留当前降级文档的有效操作。
- AC5 — `genUi.test.tsx` 覆盖服务端 JSX。`GenUiTool.test.ts` 检查聊天纠错。`MessageGenUi.test.tsx` 和 `find.test.ts` 验证已保存内容仍可阅读、原始输入不变，复制或导出不会恢复 Worker 代码或动作绑定。
