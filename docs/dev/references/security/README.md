---
description: Main-process security rules for untrusted network input and local credential storage
sources:
  - src/shared/utils/vault.ts
  - src/renderer/hooks/useVaultSecretReveal.ts
  - src/main/data/vault
  - src/main/utils/remoteFetch.ts
  - src/main/utils/remoteUrlSafety.ts
---

# Security Reference

English | [中文](README.zh.md)

Security invariants for Cherry Studio's main process, which handles renderer-, assistant-, and provider-controlled input.

## Ownership & ACL

- Main owns the credential vault. Settings receive masked metadata. Only a window can request an eligible credential through `vault.secret.reveal`.

- **Direct untrusted fetch boundary (`src/main/utils/remoteFetch.ts`)**: Owns `fetchRemoteText`, `fetchRemoteBytes`, `fetchRemoteBytesWithUrl`, and `fetchRemoteFile` — enforcing URL checks, upfront DNS resolution, IP-pinned Node HTTP(S) connections preserving `Host` and TLS SNI, timeouts, redirect limits, and bounded response buffering.
- **URL & IP safety guard (`src/main/utils/remoteUrlSafety.ts`)**: Owns `resolveRemoteFetchTarget`, `resolveRemoteFetchUrl` and `sanitizeRemoteUrl` — blocking non-HTTP(S) schemes, embedded credentials, and loopback/private/link-local/CGNAT/reserved addresses while keeping `198.18.0.0/15` proxy fake-IP and NAT64 well-known prefixes allowed.
- **Private-network preference & disclosure boundary (`app.fetch.allow_private_network`)**: Governs direct app-originated fetches (`@cherry/fetch`, `web_fetch`, extraction, citation previews), while third-party outbound disclosure guards (such as the Jina fallback) always hard-code `allowPrivateNetwork: false`.

## Invariants

- `INV-SECURITY-01` — `fetchRemoteText` resolves hostname DNS up front and pins each HTTP(S) connection attempt to a prevalidated IP address while preserving the validated URL `Host` header and TLS SNI, preventing DNS rebinding TOCTOU bypasses. (Enforced by: `src/main/utils/__tests__/remoteFetch.test.ts`, `src/main/utils/__tests__/remoteUrlSafety.test.ts`)
- `INV-SECURITY-02` — Untrusted URL validation rejects non-HTTP(S) schemes, embedded credentials, and blocked private, loopback, link-local, and CGNAT addresses (while keeping `198.18.0.0/15` proxy fake-IP and NAT64 well-known prefixes allowed), and enforces `allowPrivateNetwork: false` on third-party disclosure guards. (Enforced by: `src/main/utils/__tests__/remoteUrlSafety.test.ts`, `src/main/utils/__tests__/remoteFetch.test.ts`)
- `INV-SECURITY-03` — Direct remote fetches bound buffered response size without trusting `Content-Length` (sharing budgets across concurrent responses) and reject redirects by default, re-validating every followed hop and stripping sensitive headers cross-origin. (Enforced by: `src/main/utils/__tests__/remoteFetch.test.ts`)
- `INV-SECURITY-04` — Write credentials and their owner references in the same transaction. Preserve protected rows when the vault cannot resolve them. (Enforced by: `src/main/data/vault/__tests__/VaultService.test.ts`)

## Deprecated & Anti-patterns

- Never log credentials, copy references between owners or treat a blocked vault as empty.

- **Preflight DNS checks followed by Electron `net.fetch`**: `net.fetch` has no per-request DNS `lookup` hook, leaving a DNS rebinding TOCTOU window; never add a caller-specific `net.fetch` fallback for direct untrusted URL fetches.
- **Using `sanitizeRemoteUrl` alone in front of an unpinned fetch**: `sanitizeRemoteUrl` validates literal URLs only; pass matching `allowPrivateNetwork` when prechecking before `fetchRemoteText`, or restrict standalone use to configured provider origins (`configuredApiHost`).
- **Trusting `Content-Length` or following redirects without re-validation**: Always cap buffered bytes on actual streamed data, keep redirects rejected by default, re-validate every followed hop, and strip `Authorization`, `Cookie`, and `Proxy-Authorization` cross-origin.
- **Relaxing third-party disclosure guards or blocking `198.18.0.0/15` / NAT64**: Never let `app.fetch.allow_private_network` weaken third-party outbound guards, and never block the proxy fake-IP or NAT64 well-known prefixes.

## Documents

| Document | Purpose |
| --- | --- |
| [Remote Fetch Safety](./remote-fetch.md) | SSRF-safe rules for main-process fetches of untrusted URLs — DNS pinning, private-address and redirect rejection |
| [Credential vault](./credential-vault.md) | Encryption, lock states, recovery and protection limits for stored credentials |
