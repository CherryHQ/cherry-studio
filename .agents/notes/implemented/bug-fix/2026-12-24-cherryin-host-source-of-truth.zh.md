# Agent Note：CherryIN 主机唯一来源

Status: implemented

[English](2026-12-24-cherryin-host-source-of-truth.md) | 中文

## 问题

CherryIN 的主机选择分散在三处且互不一致（#26842）：设置下拉框提供 `open.cherryin.net` 和 `open.cherryin.ai`，主进程白名单仅接受 `.ai` 和 `.dev`，而 OAuth 账户卡片、Token 页面链接和新手引导流程都固定为 `.ai`。选择 `.net` 会被必须服务它的同一进程以 `Unauthorized API host` 拒绝，已存储的 `.cc` 端点也被拒绝，通过白名单的 `.dev` 主机则对 `.ai` 刷新 Token 并以会话过期失败。

## 决策

`src/shared/utils/cherryin.ts` 持有 canonical 主机列表。下拉框提供 `.net` 和 `.ai`；可执行白名单额外保留旧版 `.cc`，使已存储该域名的配置继续端到端工作；`.dev` 被移除，因为没有任何界面或产品路径提供它。默认主机为 `.net`，与提供商注册表基础 URL、ai-sdk 提供商默认值和下拉框第一项一致。`getCherryInApiHost(provider)` 在提供商主端点配置存储的主机名（hostname）属于白名单内的 CherryIN 主机名时从中派生 OAuth/余额/控制台主机，否则回退到默认值（自定义企业端点主机不是 OAuth 服务器）。匹配按主机名进行，接受 `http:`/`https:` 两种协议和任意端口，并返回剥离端口的 canonical HTTPS 主机，因为设置下拉框仅替换已存储端点的主机名——从自定义网关带过来的协议或端口（例如从 `http://` 网关选择 `.ai` 后得到 `http://open.cherryin.ai/v1` 或 `https://open.cherryin.ai:8443/v1`）仍必须解析为下拉框显示的官方主机。下拉框选项、主进程白名单、登录、Token 刷新、余额/资料、退出登录、充值与 Token 页面链接、署名文本与链接、新手引导以及计费主机识别全部从该模块或已存储主机派生，不再各自漂移。

## 考虑过的替代方案

将白名单严格收敛为界面列表（`.net`/`.ai`）会静默破坏已存储的 `.cc` 配置。保留 `.dev` 授权会留下一个无人提供、可能再次漂移且无产品路径使用的主机。保留 `.ai` 为默认与注册表和 SDK 已将 `.net` 作为主端点的默认值矛盾。复活 PR #17418 的自适应端点探测被拒绝：自动路由选择是独立功能，而 #26842 是更窄的契约违反——每个被提供的主机必须可执行，每个可执行的主机选择必须被一致遵循。

## 后果

已存储的 `.dev` 端点现在会以未授权被拒绝；这是有意的，因为 `.dev` 从未在界面中提供。存储端点主机不在白名单内的提供商（自定义或企业主机）在 OAuth 卡片操作中使用默认主机，而非写死的 `.ai`。切换 API 主机下拉框现在会立即应用到余额、登录、退出登录和控制台链接，切换前在途的旧主机余额响应会被丢弃，不再覆盖新主机的结果。提供商注册表中指向 `.ai` 的营销和文档链接不变，因为它们不是已选主机路径。本修复假设刷新 Token 在 `.net`/`.ai` 别名主机之间可移植；登录后切换主机并强制刷新的真实账户验证仍是 QA 后续项。由同一刷新 Token 发起的并发刷新（例如切换主机后每个主机各发起一次）会在 `OAuthRuntimeService` 中针对唯一的已持久化会话串行化：排队中的刷新复用轮换后持久化的 Token，而不会再次使用已消费的起始 Token；仅当前序刷新失败时才运行自身刷新。

## 验证

- Regression — `src/shared/utils/__tests__/cherryin.test.ts`：被提供的主机是白名单的子集，旧版 `.cc` 被允许但不被提供，`.dev` 被拒绝，存储的主机名在剥离端点路径后被派生，官方主机名上的存储端口和 `http:` 协议会规范化为官方 HTTPS 主机，缺失/无效/自定义主机回退到默认值。
- Regression — `src/main/services/oauth/runtime/__tests__/OAuthRuntimeService.test.ts`：第一个刷新成功时，排队中的另一主机刷新复用轮换后持久化的会话（起始 Token 只消费一次）；第一个刷新瞬时失败时才运行自身刷新。
- Regression — `src/main/services/oauth/runtime/__tests__/providerDefinitions.test.ts`：仅上下文包含 `apiHost` 时 Token 交换发送到 `apiHost`（切换主机后的刷新路径），`.dev` 或不可信主机在任何浏览器流程前被拒绝。
- Regression — `src/main/services/oauth/__tests__/CherryInOAuthService.test.ts`：`.net` 上的 `getBalance` 将余额和资料调用路由到 `.net`，并将 `.net` 作为 Token 刷新上下文传递。
- Regression — `src/renderer/pages/settings/ProviderSettings/__tests__/CherryInOauth.test.tsx`：已存储的 `.ai` 配置驱动余额和充值调用，飞行中切换主机时忽略过期响应，无已存储端点的配置使用 `.net` 默认值。
- 真实 HTTP 探测（2026-12-24）：`open.cherryin.net` 和 `open.cherryin.cc` 的 `/console/token` 与 `/console/topup` 返回 200，`/api/v1/oauth/balance` 未认证返回 401，与 `.ai` 一致。真实账户登录、切换主机和强制刷新验证待 QA 完成，因为开发环境没有 CherryIN 凭据。
