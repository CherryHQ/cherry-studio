---
description: 安全参考文档入口，涵盖主进程安全处理不可信网络输入的规范
sources:
  - src/main/utils/remoteFetch.ts
  - src/main/utils/remoteUrlSafety.ts
---

# 安全参考

[English](README.md) | 中文

Cherry Studio 主进程处理来自渲染进程、助手与提供商可控输入时的安全不变量。当前涵盖抓取不可信 URL 的规则。

## 不变量

- `INV-SECURITY-01` — `fetchRemoteText` 预先解析主机名 DNS 并将 HTTP(S) 连接固定到预校验的 IP 地址，同时保留校验后的 URL `Host` 请求头与 TLS SNI，防止 DNS 重绑定 TOCTOU 绕过。（执行保障：`src/main/utils/__tests__/remoteFetch.test.ts`、`src/main/utils/__tests__/remoteUrlSafety.test.ts`）
- `INV-SECURITY-02` — 不可信 URL 校验拒绝非 HTTP(S) 协议、内嵌凭据以及被禁用的私有、回环、链路本地与 CGNAT 地址（同时放行 `198.18.0.0/15` 代理假 IP 段与 NAT64 知名网段），并对第三方外发守卫强制执行 `allowPrivateNetwork: false`。（执行保障：`src/main/utils/__tests__/remoteUrlSafety.test.ts`、`src/main/utils/__tests__/remoteFetch.test.ts`）
- `INV-SECURITY-03` — 直接远端抓取在不信任 `Content-Length` 的前提下限制缓冲响应体积（并在并发响应间共享字节预算），默认拒绝重定向，对每一跳重定向重新执行完整校验并在跨域时剥离敏感请求头。（执行保障：`src/main/utils/__tests__/remoteFetch.test.ts`）

| 文档 | 用途 |
| --- | --- |
| [远端抓取安全](./remote-fetch.md) | 主进程抓取不可信 URL 的防 SSRF 规则 — DNS 固定、私网地址与重定向拦截 |
