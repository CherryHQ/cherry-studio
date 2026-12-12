# Agent Note: Read-only MCP endpoint on the Unified Gateway

Status: proposed

[English](2026-12-09-gateway-mcp-readonly.md) | 中文

## Problem

一个外部 MCP 客户端（例如虚拟机中的 Codex 或 Claude Code）无法访问 Cherry Studio 自身的资源。

- Unified Gateway 目前只代理用户已经配置的 MCP 服务器，路径为 `POST /v1/mcps/:server_id/mcp`（`src/main/features/apiGateway/routes/mcp.ts:197-229`），并且按策略仅限环回（`docs/dev/references/api-gateway/README.md:290-294`）。它不暴露 Cherry Studio 自身的任何资源。
- 主进程没有"当前文档"的概念。Notes 页面把 `notes.active_file_path` 保存在按进程隔离的 `useCache` 层（`src/renderer/pages/notes/NotesPage.tsx:74`），Work 页面文件面板把 `previewFileSelection` 保存在 React state 中（`src/renderer/pages/agents/components/AgentRightPane/AgentRightPane.tsx:659`），File Preview 把 `path` 作为路由搜索参数（`src/renderer/routes/app/file-preview.tsx:6-14`）。这些状态都不会到达主进程，因此没有可以如实暴露的内容。主进程中最接近的状态是 `FileEditService` 的编辑租约，它不携带焦点、最近使用信息或所属界面，并且仅预览的文件从不创建租约（`src/main/services/file/FileEditService.ts:29-38, 63-96`）。
- 设置页只显示各模型协议的 Base URL；没有监听地址一行，也没有 MCP 配置（`src/renderer/components/ApiGatewayPanel.tsx:134-172, 305-560`）。
- 共享的 API 密钥守卫对错误的密钥在所有 `/v1` 路由上都返回 403（`src/main/features/apiGateway/middleware/auth.ts:40-50`），而本端点的契约是 401。

## Proposal

*路由。* 在现有 Unified Gateway 上增加一个 MCP Streamable HTTP 路由：同一主机和端口，同一套网关 API 密钥认证（Bearer 与 `x-api-key`，由 `/v1` 分组守卫继承，见 `src/main/features/apiGateway/app.ts:41-63`），默认只监听环回地址（`127.0.0.1`），只有在用户开启现有的 "Share on local network"（`feature.api_gateway.lan_http_enabled`）之后才能从局域网访问。不增加第二个监听器，也不增加独立服务。该路由只挂载在 public surface 上；为 Cherry 启动的 agent 提供服务的 internal surface 不获得该路由（`src/main/features/apiGateway/middleware/auth.ts:17-18`）。推荐的路径是 `/v1/mcp`，它继承 `/v1` 守卫；最终路径由评审者决定。

*传输。* `@modelcontextprotocol/server@2.4.0` 已经安装。它的 `createMcpHandler(factory, { legacy: 'stateless' })` 用同一个 factory 同时服务 2025 年代（旧协议）和 2026-07-28（现代）的客户端，并对 GET 和 DELETE 返回 405。factory 恰好注册两个工具，每个都带 `annotations: { readOnlyHint: true }`。没有会话存储、没有订阅，也没有 `listChanged`。

*认证。* 缺少或携带无效网关令牌的请求得到 HTTP 401，并且不运行任何工具。新路径不在无密钥模型请求豁免之内，因此环回调用同样需要密钥（`src/main/features/apiGateway/lanGuard.ts:23-48`）。改法是在 `authorizeApiRequest` 中增加一个限定于新 MCP 路径的分支：该路径对密钥不匹配返回 401，而现有每条 `/v1` 与 `/v1beta` 路由保持其已记录的 403（`src/main/features/apiGateway/middleware/auth.ts:49-50`、`docs/dev/references/api-gateway/README.md:630-633`）；internal surface 和凭据范围的 403 响应保持不变。复用代理路由已经采用的仅限环回的 `Origin` 校验来防御 DNS 重绑定（`src/main/features/apiGateway/routes/mcp.ts:250-281`）。

*局域网策略。* 新路径只加入允许局域网访问的判定。`/v1/mcps/*` 可以运行任意已配置的工具，仍然仅限环回（`src/main/features/apiGateway/lanGuard.ts:64-66`）。

*错误与端点发现。* 网关错误处理程序对新路径输出与代理相同的 JSON-RPC 封装，例如对格式错误的请求体返回 `-32700`（`src/main/features/apiGateway/errors.ts:570-585`）。该端点加入 `GET /` 和 OpenAPI 文档（`src/main/features/apiGateway/app.ts:176-195`、`src/main/features/apiGateway/openapiDocs.ts:62-99`），描述键位于主进程 i18n 语言包。

*设置。* 面板显示实际监听地址和端口、端点 URL（本地地址，开启共享时加上局域网 origin），以及至少一个外部 MCP 客户端的可复制配置；推荐的首个客户端是 Codex，其配置片段中的键名仍需对照真实安装核对。密钥在屏幕上打码，复制内容携带真实密钥，与现有[局域网笔记](../../implemented/feature/2026-11-20-gateway-agent-connections.md)的要求一致。

*工具 `get_current_document`。* 返回用户最近一次在 Notes、Work 页面文件面板或 File Preview 中切到前台的文档，且该界面仍打开着它。字段：`id`（`path:<absolute path>`）、`path`、`format`（小写扩展名，没有扩展名时为 `text`）、`source`（发布该文档的界面）和 `content`（磁盘上已保存的文本；不包含未保存的草稿）。没有任何打开的文档时返回 `{ document: null, reason: 'no_document_open' }`，而不是错误。对于非文本、超出大小或已缺失的文件，返回元数据并带 `content: null`，`contentUnavailableReason` 为 `encoding`、`size` 或 `missing`。读取走现有的 `readEditSnapshot`，它要求常规文件并受 8 MiB 编辑上限约束（`src/main/services/file/utils/editSnapshot.ts:9-50`）。

*当前文档来源。* 新增一个 Shared Cache 键 `ui.active_document`，值为 `{ path, source, updatedAt }` 或 `null`；Shared Cache 是文档规定的、主进程可以读取的跨窗口渲染进程 UI 状态层。三个界面通过同一个渲染进程 hook 发布该值：该 hook 只在 `useIsActiveTab()` 为真时写入，在自己的标签页重新激活时、或自己的窗口重新获得原生焦点时（`window.addEventListener('focus')`）重新发布，并在卸载时仅当该键仍持有自己的值时才清空。`useIsActiveTab()` 是按窗口隔离的（`src/renderer/hooks/tab/useCurrentTab.ts:37`），两个窗口各自保持自己的激活标签页，窗口之间的焦点切换不改变任何标签页状态；若不在焦点恢复时重新发布，当另一个窗口位于前台时该键仍会保留最后写入者的文档。主进程读取该键并检查文件仍然存在。本增量不新增 IPC 路由、数据库 schema、迁移或生命周期服务。

*工具 `list_agents`。* 返回 Work 页面上显示的 agent，包含 `id`、`name`、`description`、`type`、`model` 和 `modelName`，以及 `total`。这是一个允许列表投影：`instructions`、`configuration`、`mcps` 等字段从不返回。Work 页面的可见性判定（隐藏运行时被禁用或预设未知的本地 agent）移到 `src/shared/`，使页面与工具不会出现分歧。`agentService.listAgents()` 已经排除已移入回收站的 agent 和 Doctor agent（`src/main/data/services/AgentService.ts:788-805`）。

*不在范围内。* 回写文档；冲突检测或版本与哈希协商；未保存的草稿；技能与设置文件浏览器；聊天附件；向局域网开放 `/v1/mcps/*` 代理或知识库；在 internal surface 上暴露新路由；新的令牌管理。

## Alternatives considered

- 把 403 → 401 的守卫改动扩大到每一条 `/v1` 路由：否决，因为 403 是记录在案的契约、由五个 auth 测试固定，且现有路由都不需要 401；改由新路径携带自己的分支。
- 独立的 MCP 监听器或端口：已被具有约束力的人工范围决定否决；端点位于现有网关之上。
- 复用仅支持旧协议的一次性代理传输（`WebStandardStreamableHTTPServerTransport`，`src/main/features/apiGateway/routes/mcp.ts:437-454`）：它只服务 2025 年代的客户端，现代客户端需要第二条分支（`mcp.ts:360-362`）。
- 注册一个内置 MCP 服务器并经 `/v1/mcps/:id/mcp` 访问：它需要一条由数据库播种的 `mcp_server` 行以及运行时和目录机制，会与 `findByIdOrName` 中的用户服务器名冲突（`mcp.ts:98-102`），并且继承代理仅限环回的局域网策略。
- 把现有的文件编辑租约当作当前文档：不真实，因为租约不携带焦点、预览或所属界面。
- 完全不提供当前文档工具：超出范围；人工决定已经把它包含在内。
- 使用 IpcApi 命令加一个在窗口销毁时清除的主进程持有者：对窗口关闭而言是精确的，但要增加一条 schema 路由、一个处理器和一个服务。如果下文有限程度的陈旧不可接受，它是备选方案。
- 主进程在每次调用时向渲染进程询问文档：需要新的主进程到渲染进程的请求路径，并且在窗口繁忙或关闭时工具会一直等待。

## Acceptance criteria

- AC1 — MCP 端点在网关现有的主机和端口上应答，设置页显示实际监听地址、端口和端点 URL（本地，以及开启共享时的局域网地址）。 (verification: Electron + renderer, owner: renderer implementer)
- AC2 — 缺少或携带无效网关令牌的 MCP 端点请求在真实 socket 上收到 HTTP 401，并且不执行任何工具；携带无效令牌访问现有 `/v1` 路由仍返回其已记录的 403。 (verification: unit + Electron, owner: gateway implementer)
- AC3 — 网关默认监听 `127.0.0.1`；只有在开启 "Share on local network" 之后才能从局域网访问 MCP 路由，而 `/v1/mcps/*` 仍然仅限环回。 (verification: unit, owner: gateway implementer)
- AC4 — `get_current_document` 返回当前文档的标识符、绝对路径、格式和已保存内容，在没有任何打开的文档时返回"没有打开的文档"结果而不是错误，并且在两个各自打开不同文档的窗口之间切换原生焦点、且两个窗口都不切换标签页时，返回内容跟随焦点变化。 (verification: unit + Electron, owner: gateway implementer)
- AC5 — `list_agents` 列出 Work 页面上的 agent，至少包含 `id` 和 `name`，并且不返回任何提示词、配置或凭据字段。 (verification: unit, owner: gateway implementer)
- AC6 — 设置页提供至少一个外部 MCP 客户端的可复制配置，使用端点 URL 和网关令牌，令牌在屏幕上打码，真实密钥只出现在复制出来的文本中。 (verification: renderer + Electron, owner: renderer implementer)
- AC7 — Spec 和 PR 都声明文档回写与冲突检测不在范围内，并且本增量不包含任何此类工具。 (verification: docs gate, owner: Spec author)

## Risks

- 文档内容可以通过局域网上的明文 HTTP 访问。缓解措施：仅在用户主动开启后生效，始终要求密钥，面板保留现有的警告字符串 "HTTP does not encrypt your API key"（`src/renderer/i18n/locales/en-us.json:737`），并修改局域网描述（`en-us.json:736`）以说明共享现已包含 MCP。由于现有开关的文案只描述为"访问 Unified Gateway"，已经开启局域网模型共享的用户在升级后，文档工具和 agent 工具即可通过局域网访问，但仍受密钥保护。
- 来自浏览器的 DNS 重绑定。缓解措施：复用代理路由已经采用的仅限环回的 `Origin` 校验（`src/main/features/apiGateway/routes/mcp.ts:250-281`）。原生客户端和局域网客户端不发送 `Origin`，不受影响。
- 分离窗口在未执行 React 清理的情况下关闭时出现陈旧的"当前文档"：它的值会留在 Shared Cache 中，直到另一个界面发布新值，而主进程无法得知该窗口已经关闭。缓解措施：`useIsActiveTab` 门控、按持有者校验的清除、主进程的存在性检查，以及如实描述的工具说明；上文的 IpcApi 持有者是更精确的备选方案。
- 密钥经 `list_agents` 泄漏，因为 agent 记录可能包含提示词、路径或凭据。缓解措施：允许列表投影，并由测试断言不存在其他键。
- 无密钥环回豁免意外覆盖新路径，从而在没有密钥的情况下暴露文档内容。缓解措施：单独的局域网判定，以及在真实 socket 上明确测试"环回、无密钥返回 401"。
- 共享的 public surface 守卫目前对错误的密钥返回 403（`src/main/features/apiGateway/middleware/auth.ts:49-50`），这一契约记录在 `docs/dev/references/api-gateway/README.md:630-633`，并由五个 auth 测试固定。本端点返回 401，而现有每条 `/v1` 与 `/v1beta` 路由保持 403。缓解措施：守卫改动限定在新路径，AC2 同时固定这两种状态。
- 在两个各自打开不同文档的窗口之间切换焦点：按窗口隔离的标签页状态不会变化，若不在焦点恢复时重新发布，另一个窗口位于前台时该键仍保留最后写入者的文档。缓解措施：当前文档来源中的原生焦点重新发布，以及 AC4 中的双窗口检查。
- 共享改动（`forbiddenOrigin` 导出和错误方言正则表达式）导致 `/v1/mcps` 代理回归。缓解措施：整个代理测试套件保持通过，正则表达式是扩展而不是替换。
- 密钥出现在截图或配置片段中。缓解措施：屏幕上打码，真实密钥只在复制内容中，如 AC6 所要求。
