---
description: 安全参考文档入口，涵盖主进程安全处理不可信网络输入和存储本地凭据的规范
sources:
  - src/shared/utils/vault.ts
  - src/renderer/hooks/useVaultSecretReveal.ts
  - src/main/data/vault
  - src/main/utils/remoteFetch.ts
  - src/main/utils/remoteUrlSafety.ts
---

# 安全参考

[English](README.md) | 中文

Cherry Studio 主进程处理来自渲染进程、助手与提供商可控输入时的安全不变量。

## 所有权与防腐层（Ownership & ACL）

- 主进程管理密钥库。设置页接收脱敏摘要。只有窗口能通过 `vault.secret.reveal` 请求允许查看的凭据。

- **不可信直连抓取边界（`src/main/utils/remoteFetch.ts`）**：拥有 `fetchRemoteText`、`fetchRemoteBytes`、`fetchRemoteBytesWithUrl` 与 `fetchRemoteFile` — 强制执行 URL 校验、预先 DNS 解析、保留 `Host` 与 TLS SNI 的 IP 固定 Node HTTP(S) 连接、超时、重定向策略与响应体积上限。
- **URL 与地址安全守卫（`src/main/utils/remoteUrlSafety.ts`）**：拥有 `resolveRemoteFetchTarget`、`resolveRemoteFetchUrl` 与 `sanitizeRemoteUrl` — 阻断非 HTTP(S) 协议、内嵌凭据以及回环/私有/链路本地/CGNAT/保留地址，同时放行 `198.18.0.0/15` 代理假 IP 段与 NAT64 知名网段。
- **私网访问偏好与第三方外发边界（`app.fetch.allow_private_network`）**：控制应用自身发起的直连抓取（`@cherry/fetch`、`web_fetch`、网页提取、引用预览），而面向第三方服务的外发守卫（如 Jina 回退）始终强制固定 `allowPrivateNetwork: false`。

## 不变量

- `INV-SECURITY-01` — `fetchRemoteText` 预先解析主机名 DNS 并将每次 HTTP(S) 连接尝试固定到预校验的 IP 地址，同时保留校验后的 URL `Host` 请求头与 TLS SNI，防止 DNS 重绑定 TOCTOU 绕过。（执行保障：`src/main/utils/__tests__/remoteFetch.test.ts`、`src/main/utils/__tests__/remoteUrlSafety.test.ts`）
- `INV-SECURITY-02` — 不可信 URL 校验拒绝非 HTTP(S) 协议、内嵌凭据以及被禁用的私有、回环、链路本地与 CGNAT 地址（同时放行 `198.18.0.0/15` 代理假 IP 段与 NAT64 知名网段），并对第三方外发守卫强制执行 `allowPrivateNetwork: false`。（执行保障：`src/main/utils/__tests__/remoteUrlSafety.test.ts`、`src/main/utils/__tests__/remoteFetch.test.ts`）
- `INV-SECURITY-03` — 直接远端抓取在不信任 `Content-Length` 的前提下限制缓冲响应体积（并在并发响应间共享字节预算），默认拒绝重定向，对每一跳重定向重新执行完整校验并在跨域时剥离敏感请求头。（执行保障：`src/main/utils/__tests__/remoteFetch.test.ts`）
- `INV-SECURITY-04` — 在同一事务中写入凭据及其所属对象的引用。密钥库无法读取凭据时保留受保护的记录。（执行保障：`src/main/data/vault/__tests__/VaultService.test.ts`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- 禁止记录明文凭据、跨对象复制引用，或将无法访问的密钥库视为空库。

- **先做 DNS 预检再调用 Electron `net.fetch`**：`net.fetch` 不提供按请求的 DNS `lookup` 钩子，仍会暴露 DNS 重绑定 TOCTOU 窗口；绝不可为不可信直连抓取添加调用方专用的 `net.fetch` 回退。
- **在未固定 IP 的抓取前仅调用 `sanitizeRemoteUrl`**：`sanitizeRemoteUrl` 仅校验字面量 URL；在 `fetchRemoteText` 之前作预检时必须透传一致的 `allowPrivateNetwork`，或仅用于经 `configuredApiHost` 校验的已配置提供商源。
- **轻信 `Content-Length` 或未经逐跳复检跟随重定向**：必须按实际流式读取字节数封顶缓冲体积，默认拒绝重定向，对每一跳重定向重复完整校验并在跨域时剥离 `Authorization`、`Cookie` 与 `Proxy-Authorization`。
- **放宽第三方外发守卫或封禁 `198.18.0.0/15` / NAT64**：绝不可让 `app.fetch.allow_private_network` 削弱第三方外发守卫，也绝不可阻断代理假 IP 段或 NAT64 知名网段。

## 文档

| 文档 | 用途 |
| --- | --- |
| [远端抓取安全](./remote-fetch.md) | 主进程抓取不可信 URL 的防 SSRF 规则 — DNS 固定、私网地址与重定向拦截 |
| [密钥库](./credential-vault.md) | 已存凭据的加密、锁定状态、恢复方式和保护范围 |
