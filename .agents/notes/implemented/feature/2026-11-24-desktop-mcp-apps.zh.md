# Agent Note: 在桌面对话中使用 MCP Apps

Status: implemented

[English](2026-11-24-desktop-mcp-apps.md) | 中文

## Problem

桌面端的智能体会话和助手话题可以调用 MCP 工具，但工具结果无法展示来源服务声明的交互界面。Cherry Studio 移动端已经提供显式打开入口和沙箱宿主。桌面端需要在对话内嵌入界面，并适配自身的工具执行、对话历史和 Electron 隔离边界。参见[产品需求](https://github.com/CherryHQ/cherry-studio/issues/16159)。

## 决策

### 发现和打开 App

使用与当前 MCP 客户端兼容的官方 `@modelcontextprotocol/ext-apps` schema 和 `AppBridge` 实现 [MCP Apps 扩展](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)。在支持的桌面 MCP 连接上宣告 `io.modelcontextprotocol/ui` 及 HTML profile。发现工具时解析 `_meta.ui.resourceUri` 和工具可见性。仅供 App 使用的工具保留在来源目录中，以便检查策略和供 App 调用，并从面向模型的发现与调用路径排除，包括延迟加载的工具和转发给智能体运行时的工具目录。

同一个宿主支持按 [OpenAI 插件 UI 指南](https://developers.openai.com/plugins/build/chatgpt-ui)和 [Claude MCP Apps Quickstart](https://claude.com/docs/connectors/building/mcp-apps/quickstart)使用标准桥接协议的 App。OpenAI Todo 直接使用 JSON-RPC。Claude Dice 使用 `ext-apps` 1.x 界面 SDK，与宿主所用的 2.x SDK 共享同一桥接协议。通过现有 MCP 连接识别旧版服务提供的有效标准元数据。先发送完整工具输入，再发送结果，其中包含 `structuredContent` 和供界面使用的 `_meta`。沿用现有的模型输出路径，供界面使用的 `_meta` 不进入模型上下文。

声明了有效 App 的工具成功执行后，已保存的结果进入视口时会准备 App，重启后的历史结果也一样。未声明外部来源的 App 自动在对话内渲染，声明了外部来源的 App 在结果区等待确认后运行。主进程将 App 绑定到原始对话、工具调用、服务身份、连接配置和资源 URI。在宿主写入的工具消息片段元数据中记录绑定，并保留界面所需、大小受限的输入和结果。绑定来自实际调用和目录，包括展示结果可能经过投影的原生智能体运行时。工具返回的 JSON 无法声明 App 或提供绑定。缺少这类证据的已有结果沿用普通展示。

主进程读取指定结果，重新检查当前来源和该对话的策略，再通过原 MCP 服务读取声明的 UI。加载前校验 URI、MCP Apps HTML MIME 类型和响应大小。App 卡片展示加载和失败状态，普通工具结果仍可查看。打开和重新打开时读取 UI 资源，原工具调用不会重复执行。

### Renderer 与界面生命周期

从宿主写入的工具消息片段元数据投影 App 引用。助手和智能体共用 `MessagePartsRenderer` 的消息结果区，每个符合条件的调用以消息 ID 和真实工具调用 ID 为键，挂载一个 App 卡片。工具分组折叠、流式消息转入已完成历史时，结果区保持挂载。普通工具详情继续由 `MessageMcpTool` 展示。页面适配器通过消息列表 Provider 提供所属对话和输入框操作。没有打开操作的只读界面保持普通工具结果。

对话 Renderer 向主进程提交对话、消息和工具调用标识，收到用于挂载本地宿主页面的单次引用。结果区按需展示确认和加载状态，加载失败时提供重试操作。Guest 随消息行滚动和裁剪。尺寸变化时调整预留高度，保留运行中的实例。App 打开期间，即使滚出视口，消息列表也保留所在消息行。切换对话或卸载界面时，释放 Guest 并取消待处理操作。

### 宿主与授权

在隔离的 Electron 宿主中使用具有不透明来源的沙箱 iframe。脚本执行前，先为 UI 应用限制严格的 CSP。仅放行 App 声明且通过校验的 HTTPS 网络和资源来源，打开前展示这些来源，并阻止嵌套框架、导航、弹窗、下载及浏览器设备权限。App 与对话 DOM、Cherry Studio 存储、preload、Node 及小程序授权隔离。桥接消息须来自预期的框架和当前打开的实例，主进程操作限定在该 App 及其所属窗口。

当前主窗口关闭了 Electron 进程沙箱和 `webSecurity`。使用独立的内嵌 `<webview>` Guest 和非持久分区。主进程在挂载时验证并消费该窗口的单次引用，选定随应用打包的宿主页面，并强制启用沙箱、上下文隔离及 `webSecurity`。宿主页面承载 App iframe，并核对 `postMessage` 的发送框架。专用通道只允许 Guest 主框架与主进程持有的 `AppBridge` 通信。App 界面仅收到标准 JSON-RPC 桥接。主进程单独向 Guest 提供 UI 资源。

分别校验静态资源的 `resourceDomains` 和直连网络请求的 `connectDomains`。在执行 HTML 前，应用 `resources/read` 返回的匹配内容项中的声明。Claude Dice 从声明的静态资源来源 `https://unpkg.com` 导入界面 SDK。允许 iframe 触发 HTML 表单的 `submit` 事件，以便 OpenAI Todo 处理事件并调用 MCP 工具。通过 CSP `form-action 'none'` 阻止浏览器原生表单提交。

App 完成握手后，发送该次调用的输入和结果，以及语言、尺寸和主题。为 `tools/call` 和受支持的资源列举与读取注册显式的 `AppBridge` 处理器。请求通过 `McpRuntimeService` 中原始连接发出，每次均检查当前对话绑定、服务策略及适用的资源权限。工具调用须满足 App 可见性、参数校验，并由用户通过宿主的工具审批流程确认具体工具和参数。审批决定和调用结果记录在发起对话中。用户确认后重新检查来源和策略。这次确认独立于模型的自动审批设置。展示外部 HTTPS 链接并经用户确认后打开。面向用户的文本经确认后才放入发起对话的输入框。宿主只宣告已经实现的桥接能力。

在首次渲染前，宿主界面可以读取资源 URI、MIME 类型和已审核的网络来源。[MCP 安全检查器](https://github.com/CherryHQ/cherry-studio/issues/16128)可在上线后使用这些信息。检查器的报告和信任策略需要独立实现。

卸载界面、切换对话、所属窗口关闭或来源权限撤销时，关闭桥接并取消待处理审批和请求。请求可能已经送达服务时，按实际情况提示结果不确定，App 宿主不会重放该请求。

### 展示和扩展能力

对 App 宣告支持 `inline` 展示模式。根据界面报告的尺寸调整高度，并限制最大高度。容器、主题或语言变化时更新宿主上下文。使用 CSS `light-dark()` 将 Cherry Studio 的明暗设计令牌映射为标准 `hostContext.styles.variables` 下发，并遵守资源的 `_meta.ui.prefersBorder`（未声明时默认提供带边框的卡片容器）。界面初始化失败，或需要宿主尚未提供的展示模式和能力时，工具结果仍可查看。

宿主为深色时，若承载 `<iframe>` 的元素计算配色方案为深色而内嵌页面未声明 `color-scheme`，Chromium 会在内嵌页面后绘制不透明的白色画布。宿主外壳对 `:root` 设置 `color-scheme: light dark` 及 Cherry Studio 对应的明暗卡片/对话底色，并对 `iframe` 设置 `background: transparent; color-scheme: normal`（借鉴 LobeHub 的外壳做法）。由于 `normal` 解析为浅色，未声明 `color-scheme` 的 App（如 GitHub MCP Server 的卡片）与 iframe 配色方案一致，画布保持透明并直接透出宿主深色表面；声明了 `color-scheme: dark` 或 `light dark` 的 App 保持深色画布并接收 Cherry Studio 的 `hostContext.styles.variables`。访客预加载脚本保持仅在宿主外壳主框架运行（`nodeIntegrationInSubFrames: false`），不修改 App 的 HTML、`document.styleSheets` 或文字颜色。已知权衡：既未声明 `color-scheme`、也无任何背景与文字颜色声明的纯裸 HTML 页面会在深色外壳上透明透底。

全屏和画中画是可单独支持的标准展示能力。[Claude 侧栏](https://claude.com/docs/connectors/building/mcp-apps/display-modes)、[由运行中的界面注册的工具](https://claude.com/docs/connectors/building/mcp-apps/app-tools)、全局入口、嵌套网站、绑定到厂商域名的沙箱来源和文件下载，需要单独确定产品行为和权限。若要让模型调用界面注册的工具，还需跟踪运行中的工具目录及其生命周期。`ui/update-model-context`、自动开启对话轮次和持久化 App 状态留待后续支持。

### 交付顺序

1. 在 `McpCatalogService`、助手适配器及智能体 MCP 转发和投影链路接通工具发现和来源记录。验证发现和调用阶段的可见性，以及持久化来源绑定。宿主可用时再宣告支持 Apps。
2. 实现共用的桌面 App 卡片、隔离的 Electron 界面和 `AppBridge`。验证资源校验、CSP、原始输入和结果传递、尺寸调整、关闭和重新打开。
3. 将 App 调用、链接和草稿接入桌面审批及对话记录。在 Electron 中运行未经修改的 Todo 和 Dice 示例。使用真实 MCP 测试服务验证确认、撤销和取消，再在打包后的构建中验证隔离。

## Alternatives considered

- 整体复用桌面小程序运行时。MCP Apps 绑定到对话内的工具结果，使用独立协议。可复用合适的 Electron 隔离机制，小程序授权独立于这条路径。
- 在对话文档中渲染 App HTML，或用通用 MCP 客户端转发桥接调用。独立宿主与显式转发可隔离第三方代码，并对每次请求执行对话和来源策略。
- 直接使用移动端 WebView 外壳。其交互和权限设计可作参考。桌面端由 Electron 管理框架身份、请求策略和原生能力。
- 模拟旧版 ChatGPT 组件运行时。[Pizzaz](https://github.com/openai/openai-apps-sdk-examples/tree/main/pizzaz_server_node)使用 `openai/outputTemplate` 别名和 `text/html+skybridge`。宿主接受标准声明和标准 HTML MIME 类型，不注入 `window.openai`，也不识别仅 OpenAI 使用的启动元数据。
- 向 App 的 HTML 注入 `light dark` meta 标签或 `<style>` 规则。篡改第三方 HTML 会覆盖脚本动态设置的 `<meta name="color-scheme">`、使 `document.styleSheets` 索引后移，或在固定白色背景的卡片上将默认文字翻转为白色。
- 开启 `nodeIntegrationInSubFrames: true` 并在子帧预加载脚本中扫描 App DOM 动态插拔用户样式表。在不可信第三方子帧中运行预加载逻辑会削弱仅主框架运行预加载脚本的隔离边界，引入全树样式与布局扫描开销，且无法在 JS 中完备建模 CSS/SVG 绘制规则（如 `display: contents`、CSSOM 样式表变更、SVG 渐变填充、层叠上下文）。

## 验证

- AC1 — `src/main/ai/mcp/mcpAppTool.ts`、`src/main/ai/mcp/McpRuntimeService.ts`、`src/main/ai/tools/adapters/aiSdk/mcp/mcpTools.ts` 和 `src/main/ai/tools/adapters/aiSdk/mcp/__tests__/mcpTools.execute.test.ts` 协商 `io.modelcontextprotocol/ui` 并强制执行面向模型与仅供 App 使用的工具可见性。
- AC2 — `src/main/ai/mcp/McpAppViewService.ts`、`src/main/ai/mcp/mcpAppLaunch.ts`、`src/main/utils/messageOutputProjection.ts`、`src/main/utils/__tests__/messageOutputProjection.test.ts` 和 `src/renderer/components/chat/messages/tools/mcp/McpAppResultCards.tsx` 为助手话题与智能体会话投影并内嵌挂载 App 卡片，支持重启后重新打开。
- AC3 — `src/main/ai/mcp/mcpAppResource.ts`、`src/main/ai/mcp/__tests__/mcpAppResource.test.ts` 和 `src/main/ai/mcp/McpAppViewService.ts` 拒绝缺失/无效 UI HTML、伪造绑定或已移除/禁用/重配的来源，并保留普通工具结果。
- AC4 — `src/main/ai/mcp/McpAppViewService.ts`、`src/main/ai/mcp/mcpAppNetwork.ts`、`src/preload/mcpAppGuest.ts` 和 `src/main/services/MainWindowService.ts` 实施非持久 guest 分区、沙箱 iframe、CSP（`connectDomains`、`resourceDomains`、`form-action 'none'`）和绑定框架的桥接中继。
- AC5 — `src/main/ai/mcp/McpAppViewService.ts` 和 `src/main/ai/toolApproval/mcpApproval.ts` 通过宿主审批路由获批的同源 App 工具调用，拒绝跨服务/仅供模型/已撤销调用，并在销毁时取消待处理操作。
- AC6 — `src/main/ai/mcp/McpAppViewService.ts` 和 `src/renderer/components/chat/messages/tools/mcp/McpAppResultCards.tsx` 要求外部 HTTPS 链接和输入框草稿消息经过宿主确认。
- AC7 — `src/main/ai/mcp/McpRuntimeService.ts` 和 `src/main/ai/mcp/McpAppViewService.ts` 在 stdio、Streamable HTTP 和 SSE 连接上共用同一套扩展协商和 App 桥接通路。
- AC8 — `src/main/ai/mcp/McpAppViewService.ts` 和 `src/main/ai/mcp/mcpAppNetwork.ts` 支持直接 JSON-RPC 桥接通信以及配合 CSP `form-action 'none'` 的 HTML 表单提交处理。
- AC9 — `src/main/ai/mcp/mcpAppNetwork.ts`、`src/main/ai/mcp/mcpAppResource.ts` 和 `src/main/ai/mcp/__tests__/mcpAppResource.test.ts` 实施 `resourceDomains` 静态资源白名单并在拦截时回退至普通结果。
- AC10 — `src/renderer/components/chat/messages/blocks/MessagePartsRenderer.tsx` 和 `src/renderer/components/chat/messages/tools/mcp/McpAppResultCards.tsx` 自动渲染无外部来源的 App、对声明外部来源的 App 等待确认，并在折叠/缩放/滚动期间保持已打开界面挂载。
- AC11 — `src/main/ai/mcp/mcpAppTool.ts`、`src/main/ai/mcp/mcpAppResource.ts` 和 `src/preload/mcpAppGuest.ts` 仅接受标准 MCP Apps 声明与 HTML MIME 类型，且不注入 `window.openai`。
- Regression — `src/main/ai/mcp/__tests__/McpAppViewService.test.ts`、`src/main/ai/mcp/__tests__/mcpAppResource.test.ts` 和 `src/renderer/components/chat/messages/tools/mcp/__tests__/McpAppResultCards.test.tsx`：可发现应用主题与系统主题不一致时未实时同步、标准 `hostContext.styles.variables` 缺失、`prefersBorder` 传递或边框容器失效、外壳 `iframe` 配色方案回归，以及子帧隔离（`nodeIntegrationInSubFrames`）被放宽。

## 后果

当前助手结果保留的协议数据多于部分智能体投影。验收需要覆盖每个受支持运行时的实际调用和持久化消息片段，包括重启后的情况。App 兼容性取决于宿主支持的桥接能力和 Electron 的 CSP 执行。在开发环境使用真实 MCP 测试服务，并在打包后的 Electron 中验证隔离边界。
