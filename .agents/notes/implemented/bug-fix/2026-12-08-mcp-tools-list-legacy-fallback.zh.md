# Agent Note: MCP 工具列表校验失败后的旧版回退

Status: implemented

[English](2026-12-08-mcp-tools-list-legacy-fallback.md) | 中文

## 问题

对于 `2026-07-28` 协议修订版，`@modelcontextprotocol/client@2.4.0` 要求 `tools/list` 结果包含 `resultType`、`ttlMs` 和 `cacheScope`。部分合规的服务器缺少这些字段时，SDK 会以 `InvalidResult` 拒绝整个结果，导致该服务器的所有工具均不可用。

SDK 仍可能协商出新版连接。`server/discover` 探针的 `classifyResult` 绕过 `decodeResult` 中对 `resultType` 的检查。`DiscoverResultSchema` 使用 `.catch()` 将 `ttlMs` 和 `cacheScope` 分别设为默认值 `0` 和 `"private"`。因此，服务器即使通过探测，其工具列表也可能校验失败。30 秒退避期过后，`McpCatalogService` 下次预热缓存时仍可能失败。该故障的一小时日志记录了超过 120 次 `mcp.tools.list` 失败。

## 决策

保留对 `2026-07-28` 修订版的严格校验。列出工具时，仅当外部服务器当前的新版连接调用 `connection.listTools()` 抛出 `SdkErrorCode.InvalidResult`，才按 `serverKey` 尝试一次回退。进程内的内置服务器从不进入此回退流程。`createExternalMcpConnection` 接收默认值为 `'auto'` 的 `versionMode` 选项。回退时传入 `'legacy'`，选用 `versionNegotiation: { mode: 'legacy' }` 并直接发送 `initialize`。

并发调用共用一次回退建连尝试。只有当候选连接声明了 `serverCapabilities.tools`、其 `listTools()` 成功（合法的空列表也符合条件），且原连接仍是当前连接时，运行时才会发布候选连接。成功时，候选连接成为旧版旁路连接并服务全部工具路径，而新版连接保持为当前连接，继续服务提示词、资源、资源模板、订阅、技能、能力和说明。尝试失败时，运行时关闭已创建的候选连接，保留仍为当前连接的原连接，并重新抛出同一个原始错误对象。取消或替换连接后，迟到的候选连接无法发布。

运行时在内存中按 `serverKey` 记录尝试。缺少记录时可以尝试，且记录在创建候选连接之前写入，因此后续列表失败不会再次触发回退。旁路连接、旁路事件代次、进行中的尝试与尝试记录构成一个拆除单元：停止、重启或移除服务器、新版连接健康检查失败、更改其连接配置、取消授权以及运行时停机，都会一并清理。

旁路连接存在期间，新版连接的 `toolsChanged` 推送会被丢弃，因此旁路连接是工具目录的唯一来源。任何路径都不会合并两条连接的工具列表。

## 考虑过的替代方案

- 放宽新版校验或给 SDK 打补丁会接受违反 SEP-2322 和 SEP-2549 的结果，且修改 SDK 构建产物的补丁会绑定到特定的构建分块哈希。
- 在传输层改写响应需要应用自行解码并重新编码协议报文。
- 持久化每台服务器的旧版协议开关需要改动数据库、界面和本地化，向用户暴露协议版本，还可能把服务器长期锁定在旧版。
- 仅调整 30 秒退避能减少重复失败，但工具仍不可用。

## 后果

连接符合新版协议的服务器时不会产生额外请求。仅支持新版且拒绝 `initialize` 的部分合规服务器仍会在列出工具时失败，并保留原始诊断。需要回退的服务器会同时维持两条会话：一条新版会话负责提示词和资源，一条旧版会话负责工具。旁路连接不做探活，因此若只有旧版会话自行断开，工具会持续报错，直到服务器被停止或重启，或新版健康检查失败并拆除整个单元。尝试记录仅存于内存，因此手动重启服务器、更改连接配置或重启应用后可以重新尝试。

## 验证

- Regression — `lists and calls tools over HTTP (malformed modern list: true)` 和 `lists and calls tools over HTTP (malformed modern list: false)`：两种情况都能列出并调用工具。畸形结果触发一次旧版握手，有效结果不触发旧版握手。
- Regression — `initializes directly when legacy mode is requested`：显式指定旧版模式时，先发送 `initialize`，再发送 `tools/list`。
- Regression — `keeps the existing path for inMemory`、`keeps the existing path for list error` 和 `keeps the existing path for health error`：进程内连接、列表请求超时和健康检查返回的 `InvalidResult` 均不触发回退。
- Regression — `preserves the original error and connection after legacy failure: handshake`、`preserves the original error and connection after legacy failure: list` 和 `preserves the original error and connection after legacy failure: no tools capability`：每种失败都保留原始错误对象和连接。下次列表失败不会再次触发尝试。
- Regression — `coalesces legacy handshakes and publishes the candidate only after validating a legal empty catalog`：并发调用共用一次握手。验证期间原连接仍是当前连接，合法的空列表允许发布旁路连接，且新版连接保留说明并且从未被关闭。
- Regression — `keeps modern prompts and resources usable while serving tools from legacy fallback over HTTP`：回退后，工具的列出与调用走 `legacy:tools/*`，而提示词和资源的列出与读取走 `modern:prompts/*` 与 `modern:resources/*`。
- Regression — `keeps a single modern connection when the modern tools/list result is valid`：新版结果合法时完全不建立旧版会话。
- Regression — `tears down both connections and re-establishes dual fallback after stop and restart`：停止与重启各关闭两条连接一次，清空旁路连接、进行中的尝试和尝试记录，并允许重新回退。
- Regression — `forwards toolsChanged only from the legacy sidecar while suppressing the main connection`：旁路连接存在期间，只有它的 `toolsChanged` 会送达订阅者，它的提示词、资源和资源更新事件均被丢弃。
- Regression — `cancels an in-flight legacy fallback authorization via cancelAuthorization`：取消授权会中止回退自身的控制器。
- Regression — `discards a late legacy list after stop`、`discards a late legacy list after remove`、`discards a late legacy list after configuration change`、`discards a late legacy list after restart` 和 `discards a late legacy list after runtime stop`：清理后，迟到的列表结果无法发布候选连接。
- Regression — `preserves the original ConnectionClosed when stopped during tools/list`、`preserves the original InvalidResult when stopped during tools/list` 和 `serves prompts on the modern connection and stops both connections on stop`：停止时保留原始列表错误，提示词仍走新版连接，并关闭两条连接。
- Regression — `does not start another legacy fallback while stopping an in-flight fallback`：停止期间的第二次列表失败保留原始错误，且不会再发起旧版握手。后续连接仍可从 `'auto'` 开始并再次回退。
- Regression — `forgets a failed fallback after a configuration change with no live connection`：健康检查失败会连同连接一起清理尝试记录，因此后续列表失败可以再次尝试回退。
- Regression — `pnpm vitest run src/main/ai/mcp/connections/__tests__/ExternalMcpConnection.test.ts src/main/ai/mcp/__tests__/McpRuntimeService.test.ts`：2 个文件中的 113 项测试通过。
- Regression — `pnpm vitest run src/main/ai/mcp/connections/__tests__/McpCatalogWire.test.ts src/main/ai/mcp/__tests__/failureFacts.test.ts`：2 个文件中的 24 项测试通过。
