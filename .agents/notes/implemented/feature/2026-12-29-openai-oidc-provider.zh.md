# Agent Note: 使用 OIDC 登录兼容 OpenAI 的网关

Status: implemented

[English](2026-12-29-openai-oidc-provider.md) | 中文

## Problem

此前，兼容 OpenAI 的提供商只能使用 API Key 认证。自行运行网关的组织（例如部署在 Keycloak 或 Entra ID 之后的 LiteLLM）已经在签发身份提供方令牌，但其用户当时仍须持有网关密钥。这类密钥通常由多人共用，无法体现调用者身份，并且在用户失去访问权限后依然有效。

当时 Cherry Studio 已通过 PKCE 登录 Codex、Grok CLI 和 CherryIN，但它们的 issuer 和客户端都是固定的，没有任何提供商允许用户指定自己的 issuer。

## Bounded context and domain model

- **连接** — 用户输入的 API 地址、issuer、客户端 ID 和可选的 scope。由于应用是使用 PKCE 的公共客户端，这些内容都不是机密。
- **Issuer** — 身份提供方。其发现文档给出授权端点和令牌端点。
- **网关** — API 地址上兼容 OpenAI 的服务器。只有它会验证访问令牌。
- **会话** — 为某个连接签发的访问令牌、可选的刷新令牌、过期时间和显示名称。
- **登录尝试** — 一次浏览器授权；在完成、失败、取消或十分钟超时之前一直处于等待状态。

一次请求依次经过：连接、发现、浏览器登录、保存会话，然后在每个网关请求中携带 bearer 令牌。

## Ownership and boundaries

| 关注点 | 所有者 | 边界 |
| --- | --- | --- |
| 发现、端点检查、显示名称 | [`openaiOidc.ts`](../../../../src/main/services/oauth/runtime/providers/openaiOidc.ts)，位于 [OAuth 运行时](../../../../src/main/services/oauth/runtime/README.md) | 从提供商设置读取连接；不新增自己的存储 |
| 回调、令牌交换、存储、刷新、登出 | OAuth 运行时 | 与其他登录型提供商共用 |
| 聊天和模型列表请求中的 bearer 令牌 | `src/main/ai/provider` 中的提供商配置和模型列表 | 所有请求都经过 `authenticatedFetch`；令牌不会到达渲染进程 |
| 连接表单 | 提供商设置页 | 在开始登录之前保存连接，并在登出之前禁用这些字段 |
| 已保存会话时固定连接 | `ProviderService.update` | 在所有写入方共用的写事务中检查 |
| 等待登录时固定连接 | OAuth 运行时 | 在保存令牌之前比较连接 |
| 失败原因 | `src/shared/ipc/errors` 中的 `oauthErrorCodes` | 主进程发送错误码；文案由渲染进程负责 |

## Invariants

- Issuer 和发现到的端点使用 HTTPS，仅在回环地址上接受明文 HTTP。发现请求不跟随重定向，因为重定向可能离开 HTTPS 并返回其他服务器的端点。令牌请求同样不跟随重定向，因为 307 或 308 会把授权码或刷新令牌重新发送到未经检查的地址。
- 忽略末尾斜杠后，发现到的 issuer 与配置的 issuer 相同。
- 网关请求携带访问令牌，且不携带 API Key 请求头。
- 已保存的会话只属于一个连接，即登录开始时生效的端点主机、issuer、客户端 ID 和 scope。该约束由主进程强制执行，因此令牌不会到达签发时所针对的网关以外的网关。
- 只有当已保存的连接与构建请求时的连接相同时，网关请求才会发送令牌。如果长时间运行的请求跨越了登出和新的登录，它会失败，而不会把新令牌发送到旧网关。
- 应用会显示访问令牌中的显示名称，但绝不将其用于授权。

## Lifecycle, failure, and recovery

| 事件 | 结果 | 恢复方式 |
| --- | --- | --- |
| Issuer 不安全、发现失败、回调端口被占用或授权被拒绝 | 登录尝试结束，并显示各自的消息 | 排除原因后重新登录 |
| 其他登录失败 | 登录尝试结束，并显示通用消息 | 重新登录 |
| 回调中的 state 不正确 | 忽略；登录尝试继续等待 | 无需处理 |
| 浏览器打开期间连接发生变更 | 丢弃令牌，登录尝试结束并显示通用消息 | 重新登录 |
| 已登录时请求变更连接 | 主进程拒绝；不保存任何内容 | 先登出，再修改 |
| 访问令牌过期 | 在发送请求前刷新 | 自动 |
| 网关返回 401 | 刷新一次并重试一次 | 如果重试仍为 401，则保留会话，并告知用户提供商拒绝了登录凭证 |
| 刷新时 issuer 不可达或返回 5xx | 请求失败；会话保留 | 重试请求 |
| 刷新令牌被拒绝 | 清除会话并停用提供商 | 重新登录 |
| 登出 | 清除本地令牌并停用提供商；保留连接 | 身份提供方的会话会一直存在，直到过期或在该处被撤销 |

## Falsifiable assumptions and revisit conditions

- **一个连接已经足够。** 设置和会话都属于唯一的 `openai-oidc` 提供商。如果用户需要同时使用多个网关，则重新评估。
- **访问令牌是适合网关的凭证。** 如果某个常见网关要求使用 ID 令牌或令牌交换，则重新评估。
- **固定回调端口可以接受。** 许多身份提供方会精确匹配重定向 URI。如果端口 29874 经常被占用，则重新评估。
- **允许使用公共客户端。** 如果目标身份提供方要求客户端密钥，则重新评估；桌面应用无法保护该密钥。

## Alternatives considered

- **在现有 OpenAI 提供商中加入 OIDC。** 这样一个提供商就要保存两种凭证，而登录型行为是按提供商推导的。单独的提供商不会影响 API Key 的行为。
- **允许任意自定义提供商使用 OIDC。** 这样可以支持多个网关，但 OAuth 运行时按固定的提供商 ID 查找定义，因此需要为每个实例提供定义和回调端口。如果第一条假设不成立，这很可能是下一步。
- **让用户粘贴令牌。** 访问令牌会在几分钟到几小时内过期，而应用无法刷新它们。
- **仅在设置页中锁定连接。** 在登录之前就已打开的设置窗口或任何其他写入方，仍可能让有效令牌流向别处。
- **连接变更时清除会话。** 这样同样安全，但一次误改就会让用户在不知情的情况下登出。
- **使用随机回调端口。** 精确匹配重定向 URI 的身份提供方会拒绝它。
- **使用 `http://127.0.0.1` 作为重定向主机。** Entra ID 门户会拒绝该地址，因此重定向 URI 使用 `localhost`，回调则同时监听两个回环地址。

## Decision

“OpenAI (OIDC)”是一个登录型提供商，其 ID 为 `openai-oidc`。

- 设置页要求填写 API 地址、Issuer URL、客户端 ID 和 scope。scope 留空时使用 `openid profile email offline_access`。页面会显示需要注册的重定向 URI：`http://localhost:29874/oauth/callback`。
- 登录时先对 issuer 执行发现，然后运行共用的 PKCE 流程。
- 聊天和模型列表发送访问令牌。默认端点为 Chat Completions，模型也可以选择 Responses API。
- 从开始登录到登出为止，连接保持固定。已保存会话时，主进程拒绝变更；如果连接在浏览器打开期间发生变更，则丢弃该次登录。设置页在这两种状态下都会禁用相关字段。
- 上述四种失败各有自己的消息。回调端口和授权被拒绝的消息也适用于共用该面板的 Codex 和 Grok CLI。
- 对于唯一凭证是 OAuth 登录的提供商，401 不会提及 API Key。
- 回环回调把 `::1` 上的 `EAFNOSUPPORT` 视为缺少 IPv6 协议栈。

不在范围内：多个 OIDC 网关、客户端密钥、在身份提供方登出，以及超出 OpenAI 兼容适配器现有能力的嵌入或图像端点。

## Compatibility and migration

该提供商是新增的，其设置是现有提供商设置 JSON 中的可选字段，因此不需要数据库迁移。现有提供商的已存数据保持不变。Codex 和 Grok CLI 只有失败文案发生变化。

## Consequences

- 更改网关、issuer、客户端 ID 或 scope 之前必须先登出。
- 因连接变更而被丢弃的登录会显示通用失败消息，而不是具体原因。
- 与其他自定义地址一样，API 地址可以使用明文 HTTP。此时令牌会在没有保护的情况下经过网络；用户指南对此有提醒。
- 与其他 OAuth 提供商相同，令牌保存在[凭据保险库](../../../../docs/dev/references/security/credential-vault.md)中。连接不是机密，仍保存在提供商行中。
- 如果身份提供方的发现地址会重定向，则无法使用。用户需要填写最终的 issuer 地址。令牌端点会重定向的身份提供方同样无法使用。
- 只能通过应用登录的提供商无法在提供商列表中复制，因为 OAuth 运行时和请求构建器按其固定 ID 匹配。
- 如果身份提供方没有响应，需要刷新令牌的请求要等到 30 秒的发现超时之后才会失败。
- 回调传输、登录面板和错误分类器是共用的，因此对它们的改动也会影响 Codex 和 Grok CLI。回调传输还服务于 CherryIN。
- 登录已针对 Keycloak 验证，聊天已通过 LiteLLM 验证。Entra ID 和其他托管身份提供方尚未测试。

## Verification

- AC1 — 针对 Keycloak 26.3.3 的 macOS 打包构建：通过 PKCE 登录后，提供商被启用并显示账号；`openaiOidc.test.ts` 覆盖授权请求。
- AC2 — `pnpm exec vitest run src/main/services/oauth/runtime/__tests__/openaiOidc.test.ts`：不安全的 issuer、不同的 issuer 和不安全的令牌端点会在创建客户端时被拒绝，此时浏览器尚未打开。发现请求和令牌请求都不跟随重定向。同一目录下的 `PkceOAuthClient.test.ts` 证明，令牌端点返回 307 或 308 时不会传出任何凭据。
- AC3 — `pnpm exec vitest run src/main/ai/provider/__tests__/openaiOidc.test.ts`：聊天、Responses 和模型列表请求都携带访问令牌，并移除 `X-Api-Key`。
- AC4 — `pnpm exec vitest run src/main/services/oauth/runtime/__tests__/OAuthRuntimeService.test.ts`：401 会触发一次刷新和一次重试，暂时性的刷新失败会保留会话。针对 Keycloak 的运行确认了过期令牌会在发送请求之前刷新。
- AC5 — `pnpm exec vitest run src/renderer/pages/settings/ProviderSettings/ProviderSpecific/__tests__/OpenAiOidcSettings.test.tsx`：等待登录期间和已登录时字段被禁用，登录被取消或失败后重新启用。开发构建确认了登出后字段会重新启用。
- AC6 — `pnpm exec vitest run src/renderer/pages/settings/ProviderSettings/ProviderSpecific/__tests__/OpenAiOidcSettings.test.tsx`：四种失败分别显示各自的消息，其他失败显示通用消息。
- AC7 — `pnpm exec vitest run src/renderer/utils/__tests__/errorClassifier.test.ts src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx`：仅使用 OAuth 的提供商返回 401 时，显示不提及 API Key 的登录指引。
- AC8 — `pnpm exec vitest run src/main/services/oauth/runtime/__tests__/LoopbackCallbackTransport.test.ts`：绑定 `::1` 因 `EADDRNOTAVAIL` 或 `EAFNOSUPPORT` 失败时，登录可以通过 IPv4 完成。
- AC9 — 针对 Keycloak 26.3.3 的 macOS 打包构建：重启后无需重新登录即可聊天；登出会清除令牌并保留连接。
- AC10 — `pnpm exec vitest run src/main/data/services/__tests__/ProviderService.oidcConnection.test.ts src/main/services/oauth/runtime/__tests__/OAuthRuntimeService.integration.test.ts`：已保存会话时拒绝变更连接，接受其他编辑；如果连接在浏览器打开期间发生变更，则丢弃令牌。`src/main/ai/provider/__tests__/openaiOidc.test.ts` 覆盖了请求持续时间超过其连接的情况。
