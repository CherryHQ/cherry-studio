# Agent Note: 使用 OIDC 登录兼容 OpenAI 的网关

Status: proposed

[English](2026-12-29-openai-oidc-provider.md) | 中文

## Problem

兼容 OpenAI 的提供商目前只能使用 API Key 认证。自行运行网关的组织（例如部署在 Keycloak 或 Entra ID 之后的 LiteLLM）已经在签发身份提供方令牌，但其用户仍须持有网关密钥。这类密钥通常由多人共用，无法体现调用者身份，并且在用户失去访问权限后依然有效。

Cherry Studio 已通过 PKCE 登录 Codex、Grok CLI 和 CherryIN，但它们的 issuer 和客户端都是固定的，没有任何提供商允许用户指定自己的 issuer。

## Current behavior and evidence

- [OAuth 运行时](../../../../src/main/services/oauth/runtime/README.md)负责登录型提供商的 PKCE、回环回调、令牌存储和刷新。每个提供商只需提供一份定义。
- Grok CLI 的定义会执行 OIDC 发现，但把所有端点固定在 `x.ai`。
- `LoginOauthPanel` 对所有登录失败都显示同一条通用消息，尽管主进程知道具体原因。
- 错误分类器把 401 报告为“API 密钥无效”，即使该提供商根本没有 API Key。
- 回环回调可以容忍 `::1` 上的 `EADDRNOTAVAIL`，但不能容忍 `EAFNOSUPPORT`，因此在没有 IPv6 的机器上登录会失败。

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
| 发现、端点检查、显示名称 | OAuth 运行时中的 `openai-oidc` 定义 | 从提供商设置读取连接；不新增自己的存储 |
| 回调、令牌交换、存储、刷新、登出 | 现有的 OAuth 运行时 | 保持不变，并与其他登录型提供商共用 |
| 聊天和模型列表请求中的 bearer 令牌 | `src/main/ai/provider` 中的提供商配置和模型列表 | 所有请求都经过 `authenticatedFetch`；令牌不会到达渲染进程 |
| 连接表单 | 提供商设置页 | 在开始登录之前保存连接，并在登出之前禁用这些字段 |
| 已保存会话时固定连接 | `ProviderService.update` | 在所有写入方共用的写事务中检查 |
| 等待登录时固定连接 | OAuth 运行时 | 在保存令牌之前比较连接 |
| 失败原因 | `src/shared/ipc/errors` 中的 `oauthErrorCodes` | 主进程发送错误码；文案由渲染进程负责 |

## Invariants

- Issuer 和发现到的端点使用 HTTPS，仅在回环地址上接受明文 HTTP。
- 忽略末尾斜杠后，发现到的 issuer 与配置的 issuer 相同。
- 网关请求携带访问令牌，且不携带 API Key 请求头。
- 已保存的会话只属于一个连接，即登录开始时生效的端点主机、issuer、客户端 ID 和 scope。该约束由主进程强制执行，因此令牌不会到达签发时所针对的网关以外的网关。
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

## Proposal

新增一个登录型提供商“OpenAI (OIDC)”，其 ID 为 `openai-oidc`。

- 设置页要求填写 API 地址、Issuer URL、客户端 ID 和 scope。scope 留空时使用 `openid profile email offline_access`。页面会显示需要注册的重定向 URI：`http://localhost:29874/oauth/callback`。
- 登录时先对 issuer 执行发现，然后运行现有的 PKCE 流程。
- 聊天和模型列表发送访问令牌。默认端点为 Chat Completions，模型也可以选择 Responses API。
- 从开始登录到登出为止，连接保持固定。已保存会话时，主进程拒绝变更；如果连接在浏览器打开期间发生变更，则丢弃该次登录。设置页在这两种状态下都会禁用相关字段。
- 上述四种失败各有自己的消息。回调端口和授权被拒绝的消息也适用于共用该面板的 Codex 和 Grok CLI。
- 对于唯一凭证是 OAuth 登录的提供商，401 不再提及 API Key。
- 回环回调把 `::1` 上的 `EAFNOSUPPORT` 视为缺少 IPv6 协议栈。

不在范围内：多个 OIDC 网关、客户端密钥、在身份提供方登出，以及超出 OpenAI 兼容适配器现有能力的嵌入或图像端点。

## Compatibility and migration

该提供商是新增的，其设置是现有提供商设置 JSON 中的可选字段，因此不需要数据库迁移。现有提供商的已存数据保持不变。Codex 和 Grok CLI 只有失败文案发生变化。

## Acceptance criteria

- AC1 — 填写 API 地址、issuer 和客户端 ID 后，用户可以在浏览器中通过 PKCE 登录，提供商随后启用并显示账号 (verification: Electron)
- AC2 — 不安全的 issuer、不匹配的 issuer 或发现到的不安全端点会在打开浏览器之前被拒绝 (verification: unit)
- AC3 — 聊天和模型列表发送访问令牌，且不发送 API Key 请求头 (verification: unit)
- AC4 — 过期令牌在使用前刷新，401 会触发一次刷新和一次重试，暂时性的刷新失败会保留会话 (verification: unit)
- AC5 — 连接字段在等待登录期间和已登录时禁用，并在取消、失败或登出后重新启用 (verification: renderer)
- AC6 — 不安全的 issuer、发现失败、回调端口被占用和授权被拒绝分别显示不同的消息 (verification: renderer)
- AC7 — 仅使用 OAuth 的提供商返回 401 时，显示不提及 API Key 的登录指引 (verification: renderer)
- AC8 — 无法绑定 `::1` 时，登录可以通过 IPv4 完成 (verification: unit)
- AC9 — 会话在应用重启后仍然有效；登出会清除令牌但保留连接 (verification: Electron)
- AC10 — 已保存会话时，主进程拒绝变更连接，但接受其他编辑；如果连接在浏览器打开期间发生变更，则丢弃该次登录 (verification: unit)

## Risks

- **API 地址可以使用明文 HTTP。** 这与其他自定义地址一致，也适合家庭网络，但令牌会在没有保护的情况下经过网络。
- **令牌以未加密的形式保存在本地数据库的提供商认证配置中，** 与 Codex 和 Grok CLI 相同。本 Spec 不改变这一点。
- **共享代码的改动会影响其他提供商。** 回调传输、登录面板和错误分类器也服务于 Codex 和 Grok CLI；回调传输还服务于 CherryIN。
- **各身份提供方存在差异。** 针对 Entra ID 和其他托管提供方的行为需要在真实租户上验证。
