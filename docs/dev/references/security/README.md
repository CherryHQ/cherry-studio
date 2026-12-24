---
description: Home for security reference docs covering safe main-process handling of untrusted network input
sources:
  - src/main/utils/remoteFetch.ts
  - src/main/utils/remoteUrlSafety.ts
---

# Security Reference

English | [中文](README.zh.md)

Security invariants for Cherry Studio's main process, which handles renderer-, assistant-, and provider-controlled input. Currently covers the rules for fetching untrusted URLs.

## Invariants

- `INV-SECURITY-01` — `fetchRemoteText` resolves hostname DNS up front and pins the HTTP(S) connection to a prevalidated IP address while preserving the validated URL `Host` header and TLS SNI, preventing DNS rebinding TOCTOU bypasses. (Enforced by: `src/main/utils/__tests__/remoteFetch.test.ts`, `src/main/utils/__tests__/remoteUrlSafety.test.ts`)
- `INV-SECURITY-02` — Untrusted URL validation rejects non-HTTP(S) schemes, embedded credentials, and blocked private, loopback, link-local, and CGNAT addresses (while keeping `198.18.0.0/15` proxy fake-IP and NAT64 well-known prefixes allowed), and enforces `allowPrivateNetwork: false` on third-party disclosure guards. (Enforced by: `src/main/utils/__tests__/remoteUrlSafety.test.ts`, `src/main/utils/__tests__/remoteFetch.test.ts`)
- `INV-SECURITY-03` — Direct remote fetches bound buffered response size without trusting `Content-Length` (sharing budgets across concurrent responses) and reject redirects by default, re-validating every followed hop and stripping sensitive headers cross-origin. (Enforced by: `src/main/utils/__tests__/remoteFetch.test.ts`)

| Document | Purpose |
| --- | --- |
| [Remote Fetch Safety](./remote-fetch.md) | SSRF-safe rules for main-process fetches of untrusted URLs — DNS pinning, private-address and redirect rejection |
