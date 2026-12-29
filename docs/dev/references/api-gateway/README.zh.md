---
description: 统一网关领域契约 — 归属权、方言模型、编译期不变量、反模式与导航
sources:
  - src/main/features/apiGateway
  - src/main/ai/runtime/agentApiGateway.ts
  - src/main/services/PdfTranslationService.ts
  - src/renderer/components/ApiGatewayPanel.tsx
  - src/renderer/pages/apiGateway
  - src/renderer/routes/app/api-gateway.tsx
  - src/renderer/hooks/useApiGateway.ts
  - src/renderer/pages/settings/ToolSettings/ApiGatewaySettings
  - src/renderer/components/DeviceConnectionsPanel
  - src/renderer/routes/settings/device-connections.tsx
  - src/renderer/pages/phoneRemote
  - src/renderer/routes/app/phone-remote.tsx
  - packages/remote-protocol
  - src/main/services/remoteAccess
---

# 统一网关参考

[English](README.md) | 中文

**统一网关（Unified Gateway）**通过本地/局域网 HTTP 服务器与进程内原生对象传输，将 Cherry Studio 已配置的提供商、模型、知识库与 MCP 服务以 OpenAI Chat、OpenAI Responses、Anthropic Messages、Gemini、Cherry REST 和 Streamable HTTP MCP 协议对外暴露。

## 归属权与防腐边界

- **生命周期与监听端口（`@ref src/main/features/apiGateway/ApiGatewayService.ts#ApiGatewayService`）**：公开回环/局域网监听端口（`127.0.0.1` / `::1`，或 `0.0.0.0` / `::`）、内部临时回环监听端口（供 Claude Code 与 PDF 翻译使用）、运行态对账（`createLatestReconciler`）以及内存分域凭据的唯一权威。
- **生成执行（`@ref src/main/features/apiGateway/proxyStream.ts#processMessage`）**：将入站线协议方言转换为 AI SDK 消息/工具/覆盖参数，发起一次非持久化的 `AiStreamManager.streamPrompt` 调用（`contextOwner: 'caller'`），并将 `UIMessageChunk` 输出转换回调用方方言。
- **进程内对象传输（`src/main/features/apiGateway/objectStream.ts`）**：供 Pi 与 Pi Durable 以强类型受信任上下文直接复用同一套转换与执行路径，无需伪造 HTTP Bearer 头。
- **跨数据层状态划分**：持久化配置存放在 Preference（`feature.api_gateway.*`）；实时运行态与绑定端点存放在 Shared Cache（`feature.api_gateway.running`、`feature.api_gateway.lan_running`、`feature.api_gateway.endpoint`）；已配对设备通过 `ApiGatewayPairedDeviceService`（DataApi）存放在 SQLite；命令式启停控制走 IpcApi（`api_gateway.*`）。
- **命名边界**：React 组件与生命周期服务使用 `apiGateway`；IpcApi 路由使用 `api_gateway.*`；Preference 与 Shared Cache 键使用 `feature.api_gateway.*`。

## 领域模型

所有生成端点在四个封闭的线协议方言之间对称映射，并在编译期强制校验（`@ref src/main/features/apiGateway/adapters/interfaces.ts#InputFormat`、`@ref src/main/features/apiGateway/adapters/interfaces.ts#OutputFormat`）：

```ts type-equiv from="src/main/features/apiGateway/adapters/interfaces.ts#OutputFormat"
type GatewayOutputFormat = 'anthropic' | 'openai' | 'openai-responses' | 'gemini'
```

```ts type-equiv from="src/main/features/apiGateway/adapters/interfaces.ts#InputFormat"
type GatewayInputFormat = 'anthropic' | 'openai' | 'openai-responses' | 'gemini'
```

- **请求寻址**：请求体中的模型字段格式为 `"<providerSegment>:<modelId>"`（按首个 `:` 拆分）。服务商分段可以是原始 id，也可以是人类可读的网关 slug：稳定的 registry id 原样通过（`openai`、`anthropic`）；手动添加的（UUID）服务商使用 slug 化的服务商名称、保留分隔符 `~` 与其完整 id（例如用 `work-provider~fae1d7524c88412092424968c74847b2:model` 代替不透明的 UUID 形式）。Slug 化保留 Unicode 字母与数字，因此中文服务商名称仍可读（`本地工作室~<id>:model`），不会塌缩为泛用的 `provider~<id>:model`。`~` 为保留字符——服务商创建时拒绝包含 `~` 的 id——后续服务商因此永远无法把已公布的可读 slug 认领为自己的原始 id，新增或禁用服务商也不会使 slug 移动。分配大小写敏感，原始 id 优先于生成的 slug：生成的 slug 若与恢复出的原始 id 冲突，则加后缀而非夺取该地址；原始 id 的优先权无条件成立——无论后缀归属服务商是否改名，恢复出的原始 id 始终保留其确切分段，其地址永不因改名易主。可读分段仅在某服务商当前仍分配它时才解析。改名释放某个分段后，它停止解析并以失败告终，而不是根据分段的完整 id 后缀猜测归属：当前服务商集合无法区分改名前保存的可读地址与已删除的恢复服务商自身的原始地址（包括基底认领者仍在的碰撞加后缀变体），按后缀猜测可能静默切换端点。删除认领者的影响同样只体现在嗣后的分配上，且仅限恢复出的旧版（预校验）数据库：已删除认领者已保存的地址在其分段仍未分配时失败关闭，但删除可能释放基底（`work~<id>`）或加后缀（`work~<id>-2`）分段，而该分段若是某个存活 UUID 服务商的下一个分配候选，该服务商随即分配它（已删除认领者已保存的地址此后路由到归属服务商，归属方此前公布的变体停止解析）。创建时新服务商 id 拒绝包含 `~`，因此普通创建流程不会出现这种情况。客户端此时应重新复制当前目录中的地址，或使用旧版 `providerId:apiModelId` 地址——它仍可作为别名路由且对改名不变，现有客户端继续有效；长生命周期的内部 DeepSeek Harness 会话以这一旧版原始 id 形式（与补丁目录一致）寻址模型而非可读 slug，因此改名不会使运行中的会话失效。生成的服务商 slug 永不包含 `:` 或 `@`（稳定的 registry id 原样通过；原生模型 id 在首个 `:` 之后保留自身标点），机器 hostname 永不出现在 id 中。虚拟路由 `cherryai-subscription:auto` 仅面向已鉴权的内部智能体会话，通过 `src/main/services/cherryCloud/auto` 解析。
- **两阶段流式提交**：在首个语义 chunk（或干净结束）之前，失败直接返回上游 HTTP 4xx/5xx（提取到的 2xx 归一化为 502，空闲超时/中断映射为 504）；HTTP 200 提交之后，错误以对应方言的终态 SSE 错误帧输出，且绝不透明重试。
- **用量元数据**：`@ref src/main/features/apiGateway/adapters/interfaces.ts#GatewayUsageMetadata` 携带 AI SDK v6 嵌套 `stats`（`inputTokens`、`outputTokens`、`totalTokens`、`inputTokenDetails`、`outputTokenDetails`）。

## 不变量

- `INV-API-GATEWAY-01` — 生成请求在 `AiStreamManager` 上作为平等、非持久化的 `promptStreamLifecycle` 订阅者运行，不广播话题状态，也不落库消息。（执行保障：`src/main/features/apiGateway/__tests__/proxyStream.stream.test.ts`）
- `INV-API-GATEWAY-02` — 网关请求设置 `contextOwner: 'caller'`，防止 Cherry 的上下文构建截断或循环内压缩篡改调用方拥有的历史记录。（执行保障：`src/main/features/apiGateway/__tests__/proxyStream.parse.test.ts`）
- `INV-API-GATEWAY-03` — 网关生成使用单步 SDK `streamText` / `generateText`，绝不启用 `ToolLoopAgent`、不执行本地客户端工具，也不在流提交后透明重试。（执行保障：`src/main/features/apiGateway/__tests__/toolInputRecovery.test.ts`、`src/main/features/apiGateway/__tests__/autoRouting.test.ts`）
- `INV-API-GATEWAY-04` — 主进程在 Shared Cache（`feature.api_gateway.running`）中拥有实时运行状态；渲染进程响应式镜像，绝不直接修改或通过临时 IPC 拉取状态。（执行保障：`src/main/features/apiGateway/__tests__/ApiGatewayService.test.ts`）
- `INV-API-GATEWAY-05` — 入站与出站生成方言及错误信封严格由路由路径决定，且错误路径将提取到的 2xx 上游状态码归一化为 HTTP 502。（执行保障：`src/main/features/apiGateway/__tests__/errors.http.test.ts`）
- `INV-API-GATEWAY-06` — 公开非回环模型请求以及回环 MCP/知识库端点必须使用常量时间比对校验 `feature.api_gateway.api_key`，且公开监听端口拒绝内部凭据。（执行保障：`src/main/features/apiGateway/__tests__/lanGuard.test.ts`）
- `INV-API-GATEWAY-07` — 内部临时回环启动在并发调用方共享的 3 次总预算内，对系统拒绝的 `EACCES` 绑定至多重试两次，并在每次重试前释放失败的监听句柄。（执行保障：`src/main/features/apiGateway/__tests__/ApiGatewayService.test.ts`、`src/main/features/apiGateway/__tests__/server.test.ts`）
- `INV-API-GATEWAY-08` — 远程已配对设备的授权（`configuration`、`agent`）限定在 Noise 加密 WebSocket 域内，绝不可回退充当普通 `/v1` 或 `/v1beta` HTTP 路由的凭据。（执行保障：`src/main/features/apiGateway/__tests__/lanLifecycle.integration.test.ts`）
- `INV-API-GATEWAY-09` — 已鉴权的 Claude Code 续传请求将待决工具续传解析回其锁定的原始路由，并保留回放检查点且不泄露凭据。（执行保障：`src/main/features/apiGateway/__tests__/agentContinuation.test.ts`）

## 已废弃与反模式

- **已退役 `csaas` 别名**：已从路由、偏好与组件中移除；请使用 `apiGateway` / `api_gateway.*` / `feature.api_gateway.*`。
- **禁止状态/配置拉取 IPC**：绝不新增查询网关运行态或配置的 IPC 处理器；请读取 Shared Cache（`useSharedCacheValue`）与 Preference（`useApiGateway`）。
- **禁止扁平 v1 用量字段**：绝不在 `GatewayUsageMetadata` 上读取 `promptTokens` / `completionTokens` / `thoughtsTokens`；见[网关方言边界指南](../../guidelines/api-gateway-dialects.md)。
- **禁止执行客户端工具或空参数替代**：网关内部绝不执行客户端工具，也不将格式错误的工具参数替换为 `{}`。
- **禁止按功能拆分 `connection.hello.*Version` 标志**：绝不为增量远程 RPC 方法、可选 DTO 字段或可选订阅新增扁平的 `connection.hello.*Version` 或布尔能力键；依赖响应字段存在性与 JSON-RPC `METHOD_NOT_FOUND`，并将 hello 协商严格保留给线级分帧或既有通道语义变更。

## 文档地图

| 文档 | 覆盖范围 |
| --- | --- |
| [协议、生命周期与错误处理](./protocol-and-lifecycle.md) | 运维控制、完整文件树、HTTP 路由表、局域网与内部监听、生成流程、流式提交、Cherry Cloud Auto、鉴权与各方言错误信封 |
| [远程连通性设计](./remote-connectivity.md) | 基于身份的发现、地址变更恢复、VPN 端点、Noise/JSON-RPC 基线与中继归属 |
| [远程智能体访问](./remote-agent-access.md) | 移动端 WebSocket 智能体接口、设备授权、增量投递与反向隧道中继 |
| [网关方言边界指南](../../guidelines/api-gateway-dialects.md) | `InputFormat` / `OutputFormat` 与 v6 `GatewayUsageMetadata` 的编译期 `ts bad` 反例 |
| [AI 参考](../ai/README.md) | `AiStreamManager`、`streamPrompt`、`UIMessageChunk`、`CallOverrides` 与监听器 |
| [服务生命周期](../lifecycle/README.md) | `BaseService`、`Activatable`、`@ServicePhase` 与 `serviceRegistry.ts` |
| [数据层](../data/README.md) | Preference（`feature.api_gateway.*`）、Shared Cache 与已配对设备 DataApi 记录 |
