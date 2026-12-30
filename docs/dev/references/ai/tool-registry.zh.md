---
description: 统一的 aiSdk ToolEntry 注册表，涵盖内置 web/kb 工具、MCP 同步、元工具和延迟暴露
sources:
  - src/main/services/plugins/builtin
  - src/main/services/plugins/builtinAgentPlugins.ts
  - src/main/ai/tools/adapters/aiSdk
  - src/main/ai/tools/adapters/claudeCode/agentTools.ts
  - src/main/ai/mcp/McpCatalogService.ts
  - src/main/ai/mcp/createMcpBridgeServer.ts
---

# 工具注册表

[English](tool-registry.md) | 中文

## 模型

```ts
interface ToolEntry {
  name: string         // wire-name, what the LLM emits in tool_calls
  namespace: string    // ownership key (web, kb, mcp:<serverId>, meta) — never shown to the model
  namespaceLabel?: string // what `tool_search` groups by and shows; defaults to `namespace`
  description: string  // one-line summary for `tool_search`
  defer: 'never' | 'always' | 'auto'
  tool: Tool           // AI SDK Tool (schema + execute + needsApproval + toModelOutput)
  applies?(scope): boolean
}
```

`registry`（`src/main/ai/tools/adapters/aiSdk/registry.ts`）是进程级单例。
`AiService.onInit()` 调用唯一的 `registerBuiltinTools()` 入口；请求准备阶段再通过
`buildAgentParams` 读取注册表。Agent 会话运行时构建自己的原生工具接口。例如，
`tools/adapters/claudeCode/agentTools.ts` 合并 Claude 描述符和 MCP 工具，
不使用这个 AI SDK `ToolRegistry`。

测试使用独立的 `new ToolRegistry()`，避免污染单例。

## 线上名称约定

双下划线用作分段分隔符，因此段内的单个 `_` 不会产生歧义：

| 来源 | 名称模式 | 示例 |
|---|---|---|
| 内置 | 固定线上名称（`<namespace>_<verb>`） | `web_search`、`kb_search` |
| MCP（AI SDK） | `mcp__<server-slug>__<tool-slug>_<identity-digest>` | `mcp__gmail__sendMessage_a1b2c3d4e5f60718293a` |
| 元工具 | `tool_<verb>` | `tool_search`、`tool_invoke`、`tool_inspect`（另有 Code Mode 显式开启时注入的 `tool_exec`，见下文） |

内置线上名称位于 `@shared/ai/builtinTools`，使用单下划线，例如 `web_search`，
不采用 MCP 的 `__` 分段约定。AI SDK MCP 摘要由稳定服务器 ID 和原始协议工具名生成。
可读名称通过 `tiny-pinyin` 将汉字转为拼音，使 CJK 名称仍有可辨识的分段；
假名和韩文不会被转写，会退回到 `server` / `tool` 加摘要。
Claude Code 保留自己独立的运行时命名约定。

## 内置工具

[Agent 设置目录](../../../../src/shared/ai/builtinPluginTools.ts)只列出用户可配置的选项。
[AI SDK 适配器](../../../../src/main/ai/tools/adapters/aiSdk/builtin/builtinPluginTools.ts)根据请求可用的能力选择聊天工具。

| 命名空间 | 工具 | 当前启用条件 |
|---|---|---|
| `web` | `web_search`、`web_fetch` | 已选择客户端 web 路由 |
| `kb` | `kb_list`、`kb_search`、`kb_read`、`kb_manage` | 至少有一个请求范围内的知识库 |
| `file` | `read_file` | 存在第一方对话附件 |
| `fs` | `fs_read` | 可以读回已持久化或卸载的工具输出 |
| `automation` | `automation_repl`、`automation_repl_reset` | 请求启用了内置浏览器或计算机使用 |
| `mcp_resource` | `mcp_resource_list`、`mcp_resource_read` | 至少有一个请求范围内的 MCP 资源服务器 |
| `image` | `generate_image` | 助手已启用且已配置绘图模型 |
| `ui` | `render_ui` | 对话开启了内联 UI，始终直接提供给模型 |

启动时，`registerBuiltinTools` 加载内置插件声明的工厂。浏览器与计算机使用共用一组工具。
宿主直接注册附件读取、输出分页和 MCP 资源工具。选择工具时，各条目的 `applies` 检查请求范围，
所以停用插件无需重建进程注册表。需要审批的内置工具保留在内联集合中。执行前适配器会复查
组件是否停用、是否新增审批要求，防止旧的工具选择绕过最新设置。

## MCP 工具

`src/main/ai/tools/adapters/aiSdk/mcp/`：

- `resolveAssistantMcpToolIds`：助手启用的 MCP 服务器和逐工具禁用列表生成工具 ID 集合。
- `mcpTools.syncMcpToolsToRegistry({ selectedToolIds })`：通过
  `McpCatalogService.listTools` 扫描活跃服务器的纯缓存目录，匹配完整工具 ID，
  仅将精确选中的工具注册为 `ToolEntry`，其 `tool.execute` 通过 MCP 传输执行。
  一旦所有选中 ID 都已匹配就提前停止扫描。所有权使用稳定的
  `namespace: mcp:<serverId>`，从不取决于显示名称；`tool_search` 使用
  `namespaceLabel: mcp:<serverName>` 分组并显示给模型。
  助手工具注册表跳过[官方插件托管的服务器](../plugin/README.md#mount-a-plugins-mcp-tools)。
  只有为 Agent 显式选择这些服务器后，宿主才会为其建立桥接。

同步是幂等的，旧条目会在下一次同步中被覆盖。

助手和 Agent 工具目录在面向模型的发现过程中应用 MCP Apps 可见性。
MCP 运行时在执行前也会在来源连接上检查同一可见性，包括通过延迟工具发起的调用。
来源目录保留仅供 App 使用的条目，以供设置界面和 App 访问。

成功的助手 MCP 工具结果可以携带主机签发的 App 引用。
已保存的结果进入视图时，桌面主机会重新检查话题的 MCP 选择和服务器工具声明。
已声明的外部来源得到确认后，App 才会内联渲染。
超大结果会在渲染器投影中保留 App 标记；主机在启动 App 前恢复已卸载的结果。
如果话题或助手失去来源访问权，主机会释放待启动和已挂载的 App。

### 读取工具目录不会阻塞 MCP

`McpCatalogService` 将工具目录分为**读取**接口和**写入/刷新**路径：

- **`listTools(serverId)`** 只读取共享的 `mcp.tools.<serverId>` 缓存，
  **绝不连接**上游 MCP 服务器。构建 Agent/聊天工具接口的所有热路径都使用它：
  Claude Code SDK 桥接器 `createMcpBridgeServer`、`buildMcpToolMetadata`、
  Agent 工具策略 `agentTools.listMcpDescriptors` 和上述两个 AI SDK 适配器。
  因此失效或缓慢的服务器不会阻塞 Agent/聊天启动（问题 #16242）。
- **`refreshTools(serverId)`**（以及私有的 `listToolsForServer`）是连接、列举并写入缓存的实时路径。
  它完全由后台预热程序驱动：`onReady` 时的 `prewarmActiveServerTools`、
  `onToolListChanged` 刷新、渲染器通过 `useAgentTools` 发起的按需 `refreshTools`、
  服务器启用开关和 `restartServer`。

`listTools` 首次发现从未预热的服务器时，也会触发一次非阻塞的 `refreshTools`。
缓存 `undefined` 与已预热但为空的 `[]` 不同，因此无界面或定时启动可以自行预热，
而不会反复探测失效服务器。

托管服务器跳过启动预热。首次发现工具时，列表可能暂时为空。缓存变化后，桥接层发出
`tools/list_changed` 通知，客户端可以重新获取列表。切换插件版本时，宿主让旧列表和旧连接失效。
如果发现失败，列表保持为空，直到重试成功。用户无需重新为 Agent 选择服务器。

## 元工具

`src/main/ai/tools/adapters/aiSdk/meta/` 定义四个工具，
让模型以先搜索、后调用的方式使用注册表。前三个在请求延迟工具时注入；
`tool_exec` 仅在助理启用 Code Mode 时注入：

| 工具 | 是否注入 | 用途 |
|---|---|---|
| `tool_search` | 延迟时 | 按命名空间和查询浏览延迟工具池，返回简短描述 |
| `tool_inspect` | 延迟时 | 输出某个工具的 JSDoc 桩，提供正确调用所需的信息 |
| `tool_invoke` | 延迟时 | 按名称和 JSON 参数调用注册表中的工具 |
| `tool_exec` | 仅 Code Mode 显式开启 | 工作线程 JS 执行，桥接完整注册表（`meta/exec/runtime.ts` 校验参数并拒绝需审批工具；`src/main/ai/tools/codeMode/worker.ts` 的隔离**不是**安全沙箱，因此该工具本身设为 `needsApproval`，用户逐个审批每个单元格）——在一轮内串联多次调用；只有单元格的返回值和其捕获的日志进入上下文 |

只有请求确实延迟了工具时，`applyDeferExposition` 才会把搜索、检查和调用工具加入工具集。
`tool_exec` 仅在助理启用 Code Mode（`settings.enableCodeMode`，issue #25379）时加入，见下文。

## 延迟暴露

`src/main/ai/tools/adapters/aiSdk/exposition/`：

- `shouldDefer(entries, contextWindow, options?)` 返回要延迟的名称集合。
  除简单阈值外，还有两个条件：
  - **MIN_AUTO_DEFER_COUNT**：自动延迟池必须足够大，先搜索再调用才比直接内联合算。
  - **META_TOOLS_OVERHEAD_TOKENS**：估算节省量必须超过元工具本身的静态提示词开销。
      否则，小工具集和小上下文模型可能触发延迟，却反而增加 token 消耗。
  - Code Mode 显式开启（`forceDeferAuto`）会绕过以上两个门槛，延迟每一个
    `auto` 工具，使搜索加执行的路径在小工具池和小上下文本地模型上也可用。
    `never` 条目（需审批工具）在任何模式下仍不延迟；直接呈现工具
    （`render_ui`、`generate_image`）在任何模式下也从不延迟，因为其直接调用部件
    承载内联表单、图片预览和 Markdown 图片导出，且所有间接路径都会拒绝它们。

- `applyDeferExposition(tools, registry, contextWindow, options?)` 从 `tools` 移除延迟名称，
  在延迟时注入 `tool_search` / `tool_inspect` / `tool_invoke`，并在
  `codeModeEnabled` 设置时额外注入 `tool_exec`；同时返回系统提示词
  `<DEFERRED_TOOLS>` 部分需要列举的条目，让模型知道有哪些命名空间。
  Code Mode 开启且工具集非空但没有工具被延迟时，只加入 `tool_exec`——
  搜索、检查和调用工具没有可浏览的延迟池。空工具选择保持早退，不注入任何工具：
  没有可用工具时单元格无注册表可调用，因此 Code Mode 要求工具池非空
  （`buildAgentParams` 的模型能力和显式禁用工具门槛仍先行适用）。

**需要审批的工具绝不延迟。** `defer` 和 `needsApproval` 使用同一份 MCP 审批决定。
需要用户同意的工具会保留在内联集合中。
如果延迟，它就不在 SDK 工具集中，审批门禁不会触发，只能通过没有审批卡的
`tool_invoke` 访问。运行时还有后备检查：`tool_invoke` / `tool_exec`
在执行时调用 `isApprovalGated`，拒绝需审批工具，包括 `registry.getByName(any-name)`
路径，并引导模型改为直接内联调用。参见[工具审批](./tool-approval.md)。

`tool_exec` **仅在**助理启用 Code Mode（`settings.enableCodeMode`，issue #25379）
且请求工具选择非空时注入。注入位置（`applyDeferExposition.ts`）有意将其置于该显式开启之后，
因为其 `worker_threads` + `new Function` 工作线程隔离（**不是**安全沙箱，见 `codeMode/runtime.ts`）
以完整注册表访问运行模型生成的代码，这是默认路径有意避开的权限面。
暴露本身从不运行单元格：`tool_exec` 声明了 `needsApproval`，因此用户在代码执行前逐个审批每个单元格的精确代码，
而受限的 QuickJS 替换（#21313 跟踪）是去掉该门禁的前提。
存在延迟池时，延迟工具的系统提示词会增加一项 `tool_exec` 用法；Code Mode 开启但没有工具被延迟时，
提示词只保留 `<code-mode>` 部分来教授 `tool_exec`（在无延迟池可浏览时，
搜索、检查和调用工具从不被宣传）。
嵌套 `tools.invoke` 调用在审批检查和分派之前按目标工具的输入 schema 校验参数——
与 `tool_invoke` 的 Guard B 一致，使嵌套路径与内联路径比较同一份输入。
`timeout (60s)`、中止传播和审批拒绝（需审批工具必须直接调用）按 `meta/exec/runtime.ts` 的文档适用。
直接呈现工具 `render_ui` 和 `generate_image` 同样拒绝嵌套调用——无论在 `tool_exec` 单元格中
还是 `tool_invoke`/`tool_inspect` 中——因为只有直接调用才会发出其命名的部件。
嵌套结果在主机上捕获，并使用嵌套工具自己的模型投影；该投影和 MCP App 顶层提升都只在
单元格原样返回捕获结果时适用——匹配按主机捕获值进行，不按返回值形状猜测，因此过滤后的 App 结果
（例如只返回计数）既不向模型泄漏其信封，也不宣传一个启动身份无法校验的卡片，
而完整的返回 MCP 结果会通过 MCP 格式化器以类型化媒体进入模型（包括截图图片块，含混合内容）。
嵌套工具的可信终止失败在跨工作线程转移之前于主机捕获，被重新标记到外层 `tool_exec` 输出上，
并按请求记录，使循环终止独立于单元格返回值而停止——包括审批恢复执行之后：
该执行不会成为已记录的步骤，而是在下一次供应商请求前由 `prepareStep` 捕获；
嵌套调用还接收一个中止信号合并了请求信号与单元格（超时/中止）信号的请求上下文。
在 `tool_exec` 内运行的可引用的网络/知识库查找只能通过外层 `tool_exec` 结果返回，
因此 `citations.ts` 无法解析其 ID——需要引用的模型应通过 `tool_invoke` 或直接调用这些查找。

这一说明仅适用于 AI SDK 注册表。Pi Agent 运行时在自己的会话工具中使用
Pi 1.0 原生的 `codemode`、`tool_search` 和 MCP 扩展，
参见 [Pi 代码模式](./agent-session-runtime.md#pi-code-mode)。

## `applies` 与工具调用修复

- `applies(scope: ToolApplyScope)` 是 `registry.selectActive` 使用的逐条目谓词。
  异常会被捕获、记录警告，并视为不活跃。
- `createAiRepair(...)`（`tools/adapters/aiSdk/repair.ts`）通过
  `experimental_repairToolCall` 传给 AI SDK。模型输出**格式错误的参数**
  （`InvalidToolInputError`）时，修复函数先尝试在本地规范化输入。随后使用同一模型发起一次后续生成，
  并按工具的输入 schema 校验结果。若该生成正常完成但结果仍无效，则再允许一次尝试，
  除非聊天请求设置了 `maxRetries: 0`。
  MCP 协议名称别名只在完整请求目录中解析，包括延迟工具。
  唯一的直接匹配还必须属于内联集合。未知、歧义和直接调用延迟工具的情况
  各自返回带恢复提示的诊断，不会猜测选择服务器。
- `createMcpAliasMiddleware(...)` 在 SDK 创建 UI 部件、审批记录或保存历史之前，
  规范化流式开始事件和最终调用的名称。它也将已解析的线上名称写入
  `tool_invoke` 输入，使请求缓存失效后的后续轮次仍使用同一 MCP 格式化器和
  App 启动身份。启动时仍会执行来源授权和 App 声明检查。
- 此别名路径属于 AI SDK 聊天运行时。原生 Agent 运行时使用各自的工具接口，
  不在本修复范围内。

## 延伸阅读

- 代码：`src/main/ai/tools/adapters/aiSdk/`（Claude Code 适配器：
  `src/main/ai/tools/adapters/claudeCode/`）
- 测试：`tools/adapters/aiSdk/__tests__/`、
  `tools/adapters/aiSdk/builtin/__tests__/`、
  `tools/adapters/aiSdk/exposition/__tests__/`、
  `tools/adapters/aiSdk/mcp/__tests__/`、
  `tools/adapters/aiSdk/meta/__tests__/`
- 延迟原因和门槛：`tools/adapters/aiSdk/exposition/shouldDefer.ts` 的头部注释及测试
- 审批流程：[工具审批](./tool-approval.md)
